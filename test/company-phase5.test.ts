import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { Transporter } from "nodemailer";
import { cooldownUntil } from "../src/batch.js";
import { database } from "../src/db.js";
import { OPT_OUT_LINE, draftCompanyPitch } from "../src/draft/pitch.js";
import {
  InboxError,
  scan as scanInbox,
  setImapFactoryForTesting,
  type ImapClientLike,
  type InboxConfig,
} from "../src/inbox.js";
import { insights } from "../src/insights.js";
import * as mail from "../src/mail.js";
import * as outreach from "../src/outreach/index.js";
import { companyRouteRefusal, createCompanyProfile, type CompanyConfig } from "../src/profiles.js";
import { isOptOutReply } from "../src/replies.js";
import {
  applicationBlock,
  commitReservation,
  dailyLimit,
  dailyLimitReason,
  followUpBlock,
  releaseReservation,
  reserveSend,
  sentToday,
} from "../src/sendguard.js";
import * as store from "../src/store.js";
import * as suppression from "../src/suppression.js";
import type { Draft, JobRecord } from "../src/types.js";

const SAMPLE_COMPANY: CompanyConfig = {
  name: "DevBridge India",
  website: "https://devbridge.example",
  senderName: "Aarav Mehta",
  senderEmail: "aarav@devbridge.example",
  mailboxId: "2",
  address: "12 MG Road, Bengaluru, India",
  services: ["Web application development", "API integration"],
  tech: ["React", "TypeScript", "Node.js", "PostgreSQL"],
  teamSize: "12 engineers",
  projects: [
    {
      name: "LedgerFlow",
      description: "Multi-tenant invoicing portal with automated reminders.",
      tech: "React, Node.js, PostgreSQL",
    },
  ],
  targetCountries: ["United Kingdom"],
};

const SAMPLE_FACTS = "## Notes\n- Founded in 2021.\n";

const SAMPLE_LEAD: JobRecord = {
  id: "lead-co1-globex",
  kind: "lead",
  ownerProfileId: "co1",
  company: "Globex",
  role: "React Portal Redesign",
  contactName: "Sarah",
  contactEmail: "sarah@globex.example",
  location: "United Kingdom",
  source: "manual",
  status: "NEW",
  addedAt: "2026-03-01T00:00:00Z",
};

const FAKE_ENV: NodeJS.ProcessEnv = {
  ALLOW_SEND: "1",
  SMTP_HOST: "smtp.personal.example",
  SMTP_PORT: "465",
  SMTP_SECURE: "true",
  SMTP_USER: "personal@me.example",
  SMTP_PASS: "fake-personal-pass",
  SMTP2_HOST: "smtp.company2.example",
  SMTP2_PORT: "465",
  SMTP2_SECURE: "true",
  SMTP2_USER: "smtp2-login@company2.example",
  SMTP2_FROM: "sales@devbridge.example",
  SMTP2_PASS: "fake-company2-pass",
  SMTP2_DAILY_LIMIT: "2",
  SMTP3_HOST: "smtp.company3.example",
  SMTP3_PORT: "465",
  SMTP3_SECURE: "true",
  SMTP3_USER: "sales@otherco.example",
  SMTP3_PASS: "fake-company3-pass",
  SMTP3_DAILY_LIMIT: "5",
  IMAP_HOST: "imap.personal.example",
  IMAP2_HOST: "imap.company2.example",
  IMAP3_HOST: "imap.company3.example",
};

interface RecordedMail {
  account: string;
  user: string;
  from?: unknown;
  to?: unknown;
  subject?: unknown;
  text?: unknown;
  attachments?: unknown;
}

interface FakeMessage {
  uid: number;
  from: string;
  subject: string;
  date: Date;
  body: string;
  source?: string;
}

