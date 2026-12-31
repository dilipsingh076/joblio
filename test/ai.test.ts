import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, test } from "node:test";
import {
  AiError,
  AiQuotaError,
  aiMonthlyLimit,
  generateJson,
  generateText,
  getAiUsage,
  resolveProvider,
  resolveProviderChain,
  toGeminiSchema,
} from "../src/ai.js";
import { DEFAULT_PROFILE_ID, database, migrateAiUsage } from "../src/db.js";
import { chatJson } from "../src/draft/ollama.js";
import { handleRequest } from "../src/server.js";

const ORIGINAL_FETCH = globalThis.fetch;
const ENV_KEYS = [
  "SOLO_DATA_DIR",
  "SOLO_OUT_DIR",
  "HOSTED",
  "AI_PROVIDER",
  "AI_FALLBACK",
  "AI_MONTHLY_LIMIT",
  "GROQ_API_KEY",
  "GROQ_MODEL",
  "GEMINI_API_KEY",
  "GEMINI_MODEL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "OLLAMA_HOST",
  "OLLAMA_MODEL",
  "OLLAMA_KEEP_ALIVE",
] as const;

const SAVED_ENV: Record<string, string | undefined> = Object.fromEntries(
  ENV_KEYS.map((k) => [k, process.env[k]]),
);

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    const value = SAVED_ENV[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function setupTempEnv(extra: Record<string, string | undefined> = {}): Promise<void> {
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-ai-data-"));
  process.env.SOLO_OUT_DIR = await mkdtemp(join(tmpdir(), "joblio-ai-out-"));
  for (const key of ENV_KEYS) {
    if (key === "SOLO_DATA_DIR" || key === "SOLO_OUT_DIR") continue;
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function headerValue(headers: HeadersInit | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const target = name.toLowerCase();
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      if (k.toLowerCase() === target) return v;
    }
    return undefined;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function callHttp(opts: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; json: Record<string, unknown> }> {
  const port = Number(process.env.PORT ?? process.env.UI_PORT ?? 4321);
  const raw = opts.body === undefined ? "" : JSON.stringify(opts.body);
  const req = Object.assign(Readable.from(raw ? [Buffer.from(raw, "utf8")] : []), {
    url: opts.url,
    method: opts.method,
    headers: {
      host: `127.0.0.1:${port}`,
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...opts.headers,
    },
    socket: { remoteAddress: "127.0.0.1" },
  }) as unknown as IncomingMessage;

  let status = 200;
  const chunks: Buffer[] = [];
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });

  const res = {
    headersSent: false,
    writeHead(code: number) {
      status = code;
      this.headersSent = true;
      return this;
    },
    end(data?: string | Buffer) {
      if (data !== undefined) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"));
      finish();
      return this;
    },
  } as unknown as ServerResponse;

  handleRequest(req, res);
  await done;
  const text = Buffer.concat(chunks).toString("utf8");
  return {
    status,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  restoreEnv();
});

test("provider selection defaults to ollama and builds deduplicated fallback chain", () => {
  assert.equal(resolveProvider({}), "ollama");
  assert.deepEqual(resolveProviderChain({}), ["ollama"]);

  assert.equal(resolveProvider({ AI_PROVIDER: "groq" }), "groq");
  assert.equal(resolveProvider({ AI_PROVIDER: "GEMINI" }), "gemini");
  assert.equal(resolveProvider({ AI_PROVIDER: "claude" }), "claude");
  assert.equal(resolveProvider({ AI_PROVIDER: "unknown-value" }), "ollama");

  assert.deepEqual(
    resolveProviderChain({ AI_PROVIDER: "groq", AI_FALLBACK: "groq, gemini, ollama, invalid" }),
    ["groq", "gemini", "ollama"],
  );
});

test("aiMonthlyLimit defaults to unlimited locally and 300 in hosted mode", () => {
  assert.equal(aiMonthlyLimit({}), null);
  assert.equal(aiMonthlyLimit({ AI_MONTHLY_LIMIT: "0" }), null);
  assert.equal(aiMonthlyLimit({ AI_MONTHLY_LIMIT: "50" }), 50);
  assert.equal(aiMonthlyLimit({ HOSTED: "1" }), 300);
  assert.equal(aiMonthlyLimit({ HOSTED: "1", AI_MONTHLY_LIMIT: "0" }), 300);
  assert.equal(aiMonthlyLimit({ HOSTED: "1", AI_MONTHLY_LIMIT: "120" }), 120);
});

test("migrateAiUsage is idempotent and creates ai_usage table", async () => {
  await setupTempEnv();
  const db = database();
  migrateAiUsage(db);
  migrateAiUsage(db);

  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_usage'")
    .get();
  assert.equal(row?.name, "ai_usage");
});

test("Groq JSON request uses json_object format, schema in prompt, and parses OpenAI shape", async () => {
  await setupTempEnv({
    AI_PROVIDER: "groq",
    GROQ_API_KEY: "gsk_test_secret_1234567890",
  });

  const seen: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), init });
    return jsonResponse({
      choices: [{ message: { content: '{"body":"Hello from Groq"}' } }],
    });
  }) as typeof fetch;

  const schema = {
    type: "object",
    properties: { body: { type: "string", maxLength: 200 } },
    required: ["body"],
  };
  const result = await generateJson({
    system: "You are helpful.",
    prompt: "Write a greeting.",
    schema,
    timeoutMs: 10_000,
    profileId: DEFAULT_PROFILE_ID,
  });

  assert.deepEqual(result, { body: "Hello from Groq" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(
    headerValue(seen[0]!.init?.headers, "authorization"),
    "Bearer gsk_test_secret_1234567890",
  );

  const body = JSON.parse(String(seen[0]!.init?.body)) as Record<string, unknown>;
  assert.equal(body.model, "llama-3.3-70b-versatile");
  assert.deepEqual(body.response_format, { type: "json_object" });
  const messages = body.messages as Array<{ role: string; content: string }>;
  assert.equal(messages[0]!.role, "system");
  assert.match(messages[1]!.content, /"required":\["body"\]/);

  const usage = getAiUsage(DEFAULT_PROFILE_ID);
  assert.equal(usage.provider, "groq");
  assert.equal(usage.used, 1);
});

