import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, test } from "node:test";
import {
  AuthError,
  AuthRateLimiter,
  clearSessionCookie,
  hashPassword,
  login,
  logout,
  parseSessionCookie,
  resetAuthRateLimits,
  sessionCookie,
  sessionUser,
  signup,
  userOwnsProfile,
  verifyPassword,
} from "../src/auth.js";
import { DEFAULT_PROFILE_ID, database, migrateAuth } from "../src/db.js";
import { listProfiles } from "../src/profiles.js";
import { handleRequest } from "../src/server.js";
import * as store from "../src/store.js";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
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
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-auth-data-"));
  process.env.SOLO_OUT_DIR = await mkdtemp(join(tmpdir(), "joblio-auth-out-"));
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
  ip?: string;
}): Promise<{ status: number; headers: Record<string, string>; json: Record<string, unknown> }> {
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
    socket: { remoteAddress: opts.ip ?? "127.0.0.1" },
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
  };
}

test("scrypt hashPassword and verifyPassword enforce format and length rules", async () => {
  const hash = await hashPassword("correct horse battery staple");
  const parts = hash.split("$");
  assert.equal(parts.length, 6);
  assert.equal(parts[0], "scrypt");
  assert.equal(parts[1], "16384");
  assert.equal(parts[2], "8");
  assert.equal(parts[3], "1");

  assert.equal(await verifyPassword("correct horse battery staple", hash), true);
  assert.equal(await verifyPassword("wrong horse battery staple", hash), false);
  assert.equal(await verifyPassword("correct horse battery staple", "invalid-hash"), false);
  assert.equal(await verifyPassword("correct horse battery staple", "scrypt$999999999$8$1$AAAA$BBBB"), false);

  // Salted: same password produces distinct hashes.
  const hash2 = await hashPassword("correct horse battery staple");
  assert.notEqual(hash, hash2);

  await assert.rejects(() => hashPassword("short"), (err: unknown) => err instanceof AuthError && err.status === 400);
  await assert.rejects(
    () => hashPassword("x".repeat(201)),
    (err: unknown) => err instanceof AuthError && err.status === 400,
  );
});

test("migrateAuth is idempotent and leaves existing profiles owned by NULL", async () => {
  await setupTempEnv();
  const db = database();
  migrateAuth(db);
  migrateAuth(db);

  const row = db.prepare("SELECT owner_user_id FROM profiles WHERE id = ?").get(DEFAULT_PROFILE_ID);
  assert.ok(row);
  assert.equal(row.owner_user_id, null);

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('users', 'sessions') ORDER BY name")
    .all()
    .map((r) => r.name as string);
  assert.deepEqual(tables, ["sessions", "users"]);
});

test("signup, login, sessionUser, cookie flags, and logout work end to end", async () => {
  await setupTempEnv({ SIGNUP: "open" });

  const user = await signup("Alice@Example.com", "strong-password-123");
  assert.equal(user.email, "alice@example.com");
  assert.equal(user.disabled, false);

  const profiles = listProfiles(user.id);
  assert.equal(profiles.length, 1);
  assert.equal(profiles[0]!.id, `u-${user.id.slice(0, 8).toLowerCase()}`);
  assert.equal(profiles[0]!.name, "alice");
  assert.equal(profiles[0]!.type, "person");

  // Duplicate email is rejected case-insensitively.
  await assert.rejects(
    () => signup("alice@example.com", "another-strong-password"),
    (err: unknown) => err instanceof AuthError && err.status === 409,
  );

  // Wrong password and unknown user return the exact same error message.
  let wrongPassMsg = "";
  let unknownUserMsg = "";
  await assert.rejects(
    () => login("alice@example.com", "wrong-password-123"),
    (err: unknown) => {
      assert.ok(err instanceof AuthError);
      assert.equal(err.status, 401);
      wrongPassMsg = err.message;
      return true;
    },
  );
  await assert.rejects(
    () => login("nobody@example.com", "wrong-password-123"),
    (err: unknown) => {
      assert.ok(err instanceof AuthError);
      assert.equal(err.status, 401);
      unknownUserMsg = err.message;
      return true;
    },
  );
  assert.equal(wrongPassMsg, "Invalid email or password");
  assert.equal(unknownUserMsg, wrongPassMsg);

  const loggedIn = await login("ALICE@example.com", "strong-password-123");
  assert.equal(loggedIn.user.id, user.id);

  // Raw token is not stored in sessions table.
  const storedRows = database().prepare("SELECT token_hash FROM sessions").all();
  assert.equal(storedRows.length, 1);
  assert.notEqual(storedRows[0]!.token_hash, loggedIn.token);

  const httpCookie = sessionCookie(loggedIn.token, {});
  assert.ok(httpCookie.includes("HttpOnly"));
  assert.ok(httpCookie.includes("SameSite=Lax"));
  assert.ok(httpCookie.includes("Max-Age=2592000"));
  assert.equal(httpCookie.includes("Secure"), false);

  const httpsCookie = sessionCookie(loggedIn.token, { SITE_ORIGIN: "https://app.example.com" });
  assert.ok(httpsCookie.includes("Secure"));
  assert.ok(clearSessionCookie({ SITE_ORIGIN: "https://app.example.com" }).includes("Max-Age=0"));

  const header = `joblio_session=${loggedIn.token}`;
  assert.equal(parseSessionCookie(header), loggedIn.token);
  assert.equal(sessionUser(header)?.id, user.id);

  assert.equal(logout(loggedIn.token), true);
  assert.equal(sessionUser(header), undefined);
});

