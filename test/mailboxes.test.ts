import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, test } from "node:test";
import type { Transporter } from "nodemailer";
import { resetAuthRateLimits, signup } from "../src/auth.js";
import { DEFAULT_PROFILE_ID, database, migrateMailboxes } from "../src/db.js";
import * as mail from "../src/mail.js";
import * as mailboxes from "../src/mailboxes.js";
import { userScope } from "../src/paths.js";
import { createCompanyProfile } from "../src/profiles.js";
import { generateKey, open } from "../src/secrets.js";
import { handleRequest } from "../src/server.js";

const SMTP_KEYS = [
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_SECURE",
  "SMTP_USER",
  "SMTP_PASS",
  "SMTP2_HOST",
  "SMTP2_PORT",
  "SMTP2_SECURE",
  "SMTP2_USER",
  "SMTP2_PASS",
  "SMTP2_FROM",
] as const;

const BASE_KEYS = [
  "SOLO_DATA_DIR",
  "SOLO_OUT_DIR",
  "SOLO_PROFILE_DIR",
  "HOSTED",
  "SIGNUP",
  "INVITE_CODE",
  "SITE_ORIGIN",
  "PORTAL_SECRET_KEY",
  "ALLOW_SEND",
  ...SMTP_KEYS,
] as const;

const SAVED_ENV: Record<string, string | undefined> = Object.fromEntries(
  BASE_KEYS.map((key) => [key, process.env[key]]),
);

function restoreEnv(): void {
  for (const key of BASE_KEYS) {
    const val = SAVED_ENV[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
}

afterEach(() => {
  mailboxes.setSmtpVerifierForTesting(undefined);
  mailboxes.setImapVerifierForTesting(undefined);
  mail.setTransportFactory(undefined);
  mail.setAddressChecker(undefined);
  resetAuthRateLimits();
  restoreEnv();
});

async function setupTempEnv(extra: Record<string, string | undefined> = {}): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), "joblio-mb-data-"));
  const outDir = await mkdtemp(join(tmpdir(), "joblio-mb-out-"));
  const profileDir = await mkdtemp(join(tmpdir(), "joblio-mb-profile-"));
  process.env.SOLO_DATA_DIR = dataDir;
  process.env.SOLO_OUT_DIR = outDir;
  process.env.SOLO_PROFILE_DIR = profileDir;
  for (const key of ["HOSTED", "SIGNUP", "INVITE_CODE", "SITE_ORIGIN", "PORTAL_SECRET_KEY", "ALLOW_SEND", ...SMTP_KEYS]) {
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await writeFile(
    join(profileDir, "sender.json"),
    JSON.stringify({ name: "Test Sender", email: "sender@example.org" }),
    "utf8",
  );
  await writeFile(join(profileDir, "cv.md"), "# Test Sender\nTypeScript and React engineer.\n", "utf8");
  resetAuthRateLimits();
  return dataDir;
}