test("Gemini sends key in x-goog-api-key header (never URL), strips maxLength, and parses response shape", async () => {
  const secretKey = "AIzaTestFakeGeminiKey9876543210";
  await setupTempEnv({
    AI_PROVIDER: "gemini",
    GEMINI_API_KEY: secretKey,
  });

  const seen: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), init });
    return jsonResponse({
      candidates: [
        {
          content: {
            parts: [{ text: '{"body":"Hello from Gemini"}' }],
          },
        },
      ],
    });
  }) as typeof fetch;

  const schema = {
    type: "object",
    properties: { body: { type: "string", maxLength: 1200 } },
    required: ["body"],
  };
  assert.deepEqual(toGeminiSchema(schema), {
    type: "object",
    properties: { body: { type: "string" } },
    required: ["body"],
  });

  const result = await generateJson({
    system: "System rule.",
    prompt: "Write a reply.",
    schema,
    timeoutMs: 10_000,
    profileId: DEFAULT_PROFILE_ID,
  });

  assert.deepEqual(result, { body: "Hello from Gemini" });
  assert.equal(seen.length, 1);
  assert.equal(
    seen[0]!.url,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent",
  );
  assert.equal(seen[0]!.url.includes(secretKey), false);
  assert.equal(seen[0]!.url.includes("key="), false);
  assert.equal(headerValue(seen[0]!.init?.headers, "x-goog-api-key"), secretKey);

  const body = JSON.parse(String(seen[0]!.init?.body)) as Record<string, unknown>;
  const genConfig = body.generationConfig as Record<string, unknown>;
  assert.equal(genConfig.responseMimeType, "application/json");
  assert.deepEqual(genConfig.responseSchema, {
    type: "object",
    properties: { body: { type: "string" } },
    required: ["body"],
  });

  assert.equal(getAiUsage(DEFAULT_PROFILE_ID).used, 1);
});

test("falls back from Groq 429 to Gemini and counts both hosted attempts", async () => {
  await setupTempEnv({
    AI_PROVIDER: "groq",
    AI_FALLBACK: "gemini",
    GROQ_API_KEY: "gsk_fake_key_alpha",
    GEMINI_API_KEY: "AIzaFakeKeyBeta1234567890",
  });

  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("api.groq.com")) {
      return jsonResponse({ error: { message: "Rate limit exceeded" } }, 429);
    }
    return jsonResponse({
      candidates: [{ content: { parts: [{ text: "Fallback text response" }] } }],
    });
  }) as typeof fetch;

  const text = await generateText({
    prompt: "Say hello",
    timeoutMs: 10_000,
    profileId: DEFAULT_PROFILE_ID,
  });

  assert.equal(text, "Fallback text response");
  assert.equal(urls.length, 2);
  assert.ok(urls[0]!.includes("api.groq.com"));
  assert.ok(urls[1]!.includes("generativelanguage.googleapis.com"));
  assert.equal(getAiUsage(DEFAULT_PROFILE_ID).used, 2);
});

