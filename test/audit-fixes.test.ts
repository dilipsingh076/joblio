import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Transporter } from "nodemailer";
import { createTabProfile, type ProfileStorage } from "../web/src/authState.js";
import * as batch from "../src/batch.js";
import { companyFollowUpsDue } from "../src/company-reply.js";
import { database, migrateBounces } from "../src/db.js";
import { notDueReason } from "../src/followup.js";
import { parseJobPath } from "../src/job-path.js";
import * as mail from "../src/mail.js";
import { ROOT, dataDir, outDir, profileDir } from "../src/paths.js";
import { createCompanyProfile } from "../src/profiles.js";
import { isPermanentBounce } from "../src/replies.js";
import { applicationBlock } from "../src/sendguard.js";
import * as store from "../src/store.js";
import * as suppression from "../src/suppression.js";
import type { JobRecord } from "../src/types.js";

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

const ENV: NodeJS.ProcessEnv = {
  ALLOW_SEND: "1",
  SMTP2_HOST: "mail.coretech.invalid",
  SMTP2_PORT: "465",
  SMTP2_SECURE: "true",
  SMTP2_USER: "sales@coretech.invalid",
  SMTP2_PASS: "local-fake-secret",
  SMTP2_FROM: "sales@coretech.invalid",
  SMTP2_DAILY_LIMIT: "10",
  SEND_DELAY_SECONDS: "0",
};

async function workspace(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "joblio-audit-"));
  process.env.SOLO_DATA_DIR = join(root, "data");
  process.env.SOLO_PROFILE_DIR = join(root, "profile");
  process.env.SOLO_OUT_DIR = join(root, "out");
  database();
}

async function company(): Promise<void> {
  await createCompanyProfile({
    id: "co1",
    name: "CoreTech",
    company: {
      name: "CoreTech",
      website: "https://coretech.invalid",
      senderEmail: "sales@coretech.invalid",
      mailboxId: "2",
      services: ["web apps"],
      tech: ["React"],
    },
    facts: "CoreTech builds web apps with React.",
  });
}

const job = (id: string, email: string, extra: Partial<JobRecord> = {}): JobRecord => ({
  id,
  company: `Client ${id}`,
  role: "React Developer",
  contactEmail: email,
  status: "NEW",
  source: "hn",
  addedAt: ago(40),
  ...extra,
});

async function pitched(id: string, email: string, extra: Partial<JobRecord> = {}): Promise<void> {
  await store.upsertMany([job(id, email)], {}, "co1");
  await store.update(id, { status: "SENT", sentAt: ago(10), sentFrom: "2", ...extra }, "co1");
}

function fakeMail(sent: string[], onSend?: (to: string) => Promise<void> | void): void {
  mail.setAddressChecker(async () => "ok");
  mail.setTransportFactory(
    () =>
      ({
        verify: async () => true,
        sendMail: async (payload: { to?: unknown }) => {
          await onSend?.(String(payload.to));
          sent.push(String(payload.to));
          return { messageId: `<fake-${sent.length}@coretech.invalid>` };
        },
      }) as unknown as Transporter,
  );
}