async function callHttp(opts: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  ip?: string;
}): Promise<{ status: number; headers: Record<string, string>; text: string; json: Record<string, unknown> }> {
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
    text,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

test("migrateMailboxes is idempotent and seal/open round-trips through DB", async () => {
  const secretKey = generateKey();
  await setupTempEnv({ PORTAL_SECRET_KEY: secretKey });

  const db = database();
  migrateMailboxes(db);
  migrateMailboxes(db);

  const smtpPass = "super-secret-smtp-value-99";
  const imapPass = "super-secret-imap-value-77";
  let smtpVerified = 0;
  let imapVerified = 0;

  mailboxes.setSmtpVerifierForTesting(async (cfg) => {
    smtpVerified++;
    assert.equal(cfg.host, "smtp.acme-mail.test");
    assert.equal(cfg.port, 465);
    assert.equal(cfg.secure, true);
    assert.equal(cfg.user, "alice@acme-mail.test");
    assert.equal(cfg.pass, smtpPass);
  });
  mailboxes.setImapVerifierForTesting(async (cfg) => {
    imapVerified++;
    assert.equal(cfg.host, "imap.acme-mail.test");
    assert.equal(cfg.port, 993);
    assert.equal(cfg.user, "alice-imap@acme-mail.test");
    assert.equal(cfg.pass, imapPass);
  });

  const created = await mailboxes.create(DEFAULT_PROFILE_ID, {
    label: "Work Mail",
    from: "Alice@Acme-Mail.Test",
    smtp: {
      host: "smtp.acme-mail.test",
      port: 465,
      secure: true,
      user: "alice@acme-mail.test",
      pass: smtpPass,
    },
    imap: {
      host: "imap.acme-mail.test",
      port: 993,
      user: "alice-imap@acme-mail.test",
      pass: imapPass,
    },
  });

  assert.equal(smtpVerified, 1);
  assert.equal(imapVerified, 1);
  assert.equal(created.from, "alice@acme-mail.test");
  assert.equal(created.accountId, `db:${created.id}`);
  assert.ok(created.verifiedAt);

  // Never expose passwords in create() or list() output.
  assert.equal(JSON.stringify(created).includes(smtpPass), false);
  assert.equal(JSON.stringify(created).includes(imapPass), false);

  const listed = mailboxes.list(DEFAULT_PROFILE_ID);
  assert.equal(listed.length, 1);
  assert.equal(JSON.stringify(listed).includes(smtpPass), false);
  assert.equal(JSON.stringify(listed).includes(imapPass), false);

  // Stored SQLite row holds encrypted AES-GCM values only.
  const rawRow = db
    .prepare("SELECT smtp_pass_enc, imap_pass_enc FROM mailboxes WHERE id = ?")
    .get(created.id) as { smtp_pass_enc: string; imap_pass_enc: string };
  assert.ok(rawRow.smtp_pass_enc.startsWith("v1:"));
  assert.ok(rawRow.imap_pass_enc.startsWith("v1:"));
  assert.equal(rawRow.smtp_pass_enc.includes(smtpPass), false);
  assert.equal(rawRow.imap_pass_enc.includes(imapPass), false);
  assert.equal(open(rawRow.smtp_pass_enc), smtpPass);
  assert.equal(open(rawRow.imap_pass_enc), imapPass);

  // smtpConfigFor / imapConfigFor return decrypted configs server-side.
  const smtpCfg = mailboxes.smtpConfigFor(DEFAULT_PROFILE_ID, created.accountId);
  assert.equal(smtpCfg.host, "smtp.acme-mail.test");
  assert.equal(smtpCfg.user, "alice@acme-mail.test");
  assert.equal(smtpCfg.pass, smtpPass);

  const imapCfg = mailboxes.imapConfigFor(DEFAULT_PROFILE_ID, created.accountId);
  assert.ok(imapCfg);
  assert.equal(imapCfg.host, "imap.acme-mail.test");
  assert.equal(imapCfg.user, "alice-imap@acme-mail.test");
  assert.equal(imapCfg.pass, imapPass);
});

test("refuses to store without PORTAL_SECRET_KEY and does not save or echo password on failed verify", async () => {
  await setupTempEnv({ HOSTED: "1" }); // PORTAL_SECRET_KEY intentionally missing
  let verifyCalled = false;
  mailboxes.setSmtpVerifierForTesting(async () => {
    verifyCalled = true;
  });

  await assert.rejects(
    () =>
      mailboxes.create(DEFAULT_PROFILE_ID, {
        label: "No Key",
        from: "a@acme-mail.test",
        smtp: {
          host: "smtp.acme-mail.test",
          port: 465,
          secure: true,
          user: "a@acme-mail.test",
          pass: "secret-no-key-123",
        },
      }),
    (err: unknown) =>
      err instanceof mailboxes.MailboxError &&
      err.status === 503 &&
      /PORTAL_SECRET_KEY/.test(err.message) &&
      !err.message.includes("secret-no-key-123"),
  );
  assert.equal(verifyCalled, false);
  assert.equal(mailboxes.list(DEFAULT_PROFILE_ID).length, 0);

  // Now set key, but fail SMTP verify with an error that echoes the secret.
  process.env.PORTAL_SECRET_KEY = generateKey();
  const leakedPass = "my-ultra-private-pass-42";
  mailboxes.setSmtpVerifierForTesting(async () => {
    throw new Error(`server rejected password ${leakedPass}`);
  });

  await assert.rejects(
    () =>
      mailboxes.create(DEFAULT_PROFILE_ID, {
        label: "Bad SMTP",
        from: "a@acme-mail.test",
        smtp: {
          host: "smtp.acme-mail.test",
          port: 465,
          secure: true,
          user: "a@acme-mail.test",
          pass: leakedPass,
        },
      }),
    (err: unknown) =>
      err instanceof mailboxes.MailboxError &&
      err.status === 400 &&
      !err.message.includes(leakedPass),
  );
  assert.equal(mailboxes.list(DEFAULT_PROFILE_ID).length, 0);

  // SMTP succeeds, IMAP fails -> still nothing saved and IMAP password not echoed.
  const leakedImapPass = "imap-ultra-private-pass-84";
  mailboxes.setSmtpVerifierForTesting(async () => {});
  mailboxes.setImapVerifierForTesting(async () => {
    throw new Error(`imap failed with ${leakedImapPass}`);
  });

  await assert.rejects(
    () =>
      mailboxes.create(DEFAULT_PROFILE_ID, {
        label: "Bad IMAP",
        from: "a@acme-mail.test",
        smtp: {
          host: "smtp.acme-mail.test",
          port: 465,
          secure: true,
          user: "a@acme-mail.test",
          pass: "good-smtp-pass",
        },
        imap: {
          host: "imap.acme-mail.test",
          port: 993,
          user: "a@acme-mail.test",
          pass: leakedImapPass,
        },
      }),
    (err: unknown) =>
      err instanceof mailboxes.MailboxError &&
      err.status === 400 &&
      !err.message.includes(leakedImapPass),
  );
  assert.equal(mailboxes.list(DEFAULT_PROFILE_ID).length, 0);
});

test("hosted HTTP mode isolates mailboxes per user and never exposes passwords or .env accounts", async () => {
  await setupTempEnv({
    HOSTED: "1",
    SIGNUP: "open",
    SITE_ORIGIN: "https://app.example.com",
    PORTAL_SECRET_KEY: generateKey(),
    SMTP_HOST: "smtp.global-env.test",
    SMTP_PORT: "465",
    SMTP_SECURE: "true",
    SMTP_USER: "global@env.test",
    SMTP_PASS: "global-env-secret",
  });

  mailboxes.setSmtpVerifierForTesting(async () => {});
  mailboxes.setImapVerifierForTesting(async () => {});

  // Unauthenticated access refused.
  assert.equal((await callHttp({ method: "GET", url: "/api/mailboxes" })).status, 401);

  const signupA = await callHttp({
    method: "POST",
    url: "/api/auth/signup",
    headers: { origin: "https://app.example.com" },
    body: { email: "alice@example.com", password: "strong-password-123" },
    ip: "10.1.0.1",
  });
  assert.equal(signupA.status, 201);
  const cookieA = signupA.headers["set-cookie"]!.split(";")[0]!;
  const profileA = (signupA.json.profiles as Array<{ id: string }>)[0]!.id;

  const signupB = await callHttp({
    method: "POST",
    url: "/api/auth/signup",
    headers: { origin: "https://app.example.com" },
    body: { email: "bob@example.com", password: "strong-password-123" },
    ip: "10.1.0.2",
  });
  assert.equal(signupB.status, 201);
  const cookieB = signupB.headers["set-cookie"]!.split(";")[0]!;

  // Cross-site Origin refused on mutating mailbox route.
  const badOrigin = await callHttp({
    method: "POST",
    url: "/api/mailboxes",
    headers: { cookie: cookieA, origin: "https://evil.example" },
    body: { label: "Evil" },
  });
  assert.equal(badOrigin.status, 403);

  const secretA = "alice-private-smtp-secret-999";
  const createA = await callHttp({
    method: "POST",
    url: "/api/mailboxes",
    headers: { cookie: cookieA, origin: "https://app.example.com" },
    body: {
      label: "Alice Work",
      from: "alice@work.test",
      smtp: {
        host: "smtp.work.test",
        port: 465,
        secure: true,
        user: "alice@work.test",
        pass: secretA,
      },
    },
  });
  assert.equal(createA.status, 201);
  assert.equal(createA.text.includes(secretA), false);
  assert.equal(createA.text.includes("smtp_pass_enc"), false);
  const idA = (createA.json.mailbox as { id: string }).id;

  // User A list includes only A's mailbox, no password, no .env account.
  const listA = await callHttp({
    method: "GET",
    url: "/api/mailboxes",
    headers: { cookie: cookieA },
  });
  assert.equal(listA.status, 200);
  assert.equal(listA.text.includes(secretA), false);
  assert.equal((listA.json.mailboxes as Array<{ id: string }>).length, 1);

  // /api/health in hosted mode lists only A's DB mailbox, never global .env SMTP.
  const healthA = await callHttp({
    method: "GET",
    url: "/api/health",
    headers: { cookie: cookieA },
  });
  assert.equal(healthA.status, 200);
  const accountsA = healthA.json.smtpAccounts as Array<{ id: string; from: string }>;
  assert.deepEqual(
    accountsA.map((a) => ({ id: a.id, from: a.from })),
    [{ id: `db:${idA}`, from: "alice@work.test" }],
  );
  assert.equal(healthA.text.includes("global@env.test"), false);

  // User B cannot list, test, or delete user A's mailbox.
  const listB = await callHttp({
    method: "GET",
    url: "/api/mailboxes",
    headers: { cookie: cookieB },
  });
  assert.equal(listB.status, 200);
  assert.equal((listB.json.mailboxes as Array<{ id: string }>).length, 0);

  const crossProfileList = await callHttp({
    method: "GET",
    url: `/api/mailboxes?profile=${encodeURIComponent(profileA)}`,
    headers: { cookie: cookieB },
  });
  assert.equal(crossProfileList.status, 404);

  const testB = await callHttp({
    method: "POST",
    url: `/api/mailboxes/${encodeURIComponent(idA)}/test`,
    headers: { cookie: cookieB, origin: "https://app.example.com" },
  });
  assert.equal(testB.status, 404);

  const deleteB = await callHttp({
    method: "DELETE",
    url: `/api/mailboxes/${encodeURIComponent(idA)}`,
    headers: { cookie: cookieB, origin: "https://app.example.com" },
  });
  assert.equal(deleteB.status, 404);

  // User A can still test and delete their own mailbox.
  const testA = await callHttp({
    method: "POST",
    url: `/api/mailboxes/${encodeURIComponent(idA)}/test`,
    headers: { cookie: cookieA, origin: "https://app.example.com" },
  });
  assert.equal(testA.status, 200);
  assert.equal(testA.text.includes(secretA), false);

  const deleteA = await callHttp({
    method: "DELETE",
    url: `/api/mailboxes/${encodeURIComponent(idA)}`,
    headers: { cookie: cookieA, origin: "https://app.example.com" },
  });
  assert.equal(deleteA.status, 200);
  assert.equal(mailboxes.list(profileA).length, 0);
});

test("send path picks decrypted DB mailbox credentials and never falls back to .env in hosted mode", async () => {
  await setupTempEnv({
    HOSTED: "1",
    SIGNUP: "open",
    ALLOW_SEND: "1",
    PORTAL_SECRET_KEY: generateKey(),
    SMTP_HOST: "smtp.global-env.test",
    SMTP_PORT: "465",
    SMTP_SECURE: "true",
    SMTP_USER: "global@env.test",
    SMTP_PASS: "global-env-secret",
  });

  // Hosted mode fails closed when a profile has no owner user (paths.ts userScope).
  const owner = await signup("owner@example.test", "strong-password-123");
  database()
    .prepare("UPDATE profiles SET owner_user_id = ? WHERE id = ?")
    .run(owner.id, DEFAULT_PROFILE_ID);
  const ownerProfileDir = userScope(DEFAULT_PROFILE_ID, owner.id).profileDir;
  await mkdir(ownerProfileDir, { recursive: true });
  await writeFile(
    join(ownerProfileDir, "sender.json"),
    JSON.stringify({ name: "Test Sender", email: "sender@example.org" }),
    "utf8",
  );
  await writeFile(
    join(ownerProfileDir, "cv.md"),
    "# Test Sender\nTypeScript and React engineer.\n",
    "utf8",
  );

  mailboxes.setSmtpVerifierForTesting(async () => {});
  mail.setAddressChecker(async () => "ok");

  const dbSecret = "db-mailbox-send-secret-321";
  const created = await mailboxes.create(DEFAULT_PROFILE_ID, {
    label: "Personal DB",
    from: "me@mydb.test",
    smtp: {
      host: "smtp.mydb.test",
      port: 587,
      secure: false,
      user: "user@mydb.test",
      pass: dbSecret,
    },
  });

  const seenConfigs: Array<mail.SmtpConfig & { account: string }> = [];
  const sentMessages: Array<Record<string, unknown>> = [];
  mail.setTransportFactory((config, account) => {
    seenConfigs.push({ ...config, account });
    return {
      verify: async () => true,
      sendMail: async (msg: Record<string, unknown>) => {
        sentMessages.push(msg);
        return { messageId: "<fake-db-send@mydb.test>" };
      },
      close: () => {},
    } as unknown as Transporter;
  });

  const job = {
    id: "job-1",
    company: "Acme",
    role: "Engineer",
    contactEmail: "me@mydb.test",
    status: "DRAFTED" as const,
    addedAt: new Date().toISOString(),
  };
  const draft = {
    subject: "Hello Acme",
    emailBody: "I would like to apply for the Engineer role at Acme.",
    coverLetter: "",
    generatedBy: "template" as const,
    generatedAt: new Date().toISOString(),
  };

  // In hosted mode, env account "1" is refused outright.
  await assert.rejects(() => mail.prepare(job, draft, "1", DEFAULT_PROFILE_ID));
  assert.equal(mail.sendingAllowed(process.env, "1", DEFAULT_PROFILE_ID), false);
  assert.equal(mail.sendingAllowed(process.env, created.accountId, DEFAULT_PROFILE_ID), true);

  const prepared = await mail.prepare(job, draft, created.accountId, DEFAULT_PROFILE_ID);
  assert.equal(prepared.account, created.accountId);
  assert.ok(prepared.from.includes("me@mydb.test"));

  const messageId = await mail.send(prepared, process.env, DEFAULT_PROFILE_ID);
  assert.equal(messageId, "<fake-db-send@mydb.test>");
  assert.equal(seenConfigs.length, 1);
  assert.equal(seenConfigs[0]!.account, created.accountId);
  assert.equal(seenConfigs[0]!.host, "smtp.mydb.test");
  assert.equal(seenConfigs[0]!.port, 587);
  assert.equal(seenConfigs[0]!.secure, false);
  assert.equal(seenConfigs[0]!.user, "user@mydb.test");
  assert.equal(seenConfigs[0]!.pass, dbSecret);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0]!.to, "me@mydb.test");

  // Company profile using a DB mailbox also works with zero fallback to .env.
  const co = await createCompanyProfile({
    id: "acme-co",
    name: "Acme Studio",
    ownerUserId: owner.id,
    company: {
      name: "Acme Studio",
      website: "https://acmestudio.test",
      senderEmail: "sales@acmestudio.test",
      address: "Remote",
      services: ["Web apps"],
      tech: ["TypeScript"],
      teamSize: "5",
    },
    facts: "We build TypeScript web apps.",
  });
  const coMailbox = await mailboxes.create(co.profile.id, {
    label: "Acme Sales",
    from: "sales@acmestudio.test",
    smtp: {
      host: "smtp.acmestudio.test",
      port: 465,
      secure: true,
      user: "sales@acmestudio.test",
      pass: "co-secret-pass-987",
    },
  });
  const coConfig = { ...co.company, mailboxId: coMailbox.accountId };
  const coDraft = {
    subject: "Web app help for Acme",
    emailBody: "We build TypeScript web apps.\n\nReply 'unsubscribe' to opt out.",
    coverLetter: "",
    generatedBy: "pitch" as const,
    generatedAt: new Date().toISOString(),
  };
  const coJob = {
    id: "co-job-1",
    company: "Target Co",
    role: "TypeScript project",
    contactEmail: "lead@targetco.test",
    status: "DRAFTED" as const,
    addedAt: new Date().toISOString(),
  };
  const coPrepared = await mail.prepareCompany(coJob, coDraft, coConfig, co.facts, process.env, co.profile.id);
  const coMsgId = await mail.sendCompany(coPrepared, coConfig, co.facts, coJob, process.env, co.profile.id);
  assert.equal(coMsgId, "<fake-db-send@mydb.test>");
  assert.equal(seenConfigs[1]!.host, "smtp.acmestudio.test");
  assert.equal(seenConfigs[1]!.pass, "co-secret-pass-987");
});

