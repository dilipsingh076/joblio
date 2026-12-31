import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, test } from "node:test";
import { resetAuthRateLimits } from "../src/auth.js";
import { handleRequest } from "../src/server.js";
import {
  PROFILE_STORAGE_KEY,
  clearStoredProfile,
  createUnauthorizedNotifier,
  isAuthPath,
  normalizeSignupMode,
  parseAuthMeResult,
  shouldTriggerUnauthorized,
} from "../web/src/authState.js";

const SAVED_ENV = {
  SOLO_DATA_DIR: process.env.SOLO_DATA_DIR,
  SOLO_OUT_DIR: process.env.SOLO_OUT_DIR,
  HOSTED: process.env.HOSTED,
  SIGNUP: process.env.SIGNUP,
  INVITE_CODE: process.env.INVITE_CODE,
  SITE_ORIGIN: process.env.SITE_ORIGIN,
};

function restoreEnv(): void {
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => {
  restoreEnv();
  resetAuthRateLimits();
});

async function setupTempEnv(extra: Record<string, string | undefined> = {}): Promise<void> {
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-auth-client-data-"));
  process.env.SOLO_OUT_DIR = await mkdtemp(join(tmpdir(), "joblio-auth-client-out-"));
  delete process.env.HOSTED;
  delete process.env.SIGNUP;
  delete process.env.INVITE_CODE;
  delete process.env.SITE_ORIGIN;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetAuthRateLimits();
}

async function callHttp(opts: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; headers: Record<string, string>; json: Record<string, unknown>; text: string }> {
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
  const outHeaders: Record<string, string> = {};
  const chunks: Buffer[] = [];
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });

  const res = {
    headersSent: false,
    writeHead(code: number, headers?: Record<string, string | string[]>) {
      status = code;
      this.headersSent = true;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          outHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join("; ") : String(v);
        }
      }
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
    headers: outHeaders,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    text,
  };
}

test("shouldTriggerUnauthorized only fires for non-auth 401s in hosted mode", () => {
  assert.equal(isAuthPath("/api/auth/login"), true);
  assert.equal(isAuthPath("/api/auth/me?foo=1"), true);
  assert.equal(isAuthPath("/api/jobs"), false);

  // Local mode never triggers.
  assert.equal(shouldTriggerUnauthorized("/api/jobs", 401, false), false);

  // Hosted mode triggers only on 401 for non-auth routes.
  assert.equal(shouldTriggerUnauthorized("/api/jobs", 401, true), true);
  assert.equal(shouldTriggerUnauthorized("/api/resumes?filename=cv.pdf", 401, true), true);
  assert.equal(shouldTriggerUnauthorized("/api/jobs", 403, true), false);
  assert.equal(shouldTriggerUnauthorized("/api/jobs", 500, true), false);
  assert.equal(shouldTriggerUnauthorized("/api/auth/login", 401, true), false);
  assert.equal(shouldTriggerUnauthorized("/api/auth/signup", 401, true), false);
  assert.equal(shouldTriggerUnauthorized("/api/auth/me", 401, true), false);
});

test("createUnauthorizedNotifier fires once until reset", () => {
  let count = 0;
  const notifier = createUnauthorizedNotifier(() => {
    count += 1;
  });

  assert.equal(notifier.notify(), true);
  assert.equal(notifier.notify(), false);
  assert.equal(count, 1);

  notifier.reset();
  assert.equal(notifier.notify(), true);
  assert.equal(count, 2);
});

test("parseAuthMeResult and normalizeSignupMode handle local, signed-in, and 401 payloads", () => {
  assert.equal(normalizeSignupMode("open"), "open");
  assert.equal(normalizeSignupMode("invite"), "invite");
  assert.equal(normalizeSignupMode("closed"), "closed");
  assert.equal(normalizeSignupMode("unexpected"), "closed");
  assert.equal(normalizeSignupMode(undefined), "closed");

  assert.deepEqual(parseAuthMeResult(200, { hosted: false }), { state: "local" });
  assert.deepEqual(parseAuthMeResult(401, { hosted: true, signup: "invite" }), {
    state: "unauthenticated",
    signup: "invite",
  });
  assert.deepEqual(
    parseAuthMeResult(200, {
      hosted: true,
      user: { id: "u1", email: "alice@example.com" },
      profiles: [{ id: "u-1", name: "alice", type: "person" }],
      signup: "open",
    }),
    {
      state: "authenticated",
      user: { id: "u1", email: "alice@example.com" },
      signup: "open",
    },
  );
  assert.deepEqual(parseAuthMeResult(401, {}), {
    state: "unauthenticated",
    signup: "closed",
  });
});

test("clearStoredProfile removes joblio-profile and ignores storage errors", () => {
  const removed: string[] = [];
  clearStoredProfile({
    removeItem(key) {
      removed.push(key);
    },
  });
  assert.deepEqual(removed, [PROFILE_STORAGE_KEY]);

  // Does not throw when storage throws.
  clearStoredProfile({
    removeItem() {
      throw new Error("quota/private mode");
    },
  });
});

test("GET /api/auth/me answers in local and hosted modes without exposing INVITE_CODE", async () => {
  // Local mode: 200 { hosted: false }.
  await setupTempEnv();
  const localMe = await callHttp({ method: "GET", url: "/api/auth/me" });
  assert.equal(localMe.status, 200);
  assert.deepEqual(localMe.json, { hosted: false });

  // Hosted mode with SIGNUP=invite and unset INVITE_CODE reports signup: "closed".
  await setupTempEnv({ HOSTED: "1", SIGNUP: "invite" });
  const unavailMe = await callHttp({ method: "GET", url: "/api/auth/me" });
  assert.equal(unavailMe.status, 401);
  assert.equal(unavailMe.json.hosted, true);
  assert.equal(unavailMe.json.signup, "closed");

  // Hosted mode with INVITE_CODE set reports signup: "invite" and never leaks the code.
  const secretInvite = "super-secret-invite-999";
  await setupTempEnv({ HOSTED: "1", SIGNUP: "invite", INVITE_CODE: secretInvite });
  const signedOutMe = await callHttp({ method: "GET", url: "/api/auth/me" });
  assert.equal(signedOutMe.status, 401);
  assert.equal(signedOutMe.json.hosted, true);
  assert.equal(signedOutMe.json.signup, "invite");
  assert.equal(signedOutMe.text.includes(secretInvite), false);

  const created = await callHttp({
    method: "POST",
    url: "/api/auth/signup",
    body: { email: "me@example.com", password: "strong-password-123", inviteCode: secretInvite },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.hosted, true);
  assert.equal(created.json.signup, "invite");
  assert.equal(created.text.includes(secretInvite), false);

  const cookie = created.headers["set-cookie"]!.split(";")[0]!;
  const signedInMe = await callHttp({
    method: "GET",
    url: "/api/auth/me",
    headers: { cookie },
  });
  assert.equal(signedInMe.status, 200);
  assert.equal(signedInMe.json.hosted, true);
  assert.equal(signedInMe.json.signup, "invite");
  assert.equal((signedInMe.json.user as { email: string }).email, "me@example.com");
  assert.ok(Array.isArray(signedInMe.json.profiles));
  assert.equal(signedInMe.text.includes(secretInvite), false);
});