function makeFakeImap(messages: FakeMessage[]): ImapClientLike {
  return {
    async connect() {},
    async logout() {},
    async list() {
      return [{ path: "INBOX", specialUse: "\\All", flags: new Set<string>() }];
    },
    async getMailboxLock() {
      return { release() {} };
    },
    async *fetch(range) {
      for (const msg of messages) {
        if (msg.date >= range.since) {
          yield {
            uid: msg.uid,
            envelope: {
              from: [{ address: msg.from }],
              subject: msg.subject,
              date: msg.date,
            },
          };
        }
      }
    },
    async fetchOne(uid, query) {
      const msg = messages.find((m) => String(m.uid) === uid);
      if (!msg) return false;
      return {
        envelope: { subject: msg.subject },
        ...(query.source ? { source: Buffer.from(msg.source ?? msg.body, "utf8") } : {}),
        ...(query.bodyStructure
          ? {
              bodyStructure: {
                part: "1",
                type: "text/plain",
                size: msg.body.length,
              } as never,
            }
          : {}),
        ...(query.headers ? { headers: Buffer.from("", "utf8") } : {}),
      };
    },
    async download(uid) {
      const msg = messages.find((m) => String(m.uid) === uid);
      const bytes = Buffer.from(msg?.body ?? "", "utf8");
      return {
        content: (async function* () {
          yield bytes;
        })(),
      };
    },
  };
}

async function setupIsolatedEnv() {
  const dataDir = await mkdtemp(join(tmpdir(), "joblio-p5-data-"));
  const profileDir = await mkdtemp(join(tmpdir(), "joblio-p5-profile-"));
  const outDir = await mkdtemp(join(tmpdir(), "joblio-p5-out-"));
  process.env.SOLO_DATA_DIR = dataDir;
  process.env.SOLO_PROFILE_DIR = profileDir;
  process.env.SOLO_OUT_DIR = outDir;
  process.env.ALLOW_SEND = "0";
  // Ensure tests never touch DNS or real mail servers.
  mail.setAddressChecker(async () => "ok");
  return { dataDir, profileDir, outDir };
}

afterEach(() => {
  mail.setTransportFactory(undefined);
  mail.setAddressChecker(undefined);
  setImapFactoryForTesting(undefined);
  process.env.ALLOW_SEND = "0";
  for (const key of Object.keys(process.env)) {
    if (/^SMTP[2-5]?_/.test(key) || /^IMAP[2-5]?_/.test(key) || key === "DAILY_SEND_LIMIT") {
      delete process.env[key];
    }
  }
});

test("company mailbox validation refuses empty, personal default 1, invalid, unconfigured, and placeholder accounts without fallback", async () => {
  await setupIsolatedEnv();

  assert.equal(mail.companyMailboxStatus("", FAKE_ENV).ok, false);
  assert.equal(mail.companyMailboxStatus("1", FAKE_ENV).ok, false);
  assert.match(mail.companyMailboxStatus("1", FAKE_ENV).problem ?? "", /personal default/i);
  assert.equal(mail.companyMailboxStatus("6", FAKE_ENV).ok, false);
  assert.equal(mail.companyMailboxStatus("4", FAKE_ENV).ok, false);
  assert.match(mail.companyMailboxStatus("4", FAKE_ENV).problem ?? "", /SMTP4_HOST/);

  const placeholderEnv: NodeJS.ProcessEnv = {
    ...FAKE_ENV,
    SMTP4_HOST: "smtp.example.com",
    SMTP4_USER: "you@example.com",
    SMTP4_PASS: "your-password",
  };
  assert.equal(mail.companyMailboxStatus("4", placeholderEnv).ok, false);
  assert.throws(() => mail.assertCompanyMailboxId(""), mail.SendError);
  assert.throws(() => mail.assertCompanyMailboxId("1"), mail.SendError);
  assert.throws(() => mail.assertCompanyMailboxId("99"), mail.SendError);

  const okStatus = mail.companyMailboxStatus("2", FAKE_ENV);
  assert.equal(okStatus.ok, true);
  assert.equal(okStatus.id, "2");
  assert.equal(okStatus.from, "sales@devbridge.example");
});