test("local mode lists .env accounts first followed by DB mailboxes", async () => {
  await setupTempEnv({
    PORTAL_SECRET_KEY: generateKey(),
    SMTP_HOST: "smtp.env-one.test",
    SMTP_PORT: "465",
    SMTP_SECURE: "true",
    SMTP_USER: "one@env.test",
    SMTP_PASS: "env-pass-one",
    SMTP2_HOST: "smtp.env-two.test",
    SMTP2_PORT: "465",
    SMTP2_SECURE: "true",
    SMTP2_USER: "two@env.test",
    SMTP2_PASS: "env-pass-two",
  });
  mailboxes.setSmtpVerifierForTesting(async () => {});

  const created = await mailboxes.create(DEFAULT_PROFILE_ID, {
    label: "Extra DB",
    from: "extra@db.test",
    smtp: {
      host: "smtp.db.test",
      port: 465,
      secure: true,
      user: "extra@db.test",
      pass: "db-extra-secret",
    },
  });

  const resolved = mailboxes.resolveMailboxes(DEFAULT_PROFILE_ID, process.env);
  assert.deepEqual(
    resolved.map((m) => ({ id: m.id, source: m.source, from: m.from })),
    [
      { id: "1", source: "env", from: "one@env.test" },
      { id: "2", source: "env", from: "two@env.test" },
      { id: created.accountId, source: "db", from: "extra@db.test" },
    ],
  );
  assert.equal(JSON.stringify(resolved).includes("env-pass-one"), false);
  assert.equal(JSON.stringify(resolved).includes("db-extra-secret"), false);
});