test("API keys never appear in mapped 401/403/429/5xx or network error messages", async () => {
  const groqKey = "gsk_super_secret_should_never_leak";
  await setupTempEnv({
    AI_PROVIDER: "groq",
    GROQ_API_KEY: groqKey,
  });

  const cases: Array<{ status: number; body: unknown; expected: RegExp }> = [
    { status: 401, body: { error: { message: `Invalid key ${groqKey}` } }, expected: /rejected the API key/i },
    { status: 403, body: { error: { message: `Forbidden ${groqKey}` } }, expected: /rejected the API key/i },
    { status: 429, body: { error: { message: `Limit for ${groqKey}` } }, expected: /Groq rate limit/i },
    { status: 503, body: { error: { message: `Boom ${groqKey}` } }, expected: /temporarily unavailable/i },
    { status: 400, body: { error: { message: `Bad request with ${groqKey}` } }, expected: /\[REDACTED\]/ },
  ];

  for (const tc of cases) {
    globalThis.fetch = (async () => jsonResponse(tc.body, tc.status)) as typeof fetch;
    await assert.rejects(
      () => generateText({ prompt: "Hi", timeoutMs: 5_000, profileId: DEFAULT_PROFILE_ID }),
      (error: unknown) => {
        assert.ok(error instanceof AiError);
        assert.equal(error.message.includes(groqKey), false, `key leaked for HTTP ${tc.status}`);
        assert.match(error.message, tc.expected);
        return true;
      },
    );
  }

  globalThis.fetch = (async () => {
    throw new Error(`connect failed using ${groqKey}`);
  }) as typeof fetch;
  await assert.rejects(
    () => generateText({ prompt: "Hi", timeoutMs: 5_000, profileId: DEFAULT_PROFILE_ID }),
    (error: unknown) => {
      assert.ok(error instanceof AiError);
      assert.equal(error.message.includes(groqKey), false, "key leaked on fetch error");
      return true;
    },
  );
});

test("quota blocks with exact message when exhausted and does not fall back to another provider", async () => {
  await setupTempEnv({
    AI_PROVIDER: "groq",
    AI_FALLBACK: "gemini,ollama",
    GROQ_API_KEY: "gsk_quota_test_key",
    GEMINI_API_KEY: "AIzaQuotaTestKey123456789",
    AI_MONTHLY_LIMIT: "2",
  });

  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls++;
    return jsonResponse({
      choices: [{ message: { content: "ok" } }],
    });
  }) as typeof fetch;

  await generateText({ prompt: "1", profileId: "me" });
  await generateText({ prompt: "2", profileId: "me" });
  assert.equal(fetchCalls, 2);
  assert.equal(getAiUsage("me").used, 2);

  // Third call for same profile is blocked before fetch.
  await assert.rejects(
    () => generateText({ prompt: "3", profileId: "me" }),
    (error: unknown) => {
      assert.ok(error instanceof AiQuotaError);
      assert.equal(error.message, "Monthly AI limit reached (2). It resets on the 1st.");
      return true;
    },
  );
  assert.equal(fetchCalls, 2);

  // A different profile has its own quota counter.
  await generateText({ prompt: "1", profileId: "other-profile" });
  assert.equal(fetchCalls, 3);
  assert.equal(getAiUsage("other-profile").used, 1);

  // GET /api/ai/usage returns { provider, used, limit } for the active profile.
  const usageRes = await callHttp({ method: "GET", url: "/api/ai/usage" });
  assert.equal(usageRes.status, 200);
  assert.deepEqual(usageRes.json, { provider: "groq", used: 2, limit: 2 });
});

test("Ollama path stays unchanged when AI_PROVIDER is unset and does not count against quota", async () => {
  await setupTempEnv({
    OLLAMA_HOST: "http://127.0.0.1:11434",
    OLLAMA_MODEL: "qwen2.5:3b",
    AI_MONTHLY_LIMIT: "1",
  });

  const seen: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), init });
    return jsonResponse({
      message: { content: '{"body":"Hello from Ollama"}' },
      eval_count: 12,
    });
  }) as typeof fetch;

  const schema = {
    type: "object",
    properties: { body: { type: "string" } },
    required: ["body"],
  };
  const result = await chatJson("sys", "usr", schema);
  assert.deepEqual(result, { body: "Hello from Ollama" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, "http://127.0.0.1:11434/api/chat");

  const body = JSON.parse(String(seen[0]!.init?.body)) as Record<string, unknown>;
  assert.equal(body.model, "qwen2.5:3b");
  assert.equal(body.stream, false);
  assert.deepEqual(body.format, schema);
  assert.equal(body.keep_alive, "10m");

  // Ollama calls do not increment hosted quota.
  assert.equal(getAiUsage(DEFAULT_PROFILE_ID).used, 0);
});