test("company mail sends strictly from its own mailbox, re-checks ALLOW_SEND, opt-out line, claim guard, and zero attachments", async () => {
  const { profileDir } = await setupIsolatedEnv();
  // Populate personal profile with CV and distinct sender to verify nothing leaks.
  await writeFile(join(profileDir, "cv.md"), "PERSONAL_SECRET_CV Rust Kubernetes\n", "utf8");
  await writeFile(join(profileDir, "cv.pdf"), "%PDF-FAKE-PERSONAL-CV", "utf8");
  await writeFile(
    join(profileDir, "sender.json"),
    JSON.stringify({ name: "Personal Person", email: "personal@me.example" }),
    "utf8",
  );

  const sent: RecordedMail[] = [];
  mail.setTransportFactory((config, account) => ({
    verify: async () => true,
    sendMail: async (opts: Record<string, unknown>) => {
      sent.push({ account, user: config.user, ...opts });
      return { messageId: `<fake-${sent.length}@company2.example>` };
    },
  }) as unknown as Transporter);

  const draft = await draftCompanyPitch(SAMPLE_LEAD, SAMPLE_COMPANY, SAMPLE_FACTS);
  // Even though company.senderEmail is aarav@devbridge.example, From MUST be mailbox 2's address.
  const prepared = await mail.prepareCompany(SAMPLE_LEAD, draft, SAMPLE_COMPANY, SAMPLE_FACTS, FAKE_ENV);
  assert.equal(prepared.account, "2");
  assert.equal(prepared.from, '"DevBridge India" <sales@devbridge.example>');
  assert.equal(prepared.attachments.length, 0);
  assert.equal(prepared.text.includes("PERSONAL_SECRET_CV"), false);
  assert.equal(prepared.text.includes("personal@me.example"), false);

  // ALLOW_SEND=0 refuses live send even when preview succeeds.
  await assert.rejects(
    () => mail.sendCompany(prepared, SAMPLE_COMPANY, SAMPLE_FACTS, SAMPLE_LEAD, { ...FAKE_ENV, ALLOW_SEND: "0" }),
    /ALLOW_SEND/,
  );
  assert.equal(sent.length, 0);

  // Tampering with From address fails closed.
  await assert.rejects(
    () =>
      mail.sendCompany(
        { ...prepared, from: '"DevBridge India" <personal@me.example>' },
        SAMPLE_COMPANY,
        SAMPLE_FACTS,
        SAMPLE_LEAD,
        FAKE_ENV,
      ),
    /does not match mailbox 2/,
  );

  // Tampering with account fails closed.
  await assert.rejects(
    () =>
      mail.sendCompany(
        { ...prepared, account: "1" },
        SAMPLE_COMPANY,
        SAMPLE_FACTS,
        SAMPLE_LEAD,
        FAKE_ENV,
      ),
    /does not match company\.json mailboxId/,
  );

  // Attaching a CV fails closed.
  await assert.rejects(
    () =>
      mail.sendCompany(
        { ...prepared, attachments: [{ filename: "CV.pdf", path: "/tmp/cv.pdf" }] },
        SAMPLE_COMPANY,
        SAMPLE_FACTS,
        SAMPLE_LEAD,
        FAKE_ENV,
      ),
    /must not include any attachments/,
  );

  // Removing opt-out line fails closed on both prepareCompany and sendCompany.
  const noOptOut: Draft = { ...draft, emailBody: draft.emailBody.replace(OPT_OUT_LINE, "").trim() };
  await assert.rejects(
    () => mail.prepareCompany(SAMPLE_LEAD, noOptOut, SAMPLE_COMPANY, SAMPLE_FACTS, FAKE_ENV),
    /opt-out/,
  );
  await assert.rejects(
    () =>
      mail.sendCompany(
        { ...prepared, text: noOptOut.emailBody },
        SAMPLE_COMPANY,
        SAMPLE_FACTS,
        SAMPLE_LEAD,
        FAKE_ENV,
      ),
    /opt-out/,
  );

  // Injecting an unsupported claim at send time fails closed.
  const badClaimText = `${prepared.text}\n\nWe have 10+ years of experience in Rust.`;
  await assert.rejects(
    () =>
      mail.sendCompany(
        { ...prepared, text: badClaimText },
        SAMPLE_COMPANY,
        SAMPLE_FACTS,
        SAMPLE_LEAD,
        FAKE_ENV,
      ),
    /Rust|10\+ years/,
  );

  // Valid send succeeds strictly through mailbox 2 with zero attachments.
  const messageId = await mail.sendCompany(prepared, SAMPLE_COMPANY, SAMPLE_FACTS, SAMPLE_LEAD, FAKE_ENV);
  assert.equal(messageId, "<fake-1@company2.example>");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.account, "2");
  assert.equal(sent[0]!.user, "smtp2-login@company2.example");
  assert.equal(sent[0]!.from, '"DevBridge India" <sales@devbridge.example>');
  assert.deepEqual(sent[0]!.attachments, []);

  // messageHash changes if any message text changes.
  const h1 = mail.messageHash(prepared, "co1", SAMPLE_LEAD.id);
  const h2 = mail.messageHash({ ...prepared, text: `${prepared.text} ` }, "co1", SAMPLE_LEAD.id);
  assert.notEqual(h1, h2);
});

