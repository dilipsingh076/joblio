import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { afterEach, test } from "node:test";
import type { Transporter } from "nodemailer";
import { resetAuthRateLimits } from "../src/auth.js";
import { DEFAULT_PROFILE_ID, database, migrateMailboxes } from "../src/db.js";
import * as mail from "../src/mail.js";
import * as mailboxes from "../src/mailboxes.js";
import { createCompanyProfile } from "../src/profiles.js";
import { generateKey, open } from "../src/secrets.js";
import { handleRequest } from "../src/server.js";

const SMTP_IMAP_KEYS = [
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_SECURE",
  "SMTP_USER",
  "SMTP_PASS",
  "IMAP_HOST",
  "IMAP_PORT",
  "IMAP_USER",
  "IMAP_PASS",
  "SMTP2_HOST",
  "SMTP2_PORT",
  "SMTP2_SECURE",
  "SMTP2_USER",
  "SMTP2_PASS",
  "SMTP2_FROM",
  "SMTP2_REPLY_TO",
  "IMAP2_HOST",
  "IMAP2_PORT",
  "IMAP2_USER",
  "IMAP2_PASS",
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
  ...SMTP_IMAP_KEYS,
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

function clearSmtpImapEnv(): void {
  for (const key of SMTP_IMAP_KEYS) delete process.env[key];
}

afterEach(() => {
  mailboxes.setSmtpVerifierForTesting(undefined);
  mailboxes.setImapVerifierForTesting(undefined);
  mail.setTransportFactory(undefined);
  mail.setAddressChecker(undefined);
  resetAuthRateLimits();
  restoreEnv();
});

async function setupTempEnv(extra: Record<string, string | undefined> = {}): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "joblio-mbmig-data-"));
  const outDir = await mkdtemp(join(tmpdir(), "joblio-mbmig-out-"));
  const profileDir = await mkdtemp(join(tmpdir(), "joblio-mbmig-profile-"));
  process.env.SOLO_DATA_DIR = dataDir;
  process.env.SOLO_OUT_DIR = outDir;
  process.env.SOLO_PROFILE_DIR = profileDir;
  for (const key of ["HOSTED", "SIGNUP", "INVITE_CODE", "SITE_ORIGIN", "PORTAL_SECRET_KEY", "ALLOW_SEND", ...SMTP_IMAP_KEYS]) {
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await writeFile(
    join(profileDir, "sender.json"),
    JSON.stringify({ name: "Fake Candidate", email: "fake@env-one.test" }),
    "utf8",
  );
  await writeFile(join(profileDir, "cv.md"), "# Fake Candidate\nTypeScript and Node.js engineer.\n", "utf8");
  resetAuthRateLimits();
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
    text,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

async function listTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listTsFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

test("audit guard: only src/mailboxes.ts reads SMTP_* / SMTPn_* / IMAP_* env vars", async () => {
  const srcRoot = resolve("src");
  const allowed = resolve(srcRoot, "mailboxes.ts");
  const files = await listTsFiles(srcRoot);
  const forbidden = [
    /\b(?:process\.env|env)\.(?:SMTP[2-5]?|IMAP[2-5]?)_[A-Z0-9_]+/,
    /\b(?:process\.env|env)\[\s*`(?:SMTP|IMAP)\$\{/,
    /\b(?:process\.env|env)\[\s*["'](?:SMTP[2-5]?|IMAP[2-5]?)_/,
  ];

  const violations: string[] = [];
  for (const file of files) {
    if (resolve(file) === allowed) continue;
    const content = stripComments(await readFile(file, "utf8"));
    for (const pattern of forbidden) {
      const match = pattern.exec(content);
      if (match) {
        violations.push(`${file}: matched ${match[0]}`);
      }
    }
  }

  assert.deepEqual(violations, [], `Unexpected direct SMTP/IMAP env reads:\n${violations.join("\n")}`);
});

test("import-env requires PORTAL_SECRET_KEY, is idempotent, encrypts passwords, and never leaks secrets", async () => {
  const secretOne = "fake-smtp-secret-one-xyz";
  const secretTwo = "fake-smtp-secret-two-abc";
  const imapSecretTwo = "fake-imap-secret-two-def";

  await setupTempEnv({
    SMTP_HOST: "smtp.env-one.test",
    SMTP_PORT: "465",
    SMTP_SECURE: "true",
    SMTP_USER: "one@env-one.test",
    SMTP_PASS: secretOne,
    IMAP_HOST: "imap.env-one.test",
    IMAP_PORT: "993",
    SMTP2_HOST: "smtp.env-two.test",
    SMTP2_PORT: "587",
    SMTP2_SECURE: "false",
    SMTP2_USER: "two@env-two.test",
    SMTP2_PASS: secretTwo,
    SMTP2_FROM: "sales@env-two.test",
    SMTP2_REPLY_TO: "replies@env-two.test",
    IMAP2_HOST: "imap.env-two.test",
    IMAP2_PORT: "993",
    IMAP2_USER: "two-imap@env-two.test",
    IMAP2_PASS: imapSecretTwo,
  });

  // Create a company profile claiming legacy mailboxId "2".
  await createCompanyProfile({
    id: "beta-co",
    name: "Beta Studio",
    company: {
      name: "Beta Studio",
      website: "https://betastudio.test",
      senderEmail: "sales@env-two.test",
      mailboxId: "2",
      address: "Remote",
      services: ["Web apps"],
      tech: ["TypeScript"],
      teamSize: "4",
    },
    facts: "We build TypeScript web apps.",
  });

  // Without PORTAL_SECRET_KEY, import refuses cleanly and leaks no password.
  const noKey = await callHttp({ method: "POST", url: "/api/mailboxes/import-env", body: {} });
  assert.equal(noKey.status, 400);
  assert.match(String(noKey.json.error), /PORTAL_SECRET_KEY/);
  assert.equal(noKey.text.includes(secretOne), false);
  assert.equal(noKey.text.includes(secretTwo), false);
  assert.equal(noKey.text.includes(imapSecretTwo), false);
  assert.equal(mailboxes.list(DEFAULT_PROFILE_ID).length, 0);

  // Add key and inject fake SMTP/IMAP verifiers.
  process.env.PORTAL_SECRET_KEY = generateKey();
  const smtpVerifiedHosts: string[] = [];
  const imapVerifiedHosts: string[] = [];
  mailboxes.setSmtpVerifierForTesting(async (cfg) => {
    smtpVerifiedHosts.push(cfg.host);
  });
  mailboxes.setImapVerifierForTesting(async (cfg) => {
    imapVerifiedHosts.push(cfg.host);
  });

  // Seed legacy references so env-status can verify removal safety before/after import.
  const db = database();
  migrateMailboxes(db);
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO applications (profile_id, job_id, status, sent_at, data) VALUES (?, ?, ?, ?, ?)",
  ).run(DEFAULT_PROFILE_ID, "legacy-job-1", "SENT", now, JSON.stringify({ status: "SENT", sentAt: now, sentFrom: "1" }));
  db.prepare(
    `INSERT INTO send_events (mailbox_id, profile_id, address, job_id, day, status, created_at, sent_at)
     VALUES ('1', ?, 'hr@legacy.test', 'legacy-job-1', ?, 'sent', ?, ?)`,
  ).run(DEFAULT_PROFILE_ID, now.slice(0, 10), now, now);

  // Before import: safeToRemove is false and unaliased references are reported.
  const beforeStatus = await callHttp({ method: "GET", url: "/api/mailboxes/env-status" });
  assert.equal(beforeStatus.status, 200);
  assert.equal(beforeStatus.json.safeToRemove, false);
  assert.equal(beforeStatus.text.includes(secretOne), false);
  assert.equal(beforeStatus.text.includes(secretTwo), false);
  assert.equal(beforeStatus.text.includes(imapSecretTwo), false);
  const beforeOne = (beforeStatus.json.envAccounts as Array<Record<string, unknown>>).find((a) => a.id === "1")!;
  assert.equal(beforeOne.existsInDb, false);
  assert.equal(beforeOne.safeToRemove, false);
  assert.ok((beforeOne.unaliasedReferences as Array<unknown>).length >= 2);

  // First import saves both accounts with encrypted passwords and aliases.
  const firstImport = await callHttp({ method: "POST", url: "/api/mailboxes/import-env", body: {} });
  assert.equal(firstImport.status, 200);
  assert.equal(firstImport.json.imported, 2);
  assert.equal(firstImport.json.alreadyExists, 0);
  assert.equal(firstImport.json.failed, 0);
  assert.equal(firstImport.text.includes(secretOne), false);
  assert.equal(firstImport.text.includes(secretTwo), false);
  assert.equal(firstImport.text.includes(imapSecretTwo), false);
  assert.deepEqual(smtpVerifiedHosts.sort(), ["smtp.env-one.test", "smtp.env-two.test"]);
  assert.deepEqual(imapVerifiedHosts.sort(), ["imap.env-one.test", "imap.env-two.test"]);

  // Passwords are encrypted in SQLite.
  const rowOne = db
    .prepare("SELECT id, smtp_pass_enc FROM mailboxes WHERE profile_id = ?")
    .get(DEFAULT_PROFILE_ID) as { id: string; smtp_pass_enc: string };
  assert.ok(rowOne.smtp_pass_enc.startsWith("v1:"));
  assert.equal(open(rowOne.smtp_pass_enc), secretOne);

  const rowTwo = db
    .prepare("SELECT id, smtp_pass_enc, imap_pass_enc, reply_to FROM mailboxes WHERE profile_id = ?")
    .get("beta-co") as { id: string; smtp_pass_enc: string; imap_pass_enc: string; reply_to: string };
  assert.ok(rowTwo.smtp_pass_enc.startsWith("v1:"));
  assert.equal(open(rowTwo.smtp_pass_enc), secretTwo);
  assert.equal(open(rowTwo.imap_pass_enc), imapSecretTwo);
  assert.equal(rowTwo.reply_to, "replies@env-two.test");

  // Second import is idempotent: no duplicates created.
  const secondImport = await callHttp({ method: "POST", url: "/api/mailboxes/import-env", body: {} });
  assert.equal(secondImport.status, 200);
  assert.equal(secondImport.json.imported, 0);
  assert.equal(secondImport.json.alreadyExists, 2);
  assert.equal(secondImport.json.failed, 0);
  assert.equal(mailboxes.list(DEFAULT_PROFILE_ID).length, 1);
  assert.equal(mailboxes.list("beta-co").length, 1);

  // After import: env-status says safeToRemove: true and /api/health lists DB mailbox with source: "db" (no duplicate).
  const afterStatus = await callHttp({ method: "GET", url: "/api/mailboxes/env-status" });
  assert.equal(afterStatus.status, 200);
  assert.equal(afterStatus.json.safeToRemove, true);
  assert.equal(afterStatus.text.includes(secretOne), false);
  assert.equal(afterStatus.text.includes(secretTwo), false);
  assert.equal(afterStatus.text.includes(imapSecretTwo), false);

  const health = await callHttp({ method: "GET", url: "/api/health" });
  assert.equal(health.status, 200);
  assert.equal(health.text.includes(secretOne), false);
  const accounts = health.json.smtpAccounts as Array<{ id: string; source: string; from: string }>;
  assert.deepEqual(
    accounts.map((a) => ({ id: a.id, source: a.source, from: a.from })),
    [
      // Env account 2 was imported for "beta-co" only, so it is still an env account for this profile.
      { id: "2", source: "env", from: "sales@env-two.test" },
      // Env account 1 is replaced by its DB mailbox: listed once, not twice.
      { id: `db:${rowOne.id}`, source: "db", from: "one@env-one.test" },
    ],
  );
});

test("alias resolution keeps old ids working after all SMTP/IMAP vars are removed from env", async () => {
  const secretOne = "fake-send-after-removal-111";
  const secretTwo = "fake-send-after-removal-222";

  await setupTempEnv({
    ALLOW_SEND: "1",
    PORTAL_SECRET_KEY: generateKey(),
    SMTP_HOST: "smtp.legacy-one.test",
    SMTP_PORT: "465",
    SMTP_SECURE: "true",
    SMTP_USER: "legacy1@legacy-one.test",
    SMTP_PASS: secretOne,
    IMAP_HOST: "imap.legacy-one.test",
    IMAP_PORT: "993",
    SMTP2_HOST: "smtp.legacy-two.test",
    SMTP2_PORT: "587",
    SMTP2_SECURE: "false",
    SMTP2_USER: "legacy2@legacy-two.test",
    SMTP2_PASS: secretTwo,
    SMTP2_FROM: "hello@co-two.test",
    SMTP2_REPLY_TO: "inbox@co-two.test",
  });

  const co = await createCompanyProfile({
    id: "co-two",
    name: "Co Two",
    company: {
      name: "Co Two",
      website: "https://cotwo.test",
      senderEmail: "hello@co-two.test",
      mailboxId: "2",
      address: "Remote",
      services: ["Web apps"],
      tech: ["TypeScript"],
      teamSize: "3",
    },
    facts: "We build TypeScript web apps.",
  });

  mailboxes.setSmtpVerifierForTesting(async () => {});
  mailboxes.setImapVerifierForTesting(async () => {});
  mail.setAddressChecker(async () => "ok");

  const imported = await mailboxes.importFromEnv(DEFAULT_PROFILE_ID);
  assert.equal(imported.imported, 2);
  const dbIdOne = imported.results.find((r) => r.envId === "1")!.mailbox!.accountId;
  const dbIdTwo = imported.results.find((r) => r.envId === "2")!.mailbox!.accountId;

  // Simulate complete removal of all SMTP*/IMAP* variables from .env.
  clearSmtpImapEnv();

  // Old id "1" resolves to the imported DB mailbox for both SMTP and IMAP.
  const resolvedOne = mailboxes.findMailbox(DEFAULT_PROFILE_ID, "1");
  assert.ok(resolvedOne);
  assert.equal(resolvedOne.id, dbIdOne);
  assert.equal(resolvedOne.source, "db");
  assert.equal(resolvedOne.legacyId, "1");

  const imapOne = mailboxes.imapConfigFor(DEFAULT_PROFILE_ID, "1");
  assert.ok(imapOne);
  assert.equal(imapOne.host, "imap.legacy-one.test");
  assert.equal(imapOne.pass, secretOne);

  // Sending with legacy id "1" uses the decrypted DB mailbox via mocked transport.
  const seenConfigs: Array<mail.SmtpConfig & { account: string }> = [];
  mail.setTransportFactory((cfg, account) => {
    seenConfigs.push({ ...cfg, account });
    return {
      verify: async () => true,
      sendMail: async () => ({ messageId: "<alias-sent@test>" }),
      close: () => {},
    } as unknown as Transporter;
  });

  const job = {
    id: "alias-job-1",
    company: "Acme",
    role: "Engineer",
    contactEmail: "legacy1@legacy-one.test",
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

  const prepared = await mail.prepare(job, draft, "1", DEFAULT_PROFILE_ID);
  assert.equal(prepared.account, dbIdOne);
  const msgId = await mail.send(prepared, process.env, DEFAULT_PROFILE_ID);
  assert.equal(msgId, "<alias-sent@test>");
  assert.equal(seenConfigs[0]!.account, dbIdOne);
  assert.equal(seenConfigs[0]!.host, "smtp.legacy-one.test");
  assert.equal(seenConfigs[0]!.pass, secretOne);

  // Company profile whose company.json still has mailboxId: "2" also resolves and sends.
  const coStatus = mail.companyMailboxStatus("2", process.env, co.profile.id);
  assert.equal(coStatus.ok, true);
  assert.equal(coStatus.id, dbIdTwo);
  assert.equal(coStatus.from, "hello@co-two.test");
  assert.equal(coStatus.replyTo, "inbox@co-two.test");

  const coJob = {
    id: "co-alias-1",
    company: "Target",
    role: "TypeScript app",
    contactEmail: "lead@target.test",
    status: "DRAFTED" as const,
    addedAt: new Date().toISOString(),
  };
  const coDraft = {
    subject: "TypeScript help for Target",
    emailBody: "We build TypeScript web apps.\n\nReply 'unsubscribe' to opt out.",
    coverLetter: "",
    generatedBy: "pitch" as const,
    generatedAt: new Date().toISOString(),
  };
  const coPrepared = await mail.prepareCompany(coJob, coDraft, co.company, co.facts, process.env, co.profile.id);
  assert.equal(coPrepared.account, dbIdTwo);
  assert.equal(coPrepared.replyTo, "inbox@co-two.test");
  const coMsgId = await mail.sendCompany(coPrepared, co.company, co.facts, coJob, process.env, co.profile.id);
  assert.equal(coMsgId, "<alias-sent@test>");
  assert.equal(seenConfigs[1]!.account, dbIdTwo);
  assert.equal(seenConfigs[1]!.host, "smtp.legacy-two.test");
  assert.equal(seenConfigs[1]!.pass, secretTwo);

  // Unresolved legacy id "5" MUST fail clearly, never silently falling back to DB mailbox "1".
  assert.equal(mailboxes.findMailbox(DEFAULT_PROFILE_ID, "5"), undefined);
  assert.throws(
    () => mailboxes.smtpConfigFor(DEFAULT_PROFILE_ID, "5"),
    (err: unknown) => err instanceof mailboxes.MailboxError && /5/.test(err.message),
  );
  await assert.rejects(() => mail.prepare(job, draft, "5", DEFAULT_PROFILE_ID));
});

test("import-env reports failed verify with redacted password and hosted mode refuses import and env-status", async () => {
  const badPass = "secret-bad-password-9999";
  await setupTempEnv({
    PORTAL_SECRET_KEY: generateKey(),
    SMTP_HOST: "smtp.fail.test",
    SMTP_PORT: "465",
    SMTP_SECURE: "true",
    SMTP_USER: "fail@fail.test",
    SMTP_PASS: badPass,
  });

  mailboxes.setSmtpVerifierForTesting(async () => {
    throw new Error(`535 auth rejected for password ${badPass}`);
  });

  const failedImport = await callHttp({ method: "POST", url: "/api/mailboxes/import-env", body: {} });
  assert.equal(failedImport.status, 200);
  assert.equal(failedImport.json.imported, 0);
  assert.equal(failedImport.json.failed, 1);
  assert.equal(failedImport.text.includes(badPass), false);
  assert.equal(mailboxes.list(DEFAULT_PROFILE_ID).length, 0);

  // Hosted mode refuses both import-env and env-status (403).
  process.env.HOSTED = "1";
  process.env.SIGNUP = "open";
  process.env.SITE_ORIGIN = "https://app.example.com";
  const signupRes = await callHttp({
    method: "POST",
    url: "/api/auth/signup",
    headers: { origin: "https://app.example.com" },
    body: { email: "hosted-user@example.com", password: "strong-password-123" },
    ip: "10.2.0.1",
  });
  assert.equal(signupRes.status, 201);
  const cookie = signupRes.headers["set-cookie"]!.split(";")[0]!;

  const hostedStatus = await callHttp({
    method: "GET",
    url: "/api/mailboxes/env-status",
    headers: { cookie },
  });
  assert.equal(hostedStatus.status, 403);
  assert.equal(hostedStatus.text.includes(badPass), false);

  const hostedImport = await callHttp({
    method: "POST",
    url: "/api/mailboxes/import-env",
    headers: { cookie, origin: "https://app.example.com" },
    body: {},
  });
  assert.equal(hostedImport.status, 403);
  assert.equal(hostedImport.text.includes(badPass), false);
});
