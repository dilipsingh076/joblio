import "./env.js";
import { isHosted } from "./auth.js";
import { DEFAULT_PROFILE_ID, database } from "./db.js";

/**
 * Provider-neutral text and JSON generation layer.
 *
 * Defaults to local Ollama (`AI_PROVIDER` unset) so local mode keeps behaving
 * exactly as before. Hosted providers (`groq`, `gemini`, `claude`) count toward
 * the per-profile monthly quota in `ai_usage`. API keys are sent only in HTTP
 * headers and are never included in URLs, error messages, or logs.
 */

export type AiProvider = "ollama" | "groq" | "gemini" | "claude";

const VALID_PROVIDERS = new Set<AiProvider>(["ollama", "groq", "gemini", "claude"]);

export const DEFAULT_GROQ_MODEL = "llama-3.3-70b-versatile";
export const DEFAULT_GEMINI_MODEL = "gemini-2.0-flash";
export const DEFAULT_CLAUDE_MODEL = "claude-opus-5";
export const DEFAULT_OLLAMA_HOST = "http://127.0.0.1:11434";
export const DEFAULT_OLLAMA_MODEL = "qwen2.5:3b";
export const DEFAULT_OLLAMA_KEEP_ALIVE = "10m";
export const DEFAULT_TIMEOUT_MS = 180_000;
export const DEFAULT_HOSTED_MONTHLY_LIMIT = 300;

const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";

export class AiError extends Error {
  readonly retryable: boolean;
  readonly provider?: AiProvider;
  readonly status?: number;

  constructor(
    message: string,
    options: { retryable?: boolean; provider?: AiProvider; status?: number; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "AiError";
    this.retryable = options.retryable ?? false;
    this.provider = options.provider;
    this.status = options.status;
  }
}

export class AiQuotaError extends AiError {
  readonly limit: number;

  constructor(limit: number) {
    super(`Monthly AI limit reached (${limit}). It resets on the 1st.`, {
      retryable: false,
      status: 429,
    });
    this.name = "AiQuotaError";
    this.limit = limit;
  }
}

export function isHostedProvider(provider: AiProvider): boolean {
  return provider !== "ollama";
}

export function providerLabel(provider: AiProvider): string {
  switch (provider) {
    case "groq":
      return "Groq";
    case "gemini":
      return "Gemini";
    case "claude":
      return "Claude";
    case "ollama":
      return "Ollama";
  }
}

function keyEnvName(provider: AiProvider): string {
  switch (provider) {
    case "groq":
      return "GROQ_API_KEY";
    case "gemini":
      return "GEMINI_API_KEY";
    case "claude":
      return "ANTHROPIC_API_KEY";
    case "ollama":
      return "";
  }
}

function apiKeyFor(provider: AiProvider, env: NodeJS.ProcessEnv = process.env): string {
  switch (provider) {
    case "groq":
      return env.GROQ_API_KEY?.trim() ?? "";
    case "gemini":
      return env.GEMINI_API_KEY?.trim() ?? "";
    case "claude":
      return env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() || "";
    case "ollama":
      return "";
  }
}

export function providerModel(
  provider: AiProvider,
  env: NodeJS.ProcessEnv = process.env,
  ollamaOverride?: string,
): string {
  switch (provider) {
    case "groq":
      return env.GROQ_MODEL?.trim() || DEFAULT_GROQ_MODEL;
    case "gemini":
      return env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
    case "claude":
      return env.ANTHROPIC_MODEL?.trim() || DEFAULT_CLAUDE_MODEL;
    case "ollama":
      return ollamaOverride?.trim() || env.OLLAMA_MODEL?.trim() || DEFAULT_OLLAMA_MODEL;
  }
}

export function ollamaHost(env: NodeJS.ProcessEnv = process.env): string {
  return env.OLLAMA_HOST?.trim() || DEFAULT_OLLAMA_HOST;
}

export function resolveProvider(env: NodeJS.ProcessEnv = process.env): AiProvider {
  const raw = env.AI_PROVIDER?.trim().toLowerCase() ?? "";
  return VALID_PROVIDERS.has(raw as AiProvider) ? (raw as AiProvider) : "ollama";
}

export function resolveProviderChain(env: NodeJS.ProcessEnv = process.env): AiProvider[] {
  const primary = resolveProvider(env);
  const chain: AiProvider[] = [primary];
  const fallbackRaw = env.AI_FALLBACK?.trim() ?? "";
  if (fallbackRaw) {
    for (const part of fallbackRaw.split(",")) {
      const candidate = part.trim().toLowerCase() as AiProvider;
      if (VALID_PROVIDERS.has(candidate) && !chain.includes(candidate)) {
        chain.push(candidate);
      }
    }
  }
  return chain;
}

export function providerConfigured(
  provider: AiProvider,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (provider === "ollama") return true;
  return apiKeyFor(provider, env).length > 0;
}

export function hasConfiguredHostedProvider(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveProviderChain(env).some(
    (provider) => isHostedProvider(provider) && providerConfigured(provider, env),
  );
}

/** True if at least one provider in the active chain is configured/reachable. */
export async function aiAvailable(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const chain = resolveProviderChain(env);
  for (const provider of chain) {
    if (isHostedProvider(provider)) {
      if (providerConfigured(provider, env)) return true;
      continue;
    }
    const host = ollamaHost(env);
    const model = providerModel("ollama", env);
    try {
      const response = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(3000) });
      if (!response.ok) continue;
      const payload = (await response.json()) as { models?: Array<{ name?: string }> };
      const models = (payload.models ?? []).map((m) => m.name ?? "").filter(Boolean);
      if (models.some((m) => m === model || m.split(":")[0] === model)) return true;
    } catch {
      // Try next provider in chain.
    }
  }
  return false;
}