test("disabled user is refused at login and existing sessions stop working", async () => {
  await setupTempEnv({ SIGNUP: "open" });

  const user = await signup("bob@example.com", "strong-password-123");
  const loggedIn = await login("bob@example.com", "strong-password-123");
  assert.equal(sessionUser(`joblio_session=${loggedIn.token}`)?.id, user.id);

  database().prepare("UPDATE users SET disabled = 1 WHERE id = ?").run(user.id);

  assert.equal(sessionUser(`joblio_session=${loggedIn.token}`), undefined);
  await assert.rejects(
    () => login("bob@example.com", "strong-password-123"),
    (err: unknown) => err instanceof AuthError && err.status === 401 && err.message === "Invalid email or password",
  );
});

test("invite policy closes signup without INVITE_CODE, rejects wrong code, allows right code", async () => {
  await setupTempEnv(); // default SIGNUP=invite, INVITE_CODE unset

  await assert.rejects(
    () => signup("a@example.com", "strong-password-123"),
    (err: unknown) => err instanceof AuthError && err.status === 403,
  );

  process.env.INVITE_CODE = "secret-invite-42";
  await assert.rejects(
    () => signup("a@example.com", "strong-password-123", { inviteCode: "wrong-code" }),
    (err: unknown) => err instanceof AuthError && err.status === 403,
  );

  const created = await signup("a@example.com", "strong-password-123", { inviteCode: "secret-invite-42" });
  assert.equal(created.email, "a@example.com");

  process.env.SIGNUP = "closed";
  await assert.rejects(
    () => signup("b@example.com", "strong-password-123", { inviteCode: "secret-invite-42" }),
    (err: unknown) => err instanceof AuthError && err.status === 403,
  );
});

test("session expiry slides on use and removes expired sessions", async () => {
  await setupTempEnv({ SIGNUP: "open" });

  const t0 = Date.parse("2026-12-01T00:00:00.000Z");
  await signup("slide@example.com", "strong-password-123", { now: t0 });
  const loggedIn = await login("slide@example.com", "strong-password-123", { now: t0 });
  const header = `joblio_session=${loggedIn.token}`;

  // Use at day 20 -> slides expiry to day 50.
  assert.ok(sessionUser(header, { now: t0 + 20 * DAY_MS }));
  // Still valid at day 40 (past the original day-30 expiry).
  assert.ok(sessionUser(header, { now: t0 + 40 * DAY_MS }));
  // Expired at day 71 (>30 days after day-40 use).
  assert.equal(sessionUser(header, { now: t0 + 71 * DAY_MS }), undefined);
  assert.equal(database().prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n, 0);
});

test("rate limiter enforces 8 per (ip+email) and 30 per ip within 10 minutes", () => {
  const limiter = new AuthRateLimiter();
  const t0 = 1_000_000;

  for (let i = 0; i < 8; i++) {
    assert.equal(limiter.check("10.0.0.1", "user@example.com", t0 + i * 1000).allowed, true);
  }
  const blockedPair = limiter.check("10.0.0.1", "user@example.com", t0 + 10_000);
  assert.equal(blockedPair.allowed, false);
  assert.ok(blockedPair.retryAfterSeconds > 0);

  // Different email from same IP still works until hitting the 30/ip limit.
  for (let i = 0; i < 22; i++) {
    assert.equal(limiter.check("10.0.0.1", `other${i}@example.com`, t0 + 20_000).allowed, true);
  }
  const blockedIp = limiter.check("10.0.0.1", "brandnew@example.com", t0 + 25_000);
  assert.equal(blockedIp.allowed, false);
  assert.ok(blockedIp.retryAfterSeconds > 0);

  // Window expires after 10 minutes.
  assert.equal(limiter.check("10.0.0.1", "user@example.com", t0 + 10 * MINUTE_MS + 1000).allowed, true);
});