test("atomic daily limit per mailbox and concurrent same-address lock hold across profiles", async () => {
  await setupIsolatedEnv();
  const now = new Date();
  assert.equal(dailyLimit(FAKE_ENV, "2"), 2);
  assert.equal(dailyLimit(FAKE_ENV, "3"), 5);

  // Concurrent reservations on mailbox 2 with limit=1: only 1 succeeds!
  const [r1, r2] = [
    reserveSend({ mailboxId: "2", profileId: "co1", address: "a@one.example", limit: 1, now }),
    reserveSend({ mailboxId: "2", profileId: "co1", address: "b@two.example", limit: 1, now }),
  ];
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.match(r2.reason, /limit/);

  // In-flight address reservation blocks the OTHER profile immediately.
  const rSameAddr = reserveSend({
    mailboxId: "1",
    profileId: "me",
    address: "a@one.example",
    limit: 10,
    now,
  });
  assert.equal(rSameAddr.ok, false);
  if (!rSameAddr.ok) assert.match(rSameAddr.reason, /already in progress/);

  // Separate mailbox (3) has its own independent daily limit.
  const rOtherMailbox = reserveSend({
    mailboxId: "3",
    profileId: "co2",
    address: "c@three.example",
    limit: 1,
    now,
  });
  assert.equal(rOtherMailbox.ok, true);
  assert.equal(await sentToday("2", now), 1);
  assert.equal(await sentToday("3", now), 1);
  assert.ok(await dailyLimitReason("2", { ...FAKE_ENV, SMTP2_DAILY_LIMIT: "1" }, now));

  // Commit r1 -> updates send_events AND shared sent_addresses atomically.
  if (r1.ok) commitReservation(r1.reservation.id, now.toISOString());
  // Releasing rOtherMailbox frees its daily slot for mailbox 3.
  if (rOtherMailbox.ok) releaseReservation(rOtherMailbox.reservation.id, "simulated smtp 421");
  assert.equal(await sentToday("3", now), 0);

  // Cross-profile cooldown: `me` is held from emailing a@one.example after company sent to it.
  const holdForMe = await cooldownUntil([], "a@one.example");
  assert.ok(holdForMe, "expected cross-profile cooldown hold for `me`");

  // Reverse direction: when `me` sends to d@four.example, company profile is held.
  const meRes = reserveSend({ mailboxId: "1", profileId: "me", address: "d@four.example", limit: 10, now });
  assert.equal(meRes.ok, true);
  if (meRes.ok) commitReservation(meRes.reservation.id, now.toISOString());
  const holdForCompany = await cooldownUntil([], "d@four.example");
  assert.ok(holdForCompany, "expected cross-profile cooldown hold for company");
  const coRetry = reserveSend({ mailboxId: "2", profileId: "co1", address: "d@four.example", limit: 10, now });
  assert.equal(coRetry.ok, false);
  if (!coRetry.ok) assert.match(coRetry.reason, /recently/);
});