// ------------------------------------------------------------------- quota

export function currentMonth(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7);
}

/**
 * Per-profile monthly call limit for hosted AI providers.
 * - Local mode: unset or `0` means unlimited (`null`).
 * - Hosted mode (`HOSTED=1`): unset or `0` defaults to `300`.
 */
export function aiMonthlyLimit(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.AI_MONTHLY_LIMIT?.trim();
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
    if (parsed === 0) return isHosted(env) ? DEFAULT_HOSTED_MONTHLY_LIMIT : null;
  }
  return isHosted(env) ? DEFAULT_HOSTED_MONTHLY_LIMIT : null;
}

export interface AiUsageInfo {
  provider: AiProvider;
  used: number;
  limit: number | null;
  month: string;
}

export function getAiUsage(
  profileId: string = DEFAULT_PROFILE_ID,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): AiUsageInfo {
  const month = currentMonth(now);
  const row = database()
    .prepare("SELECT calls FROM ai_usage WHERE profile_id = ? AND month = ?")
    .get(profileId, month);
  return {
    provider: resolveProvider(env),
    used: Number(row?.calls ?? 0),
    limit: aiMonthlyLimit(env),
    month,
  };
}

export function assertAiQuota(
  profileId: string = DEFAULT_PROFILE_ID,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): void {
  const usage = getAiUsage(profileId, env, now);
  if (usage.limit !== null && usage.used >= usage.limit) {
    throw new AiQuotaError(usage.limit);
  }
}

export function incrementAiUsage(
  profileId: string = DEFAULT_PROFILE_ID,
  now: Date = new Date(),
): number {
  const db = database();
  const month = currentMonth(now);
  db.prepare(
    `INSERT INTO ai_usage (profile_id, month, calls) VALUES (?, ?, 1)
     ON CONFLICT(profile_id, month) DO UPDATE SET calls = calls + 1`,
  ).run(profileId, month);
  const row = db
    .prepare("SELECT calls FROM ai_usage WHERE profile_id = ? AND month = ?")
    .get(profileId, month);
  return Number(row?.calls ?? 1);
}

// ------------------------------------------------------------------ safety