test("hosted HTTP mode enforces auth, Origin checks, and strict per-user profile/job isolation", async () => {
  await setupTempEnv({
    HOSTED: "1",
    SIGNUP: "invite",
    INVITE_CODE: "alpha-code",
    SITE_ORIGIN: "https://app.example.com",
  });

  // Health endpoint is public and minimal in hosted mode.
  const health = await callHttp({ method: "GET", url: "/api/health" });
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true });

  // Unauthenticated access is refused with 401.
  assert.equal((await callHttp({ method: "GET", url: "/api/jobs" })).status, 401);
  assert.equal((await callHttp({ method: "GET", url: "/api/auth/me" })).status, 401);

  // Foreign Origin is refused on state-changing requests.
  const badOrigin = await callHttp({
    method: "POST",
    url: "/api/auth/login",
    headers: { origin: "https://evil.example" },
    body: { email: "a@example.com", password: "strong-password-123" },
  });
  assert.equal(badOrigin.status, 403);

  // Signup A and B with matching SITE_ORIGIN.
  const signupA = await callHttp({
    method: "POST",
    url: "/api/auth/signup",
    headers: { origin: "https://app.example.com" },
    body: { email: "a@example.com", password: "strong-password-123", inviteCode: "alpha-code" },
    ip: "10.0.0.10",
  });
  assert.equal(signupA.status, 201);
  assert.equal("password" in signupA.json, false);
  assert.equal("passwordHash" in signupA.json, false);
  const cookieA = signupA.headers["set-cookie"]!.split(";")[0]!;
  assert.ok(signupA.headers["set-cookie"]!.includes("Secure"));
  const profileA = (signupA.json.profiles as Array<{ id: string }>)[0]!.id;
  const userA = (signupA.json.user as { id: string }).id;

  const signupB = await callHttp({
    method: "POST",
    url: "/api/auth/signup",
    headers: { origin: "https://app.example.com" },
    body: { email: "b@example.com", password: "strong-password-123", inviteCode: "alpha-code" },
    ip: "10.0.0.11",
  });
  assert.equal(signupB.status, 201);
  const cookieB = signupB.headers["set-cookie"]!.split(";")[0]!;
  const profileB = (signupB.json.profiles as Array<{ id: string }>)[0]!.id;
  const userB = (signupB.json.user as { id: string }).id;

  assert.equal(userOwnsProfile(userA, profileA), true);
  assert.equal(userOwnsProfile(userA, profileB), false);
  assert.equal(userOwnsProfile(userA, DEFAULT_PROFILE_ID), false);
  assert.equal(userOwnsProfile(userB, profileB), true);

  // /api/auth/me returns only own profiles.
  const meA = await callHttp({ method: "GET", url: "/api/auth/me", headers: { cookie: cookieA } });
  assert.equal(meA.status, 200);
  assert.deepEqual(
    (meA.json.profiles as Array<{ id: string }>).map((p) => p.id),
    [profileA],
  );

  // /api/profiles excludes the other user's profiles.
  const listA = await callHttp({ method: "GET", url: "/api/profiles", headers: { cookie: cookieA } });
  assert.equal(listA.status, 200);
  assert.deepEqual(
    (listA.json.profiles as Array<{ id: string }>).map((p) => p.id),
    [profileA],
  );

  // Shared job gets isolated state per user profile.
  await store.upsertMany(
    [{ id: "shared-role", company: "Acme", role: "Engineer", status: "NEW", addedAt: new Date().toISOString() }],
    {},
    profileA,
  );
  const patchStatusA = await callHttp({
    method: "POST",
    url: "/api/jobs/shared-role/status",
    headers: { cookie: cookieA, origin: "https://app.example.com" },
    body: { status: "DRAFTED" },
  });
  assert.equal(patchStatusA.status, 200);

  const patchStatusB = await callHttp({
    method: "POST",
    url: "/api/jobs/shared-role/status",
    headers: { cookie: cookieB, origin: "https://app.example.com" },
    body: { status: "REJECTED" },
  });
  assert.equal(patchStatusB.status, 200);

  assert.equal((await store.get("shared-role", profileA))?.status, "DRAFTED");
  assert.equal((await store.get("shared-role", profileB))?.status, "REJECTED");

  // What A corrects on a shared job is A's alone, and saving the pipeline back edits nothing.
  const asA = { cookie: cookieA, origin: "https://app.example.com" };
  const asB = { cookie: cookieB, origin: "https://app.example.com" };
  const edit = { notes: "asked for 40 LPA", role: "Lead Engineer", applyUrl: "https://mine.example/apply" };
  assert.equal((await callHttp({ method: "PATCH", url: "/api/jobs/shared-role", headers: asA, body: edit })).status, 200);
  await callHttp({ method: "POST", url: "/api/jobs/shared-role/pipeline", headers: asA, body: { nextAction: "Call" } });
  const editedA = await store.get("shared-role", profileA);
  const seenByB = await store.get("shared-role", profileB);
  assert.deepEqual([editedA?.notes, editedA?.role, editedA?.applyUrl, editedA?.nextAction], [edit.notes, edit.role, edit.applyUrl, "Call"]);
  assert.deepEqual([seenByB?.notes, seenByB?.role, seenByB?.applyUrl], [undefined, "Engineer", undefined]);

  // A job added or pasted by hand belongs to the person who added it, even when two people add the same one.
  const byHand = { company: "Quiet Co", role: "Designer", notes: "referred by a friend" };
  const addedA = await callHttp({ method: "POST", url: "/api/jobs", headers: asA, body: byHand });
  const addedB = await callHttp({ method: "POST", url: "/api/jobs", headers: asB, body: { ...byHand, notes: "saw a poster" } });
  assert.deepEqual([addedA.status, addedB.status], [200, 200]);
  const pasted = "Company: Hidden Ltd\nRole: Tester\nEmail: jobs@hidden.example";
  assert.equal((await callHttp({ method: "POST", url: "/api/ingest", headers: asA, body: { text: pasted, dryRun: false } })).status, 200);
  const notesOf = async (id: string) => (await store.load(id)).filter((j) => j.company === "Quiet Co").map((j) => j.notes);
  assert.deepEqual(await notesOf(profileA), ["referred by a friend"]);
  assert.deepEqual(await notesOf(profileB), ["saw a poster"]);
  assert.equal((await store.load(profileA)).some((j) => j.company === "Hidden Ltd"), true);
  assert.equal((await store.load(profileB)).some((j) => j.company === "Hidden Ltd"), false);

  // User A requesting user B's profile id gets 404 (never 403).
  const crossProfileJobs = await callHttp({
    method: "GET",
    url: `/api/jobs?profile=${encodeURIComponent(profileB)}`,
    headers: { cookie: cookieA },
  });
  assert.equal(crossProfileJobs.status, 404);
  assert.equal(crossProfileJobs.json.error, "unknown profile");

  const crossProfileGet = await callHttp({
    method: "GET",
    url: `/api/profiles/${encodeURIComponent(profileB)}`,
    headers: { cookie: cookieA },
  });
  assert.equal(crossProfileGet.status, 404);
  assert.equal(crossProfileGet.json.error, "unknown profile");

  const crossProfileRename = await callHttp({
    method: "PATCH",
    url: `/api/profiles/${encodeURIComponent(profileB)}`,
    headers: { cookie: cookieA, origin: "https://app.example.com" },
    body: { name: "Hijacked" },
  });
  assert.equal(crossProfileRename.status, 404);
  assert.equal(crossProfileRename.json.error, "unknown profile");

  const crossProfileDelete = await callHttp({
    method: "DELETE",
    url: `/api/profiles/${encodeURIComponent(profileB)}`,
    headers: { cookie: cookieA, origin: "https://app.example.com" },
  });
  assert.equal(crossProfileDelete.status, 404);
  assert.equal(crossProfileDelete.json.error, "unknown profile");

  // User A can create a second person profile (owned by A) and rename/delete it.
  const createdA2 = await callHttp({
    method: "POST",
    url: "/api/profiles",
    headers: { cookie: cookieA, origin: "https://app.example.com" },
    body: { type: "person", name: "Alice Secondary" },
  });
  assert.equal(createdA2.status, 201);
  const profileA2 = (createdA2.json.profile as { id: string }).id;
  assert.equal(userOwnsProfile(userA, profileA2), true);
  assert.equal(userOwnsProfile(userB, profileA2), false);

  const renamedA2 = await callHttp({
    method: "PATCH",
    url: `/api/profiles/${encodeURIComponent(profileA2)}`,
    headers: { cookie: cookieA, origin: "https://app.example.com" },
    body: { name: "Alice Alt" },
  });
  assert.equal(renamedA2.status, 200);
  assert.equal((renamedA2.json.profile as { name: string }).name, "Alice Alt");

  const deletedA2 = await callHttp({
    method: "DELETE",
    url: `/api/profiles/${encodeURIComponent(profileA2)}`,
    headers: { cookie: cookieA, origin: "https://app.example.com" },
  });
  assert.equal(deletedA2.status, 200);
  assert.equal(userOwnsProfile(userA, profileA2), false);
});

test("local mode (HOSTED unset) has no login guard", async () => {
  await setupTempEnv(); // HOSTED unset

  const profiles = await callHttp({ method: "GET", url: "/api/profiles" });
  assert.equal(profiles.status, 200);
  assert.ok(Array.isArray(profiles.json.profiles));
  assert.equal((profiles.json.profiles as Array<{ id: string }>)[0]!.id, DEFAULT_PROFILE_ID);

  const jobs = await callHttp({ method: "GET", url: "/api/jobs" });
  assert.equal(jobs.status, 200);
  assert.ok(Array.isArray(jobs.json.jobs));
});
