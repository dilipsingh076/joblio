import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { afterEach, test } from "node:test";
import { resetAuthRateLimits } from "../src/auth.js";
import { database } from "../src/db.js";
import {
  dataDir,
  dataDirFor,
  jobOutDir,
  outDir,
  outDirFor,
  profileDir,
  profileDirFor,
  userScope,
} from "../src/paths.js";
import * as sentlog from "../src/sentlog.js";
import { handleRequest } from "../src/server.js";
import * as store from "../src/store.js";
import * as suppression from "../src/suppression.js";

const SAVED_ENV = {
  SOLO_DATA_DIR: process.env.SOLO_DATA_DIR,
  SOLO_PROFILE_DIR: process.env.SOLO_PROFILE_DIR,
  SOLO_OUT_DIR: process.env.SOLO_OUT_DIR,
  HOSTED: process.env.HOSTED,
  SIGNUP: process.env.SIGNUP,
  SITE_ORIGIN: process.env.SITE_ORIGIN,
  INVITE_CODE: process.env.INVITE_CODE,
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

async function setupTempEnv(extra: Record<string, string | undefined> = {}): Promise<{
  data: string;
  profile: string;
  out: string;
}> {
  const data = await mkdtemp(join(tmpdir(), "joblio-uf-data-"));
  const profile = await mkdtemp(join(tmpdir(), "joblio-uf-profile-"));
  const out = await mkdtemp(join(tmpdir(), "joblio-uf-out-"));
  process.env.SOLO_DATA_DIR = data;
  process.env.SOLO_PROFILE_DIR = profile;
  process.env.SOLO_OUT_DIR = out;
  delete process.env.HOSTED;
  delete process.env.SIGNUP;
  delete process.env.INVITE_CODE;
  delete process.env.SITE_ORIGIN;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetAuthRateLimits();
  return { data, profile, out };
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
  const done = new Promise<void>((resolveDone) => {
    finish = resolveDone;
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

test("local mode keeps exact same paths as before (including SOLO_* overrides)", async () => {
  const dirs = await setupTempEnv();

  assert.equal(profileDirFor("me"), dirs.profile);
  assert.equal(dataDirFor("me"), dirs.data);
  assert.equal(outDirFor("me"), dirs.out);
  assert.equal(jobOutDir("acme-eng", "me"), resolve(dirs.out, "acme-eng"));

  assert.equal(profileDirFor("company-one"), dirs.profile);
  assert.equal(dataDirFor("company-one"), dirs.data);
  assert.equal(outDirFor("company-one"), join(dirs.out, "company-one"));
  assert.equal(jobOutDir("lead-1", "company-one"), resolve(dirs.out, "company-one", "lead-1"));

  assert.equal(profileDir(), dirs.profile);
  assert.equal(dataDir(), dirs.data);
  assert.equal(outDir(), dirs.out);
});

test("hosted mode isolates same profile id 'me' across different owners and rejects traversal ids", async () => {
  const dirs = await setupTempEnv({ HOSTED: "1" });

  const scopeA = userScope("me", "user-alpha");
  const scopeB = userScope("me", "user-beta");

  assert.notEqual(scopeA.base, scopeB.base);
  assert.equal(scopeA.profileDir, resolve(dirs.data, "users", "user-alpha", "me", "profile"));
  assert.equal(scopeA.dataDir, resolve(dirs.data, "users", "user-alpha", "me", "data"));
  assert.equal(scopeA.outDir, resolve(dirs.data, "users", "user-alpha", "me", "out"));
  assert.equal(scopeB.profileDir, resolve(dirs.data, "users", "user-beta", "me", "profile"));
  assert.equal(jobOutDir("job-1", "me", "user-alpha"), resolve(scopeA.outDir, "job-1"));
  assert.equal(jobOutDir("job-1", "me", "user-beta"), resolve(scopeB.outDir, "job-1"));
  assert.notEqual(jobOutDir("job-1", "me", "user-alpha"), jobOutDir("job-1", "me", "user-beta"));

  // Missing owner in hosted mode fails closed.
  assert.throws(() => userScope("me"), /owner/i);
  assert.throws(() => profileDirFor("me"), /owner/i);

  // Traversal and invalid ids are rejected.
  assert.throws(() => userScope("../etc", "user-alpha"), /Invalid profile id/i);
  assert.throws(() => userScope("me", "../other"), /Invalid owner user id/i);
  assert.throws(() => userScope("me", "user/slash"), /Invalid owner user id/i);
  assert.throws(() => userScope("me", "user\\slash"), /Invalid owner user id/i);
  assert.throws(() => userScope("bad id", "user-alpha"), /Invalid profile id/i);
  assert.throws(() => jobOutDir("../secret", "me", "user-alpha"), /Invalid job id/i);
  assert.throws(() => jobOutDir("a/b", "me", "user-alpha"), /Invalid job id/i);
  assert.throws(() => jobOutDir("..", "me", "user-alpha"), /Invalid job id/i);
});

test("hosted HTTP API keeps CV/sender/answers/preferences/outreach/autopilot/sentlog strictly isolated per user", async () => {
  await setupTempEnv({
    HOSTED: "1",
    SIGNUP: "open",
    SITE_ORIGIN: "https://app.example.com",
  });
  const origin = { origin: "https://app.example.com" };

  const signupA = await callHttp({
    method: "POST",
    url: "/api/auth/signup",
    headers: origin,
    body: { email: "alice@example.com", password: "alice-strong-password-1" },
    ip: "10.1.0.1",
  });
  assert.equal(signupA.status, 201);
  const cookieA = signupA.headers["set-cookie"]!.split(";")[0]!;
  const userA = (signupA.json.user as { id: string }).id;
  const profileA = (signupA.json.profiles as Array<{ id: string }>)[0]!.id;

  const signupB = await callHttp({
    method: "POST",
    url: "/api/auth/signup",
    headers: origin,
    body: { email: "bob@example.com", password: "bob-strong-password-2" },
    ip: "10.1.0.2",
  });
  assert.equal(signupB.status, 201);
  const cookieB = signupB.headers["set-cookie"]!.split(";")[0]!;
  const userB = (signupB.json.user as { id: string }).id;
  const profileB = (signupB.json.profiles as Array<{ id: string }>)[0]!.id;

  // User A writes sender, answers, preferences, outreach message, autopilot config.
  assert.equal(
    (
      await callHttp({
        method: "PUT",
        url: "/api/sender",
        headers: { cookie: cookieA, ...origin },
        body: { name: "Alice Fake", email: "alice-sender@example.com", location: "Mumbai" },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await callHttp({
        method: "PUT",
        url: "/api/answers",
        headers: { cookie: cookieA, ...origin },
        body: { values: { notice: "14 days", visa: "Synthetic test visa" } },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await callHttp({
        method: "PUT",
        url: "/api/preferences",
        headers: { cookie: cookieA, ...origin },
        body: { country: "India", cities: ["Mumbai"], remote: true, relocate: true },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await callHttp({
        method: "PUT",
        url: "/api/outreach/message",
        headers: { cookie: cookieA, ...origin },
        body: { subject: "Alice private subject", body: "Alice private body", attachCv: false },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await callHttp({
        method: "POST",
        url: "/api/autopilot/config",
        headers: { cookie: cookieA, ...origin },
        body: { enabled: false, autoDraft: true, minDraftScore: 85 },
      })
    ).status,
    200,
  );

  // Files live under separate owner-keyed directories, never colliding.
  const dirA = userScope(profileA, userA);
  const dirB = userScope(profileB, userB);
  assert.ok(existsSync(join(dirA.profileDir, "sender.json")));
  assert.ok(existsSync(join(dirA.profileDir, "answers.md")));
  assert.ok(existsSync(join(dirA.profileDir, "preferences.json")));
  assert.ok(existsSync(join(dirA.dataDir, "outreach.json")));
  assert.ok(existsSync(join(dirA.dataDir, "autopilot.json")));
  assert.equal(existsSync(join(dirB.profileDir, "sender.json")), false);
  assert.equal(existsSync(join(dirB.dataDir, "outreach.json")), false);
  assert.equal(existsSync(join(dirB.dataDir, "autopilot.json")), false);

  const savedSenderRaw = await readFile(join(dirA.profileDir, "sender.json"), "utf8");
  assert.ok(savedSenderRaw.includes("Alice Fake"));

  // User B sees none of User A's data via the HTTP API.
  const bobSender = await callHttp({ method: "GET", url: "/api/sender", headers: { cookie: cookieB } });
  assert.equal(bobSender.status, 200);
  assert.equal(bobSender.json.name, "");
  assert.equal(bobSender.json.email, "");

  const bobAnswers = await callHttp({ method: "GET", url: "/api/answers", headers: { cookie: cookieB } });
  assert.equal(bobAnswers.status, 200);
  assert.equal(bobAnswers.json.answered, 0);

  const bobPrefs = await callHttp({ method: "GET", url: "/api/preferences", headers: { cookie: cookieB } });
  assert.equal(bobPrefs.status, 200);
  assert.equal(bobPrefs.json.country, undefined);

  const bobOutreach = await callHttp({ method: "GET", url: "/api/outreach", headers: { cookie: cookieB } });
  assert.equal(bobOutreach.status, 200);
  const bobMsg = bobOutreach.json.message as { subject: string; body: string };
  assert.equal(bobMsg.subject.includes("Alice private"), false);
  assert.equal(bobMsg.body.includes("Alice private"), false);

  const bobAutopilot = await callHttp({ method: "GET", url: "/api/autopilot", headers: { cookie: cookieB } });
  assert.equal(bobAutopilot.status, 200);
  assert.equal(bobAutopilot.json.enabled, true);
  assert.equal(bobAutopilot.json.autoDraft, false);
  assert.equal(bobAutopilot.json.minDraftScore, 70);

  // User B explicitly asking for User A's profile gets 404.
  assert.equal(
    (await callHttp({ method: "GET", url: `/api/sender?profile=${profileA}`, headers: { cookie: cookieB } })).status,
    404,
  );
  assert.equal(
    (await callHttp({ method: "GET", url: `/api/outreach?profile=${profileA}`, headers: { cookie: cookieB } })).status,
    404,
  );

  // LinkedIn, global template editing, and global autofetch controls are disabled in hosted mode.
  assert.equal(
    (await callHttp({ method: "GET", url: "/api/linkedin/status", headers: { cookie: cookieA } })).status,
    403,
  );
  assert.equal(
    (
      await callHttp({
        method: "PUT",
        url: "/api/templates",
        headers: { cookie: cookieA, ...origin },
        body: { key: "email", content: "tampered" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await callHttp({
        method: "POST",
        url: "/api/autofetch/config",
        headers: { cookie: cookieA, ...origin },
        body: { enabled: false },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await callHttp({
        method: "POST",
        url: "/api/autofetch/trigger",
        headers: { cookie: cookieA, ...origin },
        body: {},
      })
    ).status,
    403,
  );

  // sentlog is scoped per profile in hosted mode (does not leak A's recipients to B).
  const now = new Date().toISOString();
  database()
    .prepare(
      `INSERT INTO send_events (mailbox_id, profile_id, address, job_id, day, status, created_at, sent_at)
       VALUES ('db:mb-a', ?, 'recruiter@secret-acme.example', 'j1', ?, 'sent', ?, ?)`,
    )
    .run(profileA, now.slice(0, 10), now, now);
  assert.equal((await sentlog.all(profileA)).length, 1);
  assert.equal((await sentlog.all(profileB)).length, 0);

  // Suppression list GET is scoped per profile in hosted mode, while blocking remains global.
  suppression.add({ address: "stop@example.org", reason: "Opted out", source: "manual", profileId: profileA });
  const supA = await callHttp({ method: "GET", url: "/api/suppression", headers: { cookie: cookieA } });
  const supB = await callHttp({ method: "GET", url: "/api/suppression", headers: { cookie: cookieB } });
  assert.equal((supA.json.entries as unknown[]).length, 1);
  assert.equal((supB.json.entries as unknown[]).length, 0);
  assert.equal(suppression.isSuppressed("stop@example.org"), true);

  // /api/reply/draft cannot reach User A's private job from User B.
  await store.upsertMany(
    [
      {
        id: "alice-private-lead",
        kind: "lead",
        ownerProfileId: profileA,
        company: "Private Co",
        role: "Engineer",
        status: "NEW",
        addedAt: now,
      },
    ],
    {},
    profileA,
  );
  const bobReply = await callHttp({
    method: "POST",
    url: "/api/reply/draft",
    headers: { cookie: cookieB, ...origin },
    body: { jobId: "alice-private-lead", question: "What is your notice period?" },
  });
  assert.equal(bobReply.status, 404);
});