test("shared suppression list blocks every send path for both me and company profiles", async () => {
  const { profileDir } = await setupIsolatedEnv();
  await writeFile(join(profileDir, "cv.md"), "React TypeScript Node.js developer\n", "utf8");
  await writeFile(
    join(profileDir, "sender.json"),
    JSON.stringify({ name: "Me User", email: "personal@me.example" }),
    "utf8",
  );
  Object.assign(process.env, FAKE_ENV);

  // Opt-out reply detection handles real opt-outs without false positives.
  assert.equal(isOptOutReply("Re: Hello", "STOP"), true);
  assert.equal(isOptOutReply("Re: Hello", "Stop\n\nThanks,\nJane"), true);
  assert.equal(isOptOutReply("Re: Hello", "Please unsubscribe me from your emails."), true);
  assert.equal(isOptOutReply("Unsubscribe", "Thanks"), true);
  assert.equal(isOptOutReply("Re: Hello", "Please remove me from your list."), true);
  assert.equal(isOptOutReply("Re: Hello", "Do not email me again."), true);
  assert.equal(isOptOutReply("Re: Hello", "Feel free to stop by our office next Tuesday."), false);
  assert.equal(isOptOutReply("Re: Hello", "We don't want to stop the momentum."), false);
  assert.equal(isOptOutReply("Re: Hello", "Our one-stop shop is hiring."), false);

  const added = suppression.add({ address: "StopMe@Example.com", reason: "Asked to stop", source: "manual" });
  assert.equal(added.added, true);
  assert.equal(suppression.isSuppressed("stopme@example.com"), true);
  assert.ok(suppression.blockReason("stopme@example.com"));
  assert.equal(suppression.list().length, 1);

  // Duplicate add is idempotent and preserves original entry.
  const dup = suppression.add({ address: "stopme@example.com", reason: "Different reason", source: "other" });
  assert.equal(dup.added, false);
  assert.equal(suppression.get("stopme@example.com")?.reason, "Asked to stop");

  const suppressedJob: JobRecord = {
    id: "job-suppressed",
    company: "Blocked Corp",
    role: "Engineer",
    contactEmail: "stopme@example.com",
    status: "DRAFTED",
    addedAt: "2026-04-01T00:00:00Z",
  };
  await store.upsertMany([suppressedJob], { evenIfDeleted: true }, "me");

  // applicationBlock & followUpBlock refuse suppressed address.
  assert.match((await applicationBlock(suppressedJob, [suppressedJob])) ?? "", /suppression list/);
  assert.match(followUpBlock(suppressedJob, [suppressedJob]) ?? "", /suppression list/);

  // mail.send refuses suppressed address even if ALLOW_SEND=1.
  const sent: RecordedMail[] = [];
  mail.setTransportFactory((config, account) => ({
    verify: async () => true,
    sendMail: async (opts: Record<string, unknown>) => {
      sent.push({ account, user: config.user, ...opts });
      return { messageId: "<should-not-send>" };
    },
  }) as unknown as Transporter);
  await assert.rejects(
    () =>
      mail.send({
        to: "stopme@example.com",
        from: "personal@me.example",
        subject: "Hello",
        text: "Hello",
        attachments: [],
        account: "1",
      }),
    /suppression list/,
  );

  // Company prepareCompany & sendCompany refuse suppressed address.
  const companyDraft = await draftCompanyPitch(
    { ...SAMPLE_LEAD, contactEmail: "stopme@example.com" },
    SAMPLE_COMPANY,
    SAMPLE_FACTS,
  );
  await assert.rejects(
    () =>
      mail.prepareCompany(
        { ...SAMPLE_LEAD, contactEmail: "stopme@example.com" },
        companyDraft,
        SAMPLE_COMPANY,
        SAMPLE_FACTS,
        FAKE_ENV,
      ),
    /suppression list/,
  );

  // reserveSend refuses suppressed address for both profiles.
  const resCo = reserveSend({ mailboxId: "2", profileId: "co1", address: "stopme@example.com" });
  assert.equal(resCo.ok, false);
  const resMe = reserveSend({ mailboxId: "1", profileId: "me", address: "stopme@example.com" });
  assert.equal(resMe.ok, false);

  // outreach.start refuses when all selected contacts are suppressed.
  await outreach.add({
    contacts: [{ email: "stopme@example.com", name: "Pat", company: "Blocked Corp" }],
    invalid: [],
    duplicates: 0,
  });
  await assert.rejects(
    () => outreach.start(["stopme@example.com"], "1"),
    /suppression list/,
  );

  assert.equal(sent.length, 0);
});