async function finished(id: string, profileId: string): Promise<batch.Batch> {
  for (let i = 0; i < 200; i++) {
    const found = (await batch.listBatches(profileId)).find((b) => b.id === id);
    if (found && found.status !== "running") return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("the batch did not finish");
}

// ------------------------------------------------------------------ the follow-up button

test("job paths: two-part actions reach their handler", () => {
  assert.deepEqual(parseJobPath("/api/jobs/abc/followup/send"), { id: "abc", action: "/followup/send" });
  assert.deepEqual(parseJobPath("/api/jobs/abc/draft"), { id: "abc", action: "/draft" });
  assert.deepEqual(parseJobPath("/api/jobs/abc"), { id: "abc" });
  assert.deepEqual(parseJobPath("/api/jobs/hn%3A1%2F2/send"), { id: "hn:1/2", action: "/send" });
  assert.equal(parseJobPath("/api/jobs"), undefined);
  assert.equal(parseJobPath("/api/jobs/a/b/c/d"), undefined);
});

test("a follow-up is refused until it is due", async () => {
  await workspace();
  const sent = job("a", "a@one.example", { status: "SENT", sentAt: ago(8) });
  assert.equal(notDueReason(sent, [sent]), undefined);
  assert.match(notDueReason({ ...sent, sentAt: ago(5) }, [sent]) ?? "", /too soon/);
  assert.match(notDueReason({ ...sent, sentAt: undefined }, [sent]) ?? "", /nothing has been sent/);
  assert.match(notDueReason({ ...sent, appliedVia: "link" }, [sent]) ?? "", /website/);
  assert.match(notDueReason({ ...sent, optedOutAt: ago(1) }, [sent]) ?? "", /asked not/);
  assert.match(notDueReason({ ...sent, followUpSentAt: ago(1) }, [sent]) ?? "", /already gone out/);
});

// ------------------------------------------------------------------ one profile per tab

const memory = (): ProfileStorage => {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
};

test("two tabs keep their own profile, and a new tab starts with the last used one", () => {
  const shared = memory();
  const firstTabStorage = memory();
  const first = createTabProfile(() => firstTabStorage, () => shared);
  const second = createTabProfile(memory, () => shared);
  assert.equal(first.get(), "me");

  second.set("co1");
  assert.equal(second.get(), "co1");
  assert.equal(first.get(), "me", "the other tab is not moved");

  const reloaded = createTabProfile(() => firstTabStorage, () => shared);
  assert.equal(reloaded.get(), "me", "a reload keeps the tab's own profile");
  assert.equal(createTabProfile(memory, () => shared).get(), "co1");

  second.clear();
  assert.equal(second.get(), "me");
});

test("a tab still works when browser storage throws", () => {
  const blocked = (): ProfileStorage => {
    throw new Error("denied");
  };
  const tab = createTabProfile(blocked, blocked);
  assert.equal(tab.get(), "me");
  tab.set("co1");
  assert.equal(tab.get(), "co1");
  tab.clear();
  assert.equal(tab.get(), "me");
});

// ------------------------------------------------------------------ bounces

test("only notices about a dead address are permanent", () => {
  assert.equal(isPermanentBounce("Action: failed\nStatus: 5.1.1\n"), true);
  assert.equal(isPermanentBounce("550 5.1.1 The email account that you tried to reach does not exist"), true);
  assert.equal(isPermanentBounce("Address not found. Your message wasn't delivered."), true);
  assert.equal(isPermanentBounce("Action: delayed\nStatus: 4.4.1\n"), false);
  assert.equal(isPermanentBounce("Action: failed\nStatus: 5.2.2\n"), false, "mailbox full");
  assert.equal(isPermanentBounce("Action: failed\nStatus: 5.7.1\n"), false, "refused as spam");
  assert.equal(isPermanentBounce("The recipient's inbox is full."), false);
});

test("a bounced address stays blocked for every profile after its job is deleted", async () => {
  await workspace();
  await company();
  suppression.addBounced("Dead@Gone.example", ago(2), "me");
  await store.upsertMany([job("old", "dead@gone.example")], {}, "me");
  await store.remove(["old"], {}, "me");

  const again = job("again", "dead@gone.example");
  await store.upsertMany([again], {}, "me");
  for (const profileId of ["me", "co1"]) {
    assert.match((await applicationBlock(again, [again], profileId)) ?? "", /mail bounced on/);
  }
});

test("old bounces are listed once, by the address that really bounced", async () => {
  await workspace();
  const db = database();
  await store.upsertMany(
    [job("named", "new@fixed.example"), job("mailed", "gone@two.example"), job("never", "fine@three.example")],
    {},
    "me",
  );
  await store.update("named", { bouncedAt: ago(20), lastError: "mail to old@fixed.example bounced — the address may be dead" }, "me");
  await store.update("mailed", { bouncedAt: ago(20) }, "me");
  await store.update("never", { bouncedAt: ago(20) }, "me");
  db.prepare("INSERT INTO sent_addresses VALUES ('gone@two.example', ?, 1)").run(ago(21));
  suppression.add({ address: "gone@two.example", reason: "asked by hand" });

  db.prepare("DELETE FROM meta WHERE key = 'bounces_suppressed'").run();
  migrateBounces(db);
  assert.equal(suppression.isSuppressed("old@fixed.example"), true);
  assert.equal(suppression.isSuppressed("new@fixed.example"), false, "the corrected address stays usable");
  assert.equal(suppression.isSuppressed("fine@three.example"), false, "never mailed, so it cannot have bounced");
  assert.equal(suppression.get("gone@two.example")?.reason, "asked by hand");

  db.prepare("DELETE FROM suppressed_addresses").run();
  migrateBounces(db);
  assert.equal(suppression.isSuppressed("old@fixed.example"), false, "it runs only once");
});

// ------------------------------------------------------------------ tests and real data

test("tests never point at the real folders", () => {
  for (const dir of [dataDir(), profileDir(), outDir()]) {
    assert.equal(dir.startsWith(ROOT), false, dir);
  }
});

test("a history write stays in the folder it started in and keeps older entries", async () => {
  await workspace();
  await company();
  await pitched("one", "one@x.example");
  const home = process.env.SOLO_DATA_DIR!;
  const older = { id: "older", kind: "send", profileId: "co1", createdAt: ago(3), status: "done", dryRun: false, delaySeconds: 0, etaSeconds: 1, items: [] };
  await writeFile(join(home, "batches.json"), JSON.stringify([older]));

  const elsewhere = await mkdtemp(join(tmpdir(), "joblio-audit-other-"));
  const sent: string[] = [];
  fakeMail(sent);
  try {
    const started = await batch.startFollowUpBatch({ profileId: "co1", dryRun: false, confirm: true, env: ENV, ensureFresh: async () => {} });
    await finished(started.id, "co1");
    const writing = batch.persistForTesting(batch.getBatch(started.id)!);
    process.env.SOLO_DATA_DIR = elsewhere;
    await writing;
  } finally {
    process.env.SOLO_DATA_DIR = home;
    mail.setTransportFactory(undefined);
    mail.setAddressChecker(undefined);
  }
  const saved = JSON.parse(await readFile(join(home, "batches.json"), "utf8")) as Array<{ id: string }>;
  assert.equal(saved.length, 2);
  assert.equal(saved.at(-1)?.id, "older");
  await assert.rejects(readFile(join(elsewhere, "batches.json")));
});

// ------------------------------------------------------------------ bulk runs

test("company follow-ups run on the server, to due contacts only, and save as they go", async () => {
  await workspace();
  await company();
  await pitched("due1", "due1@x.example", { sentAt: ago(12) });
  await pitched("due2", "due2@x.example");
  await pitched("early", "early@x.example", { sentAt: ago(2) });
  await pitched("answered", "answered@x.example", { replyAt: ago(1), replyKind: "question" });
  await pitched("bounced", "bounced@x.example", { bouncedAt: ago(1) });
  await pitched("optout", "optout@x.example", { optedOutAt: ago(1) });
  assert.deepEqual((await companyFollowUpsDue("co1")).map(({ job: j }) => j.id), ["due1", "due2"]);

  const sent: string[] = [];
  let savedMidway: batch.Batch | undefined;
  fakeMail(sent, async (to) => {
    if (to !== "due2@x.example") return;
    const history = JSON.parse(await readFile(join(dataDir(), "batches.json"), "utf8")) as batch.Batch[];
    savedMidway = history[0];
  });
  const base = { profileId: "co1", env: ENV, ensureFresh: async () => {} };
  try {
    await assert.rejects(batch.startFollowUpBatch({ ...base, dryRun: false }), /confirm/i);
    await assert.rejects(
      batch.startFollowUpBatch({ ...base, dryRun: false, confirm: true, ensureFresh: async () => { throw new Error("offline"); } }),
      /could not check for replies/,
    );
    const rehearsal = await batch.startFollowUpBatch({ ...base, dryRun: true });
    await finished(rehearsal.id, "co1");
    assert.deepEqual(sent, []);

    const started = await batch.startFollowUpBatch({ ...base, dryRun: false, confirm: true });
    const done = await finished(started.id, "co1");
    assert.deepEqual(sent, ["due1@x.example", "due2@x.example"]);
    assert.equal(batch.summarize(done).sent, 2);
    assert.ok((await store.get("due1", "co1"))?.followUpSentAt);
  } finally {
    mail.setTransportFactory(undefined);
    mail.setAddressChecker(undefined);
  }
  assert.equal(savedMidway?.status, "running");
  assert.equal(savedMidway?.items[0]?.status, "sent");
});

test("a company follow-up run stops at the daily limit", async () => {
  await workspace();
  await company();
  for (const n of [1, 2, 3]) await pitched(`d${n}`, `d${n}@x.example`, { sentAt: ago(20 - n) });
  const sent: string[] = [];
  fakeMail(sent);
  try {
    const started = await batch.startFollowUpBatch({
      profileId: "co1",
      dryRun: false,
      confirm: true,
      env: { ...ENV, SMTP2_DAILY_LIMIT: "1" },
      ensureFresh: async () => {},
    });
    const done = await finished(started.id, "co1");
    assert.deepEqual(sent, ["d1@x.example"]);
    assert.deepEqual(done.items.map((item) => item.status), ["sent", "skipped", "skipped"]);
    assert.match(done.items[2]?.detail ?? "", /limit of 1 emails/);
  } finally {
    mail.setTransportFactory(undefined);
    mail.setAddressChecker(undefined);
  }
});

test("a run cut off by closing the app is listed as interrupted", async () => {
  await workspace();
  await mkdir(dataDir(), { recursive: true });
  const item = (jobId: string, status: batch.ItemStatus) => ({ jobId, label: jobId, kind: "email", status });
  await writeFile(
    join(dataDir(), "batches.json"),
    JSON.stringify([
      {
        id: "cut",
        kind: "send",
        profileId: "me",
        createdAt: ago(1),
        status: "running",
        dryRun: false,
        delaySeconds: 30,
        etaSeconds: 90,
        items: [{ ...item("a", "sent"), finishedAt: ago(0.5) }, item("b", "running"), item("c", "pending")],
      },
    ]),
  );
  const [found] = await batch.listBatches("me");
  assert.equal(found?.status, "interrupted");
  assert.deepEqual(found?.items.map((i) => i.status), ["sent", "failed", "skipped"]);
  assert.match(found?.items[1]?.detail ?? "", /check the job/);
  assert.equal(batch.summarize(found!).pending, 0);
});