const KNOWN_KEY_PATTERNS = [
  /gsk_[A-Za-z0-9_-]{8,}/g,
  /AIza[A-Za-z0-9_-]{12,}/g,
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
];

function redactSecret(text: string, secret?: string): string {
  let out = text;
  if (secret && secret.length > 0) {
    out = out.split(secret).join("[REDACTED]");
  }
  for (const pattern of KNOWN_KEY_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

function mapHttpError(
  provider: AiProvider,
  status: number,
  detail: string,
  secret: string,
  model: string,
): AiError {
  const label = providerLabel(provider);
  if (provider === "ollama") {
    const safe = redactSecret(detail, secret).slice(0, 200);
    if (/not found|no such model|pull/i.test(detail)) {
      return new AiError(`model "${model}" is not pulled — run: ollama pull ${model}`, {
        provider,
        status,
        retryable: false,
      });
    }
    return new AiError(`Ollama refused the request: ${safe || `HTTP ${status}`}`, {
      provider,
      status,
      retryable: status >= 500,
    });
  }

  if (status === 401 || status === 403) {
    return new AiError(
      `${label} rejected the API key (HTTP ${status}) — check ${keyEnvName(provider)}`,
      { provider, status, retryable: false },
    );
  }
  if (status === 429) {
    return new AiError(`${label} rate limit, try again in a minute`, {
      provider,
      status,
      retryable: true,
    });
  }
  if (status >= 500) {
    return new AiError(`${label} is temporarily unavailable (HTTP ${status}), try again shortly`, {
      provider,
      status,
      retryable: true,
    });
  }

  const safeDetail = redactSecret(detail, secret).trim().slice(0, 200);
  return new AiError(
    safeDetail ? `${label} request failed (HTTP ${status}): ${safeDetail}` : `${label} request failed (HTTP ${status})`,
    { provider, status, retryable: false },
  );
}

function mapFetchError(
  provider: AiProvider,
  error: unknown,
  timeoutMs: number,
  secret: string,
  host?: string,
): AiError {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : "";
  const isTimeout = name === "TimeoutError" || name === "AbortError" || /abort|timeout/i.test(rawMessage);
  if (provider === "ollama") {
    const safeMsg = isTimeout
      ? `Ollama timed out after ${timeoutMs / 1000}s — try a smaller model (OLLAMA_MODEL=llama3.2:3b)`
      : `cannot reach Ollama at ${host ?? DEFAULT_OLLAMA_HOST} — start it with "ollama serve" and try again`;
    return new AiError(safeMsg, { provider, retryable: isTimeout });
  }

  const label = providerLabel(provider);
  const safeMsg = isTimeout
    ? `${label} timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s`
    : `cannot reach ${label} — ${redactSecret(rawMessage, secret).slice(0, 160) || "network error"}`;
  return new AiError(safeMsg, { provider, retryable: true });
}

function extractErrorDetail(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const obj = payload as Record<string, unknown>;
  if (typeof obj.error === "string") return obj.error;
  if (obj.error && typeof obj.error === "object") {
    const msg = (obj.error as Record<string, unknown>).message;
    if (typeof msg === "string") return msg;
  }
  if (typeof obj.message === "string") return obj.message;
  return "";
}

// ----------------------------------------------------------------- schemas

const GEMINI_SCHEMA_KEYS = new Set([
  "type",
  "format",
  "description",
  "nullable",
  "enum",
  "properties",
  "required",
  "items",
]);

/** Strips JSON Schema keywords Gemini's `responseSchema` rejects (e.g. `maxLength`, `additionalProperties`). */
export function toGeminiSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(src)) {
    if (!GEMINI_SCHEMA_KEYS.has(key)) continue;
    if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      const props: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        props[propName] = toGeminiSchema(propSchema);
      }
      out.properties = props;
    } else if (key === "items") {
      out.items = toGeminiSchema(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function appendSchemaInstruction(prompt: string, schema: unknown): string {
  if (schema === undefined) {
    return `${prompt}\n\nRespond with a valid JSON object only.`;
  }
  return `${prompt}\n\nRespond with a valid JSON object matching this schema:\n${JSON.stringify(schema)}`;
}

function parseJsonObject(content: string, provider: AiProvider): Record<string, unknown> {
  const candidates: string[] = [content];
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const firstBrace = content.indexOf("{");
  const lastBrace = content.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(content.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try next recovery candidate.
    }
  }
  throw new AiError("could not read JSON out of the model's reply", {
    provider,
    retryable: true,
  });
}

// ------------------------------------------------------------------ callers

export interface GenerateTextInput {
  system?: string;
  prompt: string;
  timeoutMs?: number;
  profileId?: string;
  temperature?: number;
  /** Model override used only when the Ollama backend runs. */
  ollamaModel?: string;
  /** Optional env override (primarily for tests). */
  env?: NodeJS.ProcessEnv;
}

export interface GenerateJsonInput extends GenerateTextInput {
  schema?: unknown;
}

export interface GenerateTextResult {
  text: string;
  provider: AiProvider;
  model: string;
  evalCount?: number;
}

export interface GenerateJsonResult {
  data: Record<string, unknown>;
  /** Raw text returned by the backend (before JSON parsing). */
  rawText: string;
  provider: AiProvider;
  model: string;
  evalCount?: number;
}

interface RawBackendResult {
  text: string;
  provider: AiProvider;
  model: string;
  evalCount?: number;
}

async function callOllama(
  params: {
    system?: string;
    prompt: string;
    schema?: unknown;
    isJson: boolean;
    timeoutMs: number;
    temperature: number;
    ollamaModel?: string;
  },
  env: NodeJS.ProcessEnv,
): Promise<RawBackendResult> {
  const host = ollamaHost(env);
  const model = providerModel("ollama", env, params.ollamaModel);
  const keepAlive = env.OLLAMA_KEEP_ALIVE?.trim() || DEFAULT_OLLAMA_KEEP_ALIVE;
  const messages: Array<{ role: string; content: string }> = [];
  if (params.system) messages.push({ role: "system", content: params.system });
  messages.push({ role: "user", content: params.prompt });

  const body: Record<string, unknown> = {
    model,
    stream: false,
    keep_alive: keepAlive,
    options: { temperature: params.temperature, top_p: 0.9, num_ctx: 8192 },
    messages,
  };
  if (params.isJson) {
    body.format = params.schema ?? "json";
  }

  let response: Response;
  try {
    response = await fetch(`${host}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(params.timeoutMs),
    });
  } catch (error) {
    throw mapFetchError("ollama", error, params.timeoutMs, "", host);
  }

  const payload = (await response.json().catch(() => ({}))) as {
    message?: { content?: string };
    error?: string;
    eval_count?: number;
  };
  if (!response.ok) {
    throw mapHttpError("ollama", response.status, extractErrorDetail(payload), "", model);
  }

  const text = payload.message?.content?.trim() ?? "";
  if (!text) {
    throw new AiError("Ollama returned an empty response", { provider: "ollama", retryable: true });
  }
  return { text, provider: "ollama", model, evalCount: payload.eval_count };
}

async function callGroq(
  params: {
    system?: string;
    prompt: string;
    schema?: unknown;
    isJson: boolean;
    timeoutMs: number;
    temperature: number;
    profileId: string;
  },
  env: NodeJS.ProcessEnv,
): Promise<RawBackendResult> {
  const apiKey = apiKeyFor("groq", env);
  if (!apiKey) {
    throw new AiError("Groq is not configured — set GROQ_API_KEY", {
      provider: "groq",
      retryable: false,
    });
  }
  assertAiQuota(params.profileId, env);

  const model = providerModel("groq", env);
  const messages: Array<{ role: string; content: string }> = [];
  if (params.system) messages.push({ role: "system", content: params.system });
  messages.push({
    role: "user",
    content: params.isJson ? appendSchemaInstruction(params.prompt, params.schema) : params.prompt,
  });

  const body: Record<string, unknown> = {
    model,
    temperature: params.temperature,
    messages,
  };
  if (params.isJson) {
    body.response_format = { type: "json_object" };
  }

  let response: Response;
  try {
    response = await fetch(GROQ_CHAT_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(params.timeoutMs),
    });
  } catch (error) {
    throw mapFetchError("groq", error, params.timeoutMs, apiKey);
  }

  // Reached the hosted API — count this attempt against the profile's monthly quota.
  incrementAiUsage(params.profileId);

  const payload = (await response.json().catch(() => ({}))) as {
    choices?: Array<{ message?: { content?: string } }>;
    error?: unknown;
  };
  if (!response.ok) {
    throw mapHttpError("groq", response.status, extractErrorDetail(payload), apiKey, model);
  }

  const text = payload.choices?.[0]?.message?.content?.trim() ?? "";
  if (!text) {
    throw new AiError("Groq returned an empty response", { provider: "groq", retryable: true });
  }
  return { text, provider: "groq", model };
}

async function callGemini(
  params: {
    system?: string;
    prompt: string;
    schema?: unknown;
    isJson: boolean;
    timeoutMs: number;
    temperature: number;
    profileId: string;
  },
  env: NodeJS.ProcessEnv,
): Promise<RawBackendResult> {
  const apiKey = apiKeyFor("gemini", env);
  if (!apiKey) {
    throw new AiError("Gemini is not configured — set GEMINI_API_KEY", {
      provider: "gemini",
      retryable: false,
    });
  }
  assertAiQuota(params.profileId, env);

  const model = providerModel("gemini", env);
  const url = `${GEMINI_BASE_URL}/${encodeURIComponent(model)}:generateContent`;

  const generationConfig: Record<string, unknown> = {
    temperature: params.temperature,
  };
  if (params.isJson) {
    generationConfig.responseMimeType = "application/json";
    if (params.schema !== undefined) {
      generationConfig.responseSchema = toGeminiSchema(params.schema);
    }
  }

  const body: Record<string, unknown> = {
    ...(params.system ? { systemInstruction: { parts: [{ text: params.system }] } } : {}),
    contents: [{ role: "user", parts: [{ text: params.prompt }] }],
    generationConfig,
  };

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(params.timeoutMs),
    });
  } catch (error) {
    throw mapFetchError("gemini", error, params.timeoutMs, apiKey);
  }

  // Reached the hosted API — count this attempt against the profile's monthly quota.
  incrementAiUsage(params.profileId);

  const payload = (await response.json().catch(() => ({}))) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    error?: unknown;
  };
  if (!response.ok) {
    throw mapHttpError("gemini", response.status, extractErrorDetail(payload), apiKey, model);
  }

  const parts = payload.candidates?.[0]?.content?.parts ?? [];
  const text = parts
    .map((part) => (typeof part?.text === "string" ? part.text : ""))
    .join("")
    .trim();
  if (!text) {
    throw new AiError("Gemini returned an empty response", { provider: "gemini", retryable: true });
  }
  return { text, provider: "gemini", model };
}

async function callClaude(
  params: {
    system?: string;
    prompt: string;
    schema?: unknown;
    isJson: boolean;
    timeoutMs: number;
    temperature: number;
    profileId: string;
  },
  env: NodeJS.ProcessEnv,
): Promise<RawBackendResult> {
  const apiKey = apiKeyFor("claude", env);
  if (!apiKey) {
    throw new AiError("Claude is not configured — set ANTHROPIC_API_KEY", {
      provider: "claude",
      retryable: false,
    });
  }
  assertAiQuota(params.profileId, env);

  const model = providerModel("claude", env);
  const body: Record<string, unknown> = {
    model,
    max_tokens: 4096,
    temperature: params.temperature,
    ...(params.system ? { system: params.system } : {}),
    messages: [
      {
        role: "user",
        content: params.isJson ? appendSchemaInstruction(params.prompt, params.schema) : params.prompt,
      },
    ],
  };

  let response: Response;
  try {
    response = await fetch(ANTHROPIC_MESSAGES_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": ANTHROPIC_VERSION,
        "x-api-key": apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(params.timeoutMs),
    });
  } catch (error) {
    throw mapFetchError("claude", error, params.timeoutMs, apiKey);
  }

  // Reached the hosted API — count this attempt against the profile's monthly quota.
  incrementAiUsage(params.profileId);

  const payload = (await response.json().catch(() => ({}))) as {
    content?: Array<{ type?: string; text?: string }>;
    error?: unknown;
  };
  if (!response.ok) {
    throw mapHttpError("claude", response.status, extractErrorDetail(payload), apiKey, model);
  }

  const text = (payload.content ?? [])
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text!)
    .join("")
    .trim();
  if (!text) {
    throw new AiError("Claude returned an empty response", { provider: "claude", retryable: true });
  }
  return { text, provider: "claude", model };
}

async function runWithFallback(
  params: {
    system?: string;
    prompt: string;
    schema?: unknown;
    isJson: boolean;
    timeoutMs: number;
    temperature: number;
    profileId: string;
    ollamaModel?: string;
  },
  env: NodeJS.ProcessEnv,
): Promise<RawBackendResult & { parsed?: Record<string, unknown> }> {
  const chain = resolveProviderChain(env);
  const errors: AiError[] = [];

  for (const provider of chain) {
    try {
      const raw =
        provider === "ollama"
          ? await callOllama(params, env)
          : provider === "groq"
            ? await callGroq(params, env)
            : provider === "gemini"
              ? await callGemini(params, env)
              : await callClaude(params, env);

      if (params.isJson) {
        const parsed = parseJsonObject(raw.text, provider);
        return { ...raw, parsed };
      }
      return raw;
    } catch (error) {
      if (error instanceof AiQuotaError) {
        throw error;
      }
      const aiErr =
        error instanceof AiError
          ? error
          : new AiError(redactSecret(error instanceof Error ? error.message : String(error)), {
              provider,
              retryable: true,
            });
      errors.push(aiErr);
    }
  }

  if (errors.length === 1) throw errors[0]!;
  throw new AiError(errors.map((e) => e.message).join("; "), {
    retryable: errors.some((e) => e.retryable),
    provider: errors.at(-1)?.provider,
  });
}

function defaultTimeoutFor(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.OLLAMA_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
}

export async function generateTextWithMeta(input: GenerateTextInput): Promise<GenerateTextResult> {
  const env = input.env ?? process.env;
  const timeoutMs = input.timeoutMs ?? defaultTimeoutFor(env);
  const raw = await runWithFallback(
    {
      system: input.system,
      prompt: input.prompt,
      isJson: false,
      timeoutMs,
      temperature: input.temperature ?? 0.3,
      profileId: input.profileId ?? DEFAULT_PROFILE_ID,
      ollamaModel: input.ollamaModel,
    },
    env,
  );
  return {
    text: raw.text,
    provider: raw.provider,
    model: raw.model,
    evalCount: raw.evalCount,
  };
}

export async function generateText(input: GenerateTextInput): Promise<string> {
  const result = await generateTextWithMeta(input);
  return result.text;
}

export async function generateJsonWithMeta(input: GenerateJsonInput): Promise<GenerateJsonResult> {
  const env = input.env ?? process.env;
  const timeoutMs = input.timeoutMs ?? defaultTimeoutFor(env);
  const raw = await runWithFallback(
    {
      system: input.system,
      prompt: input.prompt,
      schema: input.schema,
      isJson: true,
      timeoutMs,
      temperature: input.temperature ?? 0.3,
      profileId: input.profileId ?? DEFAULT_PROFILE_ID,
      ollamaModel: input.ollamaModel,
    },
    env,
  );
  return {
    data: raw.parsed!,
    rawText: raw.text,
    provider: raw.provider,
    model: raw.model,
    evalCount: raw.evalCount,
  };
}

export async function generateJson(input: GenerateJsonInput): Promise<Record<string, unknown>> {
  const result = await generateJsonWithMeta(input);
  return result.data;
}