test("inbox scan reads only the company mailbox, isolates replies and bounces per profile, suppresses opt-outs, and keeps reports per profile", async () => {
  await setupIsolatedEnv();
  const db = database();
  assert.ok(db);

  await createCompanyProfile({
    id: "co1",
    name: SAMPLE_COMPANY.name,
    company: SAMPLE_COMPANY as unknown as Record<string, unknown>,
    facts: SAMPLE_FACTS,
  });
  await createCompanyProfile({
    id: "co-nomail",
    name: "No Mail Co",
    company: { ...SAMPLE_COMPANY, name: "No Mail Co", mailboxId: "" } as unknown as Record<string, unknown>,
    facts: "",
  });

  // Shared contract opportunity tracked independently by both `me` and `co1`.
  const shared: JobRecord = {
    id: "shared-contract-1",
    kind: "contract",
    company: "Globex",
    role: "React Contractor",
    contactEmail: "lead@globex.example",
    source: "hn",
    status: "NEW",
    addedAt: "2026-04-01T00:00:00Z",
  };
  const bounceLead: JobRecord = {
    id: "lead-co1-bounce",
    kind: "lead",
    ownerProfileId: "co1",
    company: "DeadCorp",
    role: "",
    contactEmail: "dead@deadcorp.example",
    source: "csv",
    status: "NEW",
    addedAt: "2026-04-01T00:00:00Z",
  };
  const optOutLead: JobRecord = {
    id: "lead-co1-stop",
    kind: "lead",
    ownerProfileId: "co1",
    company: "StopCorp",
    role: "",
    contactEmail: "optout@stopcorp.example",
    source: "csv",
    status: "NEW",
    addedAt: "2026-04-01T00:00:00Z",
  };
  await store.upsertMany([shared], {}, "me");
  await store.upsertMany([bounceLead, optOutLead], { evenIfDeleted: true }, "co1");

  const baseMs = Date.now();
  const sentAt = new Date(baseMs - 2 * 86_400_000).toISOString();
  await store.update("shared-contract-1", { status: "SENT", sentAt, sentFrom: "1" }, "me");
  await store.update("shared-contract-1", { status: "SENT", sentAt, sentFrom: "2" }, "co1");
  await store.update("lead-co1-bounce", { status: "SENT", sentAt, sentFrom: "2" }, "co1");
  await store.update("lead-co1-stop", { status: "SENT", sentAt, sentFrom: "2" }, "co1");

  const scannedLogins: string[] = [];
  const companyMessages: FakeMessage[] = [
    {
      uid: 1,
      from: "lead@globex.example",
      subject: "Re: React Contractor — DevBridge India",
      date: new Date(baseMs - 36 * 3_600_000),
      body: "Can we schedule a quick call next Tuesday?",
    },
    {
      uid: 2,
      from: "mailer-daemon@company2.example",
      subject: "Delivery Status Notification (Failure)",
      date: new Date(baseMs - 30 * 3_600_000),
      body: "Bounce",
      source: "Final-Recipient: rfc822; dead@deadcorp.example\nStatus: 5.1.1",
    },
    {
      uid: 3,
      from: "optout@stopcorp.example",
      subject: "Re: StopCorp",
      date: new Date(baseMs - 24 * 3_600_000),
      body: "Please unsubscribe me from your list.",
    },
  ];
  const personalMessages: FakeMessage[] = [];

  setImapFactoryForTesting((config: InboxConfig) => {
    scannedLogins.push(`${config.accountId}:${config.user}`);
    return config.accountId === "2" ? makeFakeImap(companyMessages) : makeFakeImap(personalMessages);
  });

  // Company without mailboxId refuses without touching IMAP.
  await assert.rejects(() => scanInbox({ profileId: "co-nomail", env: FAKE_ENV }), InboxError);
  assert.deepEqual(scannedLogins, []);

  // Scanning `co1` opens ONLY mailbox 2 with mailbox 2's credentials.
  const coResult = await scanInbox({ profileId: "co1", env: FAKE_ENV });
  assert.deepEqual(scannedLogins, ["2:smtp2-login@company2.example"]);
  assert.equal(coResult.replies.length, 2);
  assert.equal(coResult.bounces.length, 1);
  assert.deepEqual(coResult.suppressed, ["optout@stopcorp.example"]);
  assert.equal(suppression.isSuppressed("optout@stopcorp.example"), true);
  assert.equal(suppression.get("dead@deadcorp.example")?.source, "bounce");

  // co1's records updated; `me`'s record for the exact same shared job is UNTOUCHED.
  const coShared = (await store.get("shared-contract-1", "co1"))!;
  const meShared = (await store.get("shared-contract-1", "me"))!;
  assert.equal(coShared.status, "REPLIED");
  assert.equal(coShared.replyKind, "interview");
  assert.equal(meShared.status, "SENT");
  assert.equal(meShared.replyAt, undefined);
  assert.equal(meShared.bouncedAt, undefined);
  assert.ok((await store.get("lead-co1-bounce", "co1"))?.bouncedAt);

  // Scanning `me` reads personal mailbox 1 and unclaimed mailbox 3 — NEVER mailbox 2 (claimed by co1).
  scannedLogins.length = 0;
  await scanInbox({ profileId: "me", env: FAKE_ENV });
  assert.deepEqual(scannedLogins.sort(), ["1:personal@me.example", "3:sales@otherco.example"]);
  assert.equal((await store.get("shared-contract-1", "me"))?.status, "SENT");

  // Insights reports are strictly per profile.
  const coInsights = insights(await store.load("co1"), new Map());
  const meInsights = insights(await store.load("me"), new Map());
  assert.equal(coInsights.total.sent, 3);
  assert.equal(coInsights.total.replied, 2);
  assert.equal(coInsights.total.positive, 1);
  assert.equal(coInsights.total.bounced, 1);
  assert.equal(meInsights.total.sent, 1);
  assert.equal(meInsights.total.replied, 0);
  assert.equal(meInsights.total.bounced, 0);
});

test("companyRouteRefusal allows single-lead send, company batch send, and company inbox scan, keeping preflight/autopilot/follow-up/outreach refused", () => {
  assert.equal(companyRouteRefusal("POST", "/api/send"), undefined);
  assert.equal(companyRouteRefusal("POST", "/api/jobs/lead-1/send"), undefined);
  assert.equal(companyRouteRefusal("POST", "/api/inbox/scan"), undefined);
  assert.equal(companyRouteRefusal("GET", "/api/suppression"), undefined);
  assert.equal(companyRouteRefusal("POST", "/api/suppression"), undefined);

  for (const [method, path] of [
    ["POST", "/api/send/preflight"],
    ["POST", "/api/outreach/send"],
    ["POST", "/api/outreach/test"],
    ["POST", "/api/outreach/preview"],
    ["POST", "/api/jobs/lead-1/followup/send"],
    ["POST", "/api/jobs/lead-1/test-send"],
    ["POST", "/api/jobs/lead-1/whatsapp"],
    ["POST", "/api/autopilot/trigger"],
    ["POST", "/api/autofetch/trigger"],
    ["POST", "/api/reply/draft"],
    ["GET", "/api/inbox/scan"],
  ] as const) {
    assert.ok(companyRouteRefusal(method, path), `expected ${method} ${path} to be refused`);
  }
});
