import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { database, putApplication, putJobCore } from "../src/db.js";
import { jobOutDir } from "../src/paths.js";
import { decidePurge, isJobApplied, planPurge, runPurge } from "../src/purge.js";
import * as sentlog from "../src/sentlog.js";
import * as store from "../src/store.js";
import * as suppression from "../src/suppression.js";
import type { JobRecord } from "../src/types.js";

const DAY_MS = 86_400_000;
const NOW = Date.parse("2026-12-21T00:00:00.000Z");
const isoDaysAgo = (days: number, extraMs = 0) => new Date(NOW - days * DAY_MS - extraMs).toISOString();

const ORIG_DATA_DIR = process.env.SOLO_DATA_DIR;
const ORIG_OUT_DIR = process.env.SOLO_OUT_DIR;
const ORIG_JOB_PURGE = process.env.JOB_PURGE;

afterEach(() => {
  if (ORIG_DATA_DIR === undefined) delete process.env.SOLO_DATA_DIR;
  else process.env.SOLO_DATA_DIR = ORIG_DATA_DIR;
  if (ORIG_OUT_DIR === undefined) delete process.env.SOLO_OUT_DIR;
  else process.env.SOLO_OUT_DIR = ORIG_OUT_DIR;
  if (ORIG_JOB_PURGE === undefined) delete process.env.JOB_PURGE;
  else process.env.JOB_PURGE = ORIG_JOB_PURGE;
});

async function setupTempEnv(): Promise<{ dataDir: string; outDir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "joblio-purge-data-"));
  const out = await mkdtemp(join(tmpdir(), "joblio-purge-out-"));
  process.env.SOLO_DATA_DIR = dir;
  process.env.SOLO_OUT_DIR = out;
  delete process.env.JOB_PURGE;
  return { dataDir: dir, outDir: out };
}

function makeJob(id: string, addedAt: string, over: Partial<JobRecord> = {}): JobRecord {
  return {
    id,
    company: `Co ${id}`,
    role: `Role ${id}`,
    contactEmail: `${id}@example.com`,
    source: "hn",
    status: "NEW",
    addedAt,
    ...over,
  };
}

test("decidePurge enforces 60d unapplied, 120d all, applied rules, and keeps bad addedAt", () => {
  // Missing / unparseable addedAt -> always kept.
  assert.equal(decidePurge({ id: "a", addedAt: undefined, applications: [] }, NOW), null);
  assert.equal(decidePurge({ id: "b", addedAt: "", applications: [] }, NOW), null);
  assert.equal(decidePurge({ id: "c", addedAt: "not-a-date", applications: [] }, NOW), null);

  // 60-day boundary for unapplied jobs.
  assert.equal(decidePurge({ id: "d", addedAt: isoDaysAgo(60), applications: [] }, NOW), null);
  assert.equal(
    decidePurge({ id: "e", addedAt: isoDaysAgo(60, 1), applications: [] }, NOW),
    "older_than_60_days_unapplied",
  );

  // Drafted alone is not applied.
  assert.equal(
    decidePurge({ id: "f", addedAt: isoDaysAgo(61), applications: [{ status: "DRAFTED" }] }, NOW),
    "older_than_60_days_unapplied",
  );

  // Statuses without a send are not applied.
  for (const status of ["SENT", "REPLIED", "REJECTED", "GHOSTED"]) {
    assert.equal(isJobApplied([{ status }]), false, `expected ${status} without send to be unapplied`);
  }

  // Statuses with a send (or sentAt alone) are applied.
  assert.equal(isJobApplied([{ status: "NEW", sentAt: isoDaysAgo(10) }]), true);
  assert.equal(isJobApplied([{ status: "SENT", appliedVia: "link" }]), true);
  assert.equal(isJobApplied([{ status: "REPLIED", repliedAt: isoDaysAgo(5) }]), true);
  assert.equal(isJobApplied([{ status: "REJECTED", sentAt: isoDaysAgo(20) }]), true);
  assert.equal(isJobApplied([{ status: "GHOSTED", followUpSentAt: isoDaysAgo(5) }]), true);
  assert.equal(
    isJobApplied([{ status: "NEW" }, { status: "SENT", sentAt: isoDaysAgo(15) }]),
    true,
  );

  // 120-day boundary for applied jobs.
  assert.equal(
    decidePurge(
      { id: "g", addedAt: isoDaysAgo(120), applications: [{ status: "SENT", sentAt: isoDaysAgo(100) }] },
      NOW,
    ),
    null,
  );
  assert.equal(
    decidePurge(
      { id: "h", addedAt: isoDaysAgo(120, 1), applications: [{ status: "SENT", sentAt: isoDaysAgo(100) }] },
      NOW,
    ),
    "older_than_120_days",
  );

  const plan = planPurge(
    [
      { id: "keep-fresh", addedAt: isoDaysAgo(10), applications: [] },
      { id: "drop-60", addedAt: isoDaysAgo(65), applications: [{ status: "DRAFTED" }] },
      { id: "drop-120", addedAt: isoDaysAgo(125), applications: [{ status: "REPLIED", sentAt: isoDaysAgo(100) }] },
    ],
    NOW,
  );
  assert.equal(plan.kept, 1);
  assert.deepEqual(plan.toDelete, [
    { id: "drop-60", reason: "older_than_60_days_unapplied" },
    { id: "drop-120", reason: "older_than_120_days" },
  ]);
});

test("runPurge applies thresholds across profiles, preserves ledgers, and prevents resurrection", async () => {
  await setupTempEnv();
  const db = database();
  db.prepare("INSERT INTO profiles (id, type, name, created_at) VALUES (?, 'company', ?, ?)").run(
    "co1",
    "CoreTech",
    isoDaysAgo(200),
  );

  const fresh55 = makeJob("fresh-55", isoDaysAgo(55));
  const stale65New = makeJob("stale-65-new", isoDaysAgo(65));
  const stale65Draft = makeJob("stale-65-draft", isoDaysAgo(65), { status: "DRAFTED" });
  const stale90StaleCol = makeJob("stale-90-col", isoDaysAgo(90));
  const coApplied90 = makeJob("co-applied-90", isoDaysAgo(90));
  const coApplied125 = makeJob("co-applied-125", isoDaysAgo(125));
  const meApplied125 = makeJob("me-applied-125", isoDaysAgo(125));
  const badDate = makeJob("bad-date", "not-a-date");

  await store.upsertMany(
    [fresh55, stale65New, stale65Draft, stale90StaleCol, coApplied90, coApplied125, meApplied125, badDate],
    {},
    "me",
  );
  await store.update("co-applied-90", { status: "SENT", sentAt: isoDaysAgo(80) }, "co1");
  await store.update("co-applied-125", { status: "SENT", sentAt: isoDaysAgo(110) }, "co1");
  await store.update("me-applied-125", { status: "REPLIED", sentAt: isoDaysAgo(100), repliedAt: isoDaysAgo(95) }, "me");

  // Simulate stale legacy jobs.status / jobs.sent_at SQL columns; applications says NEW so it must be deleted.
  db.prepare("UPDATE jobs SET status = 'SENT', sent_at = ? WHERE id = 'stale-90-col'").run(isoDaysAgo(85));

  // Missing addedAt inserted directly.
  putJobCore(db, { id: "missing-date", company: "NoDate", role: "Dev" });
  putApplication(db, "me", "missing-date", { status: "NEW" });

  // Hidden/removed_sources rows and draft folders for a job that will be purged.
  db.prepare("INSERT OR IGNORE INTO hidden_jobs (profile_id, job_id) VALUES ('co1', 'stale-65-new')").run();
  db.prepare("INSERT OR REPLACE INTO removed_sources (profile_id, job_id, source) VALUES ('me', 'stale-65-new', 'hn')").run();
  for (const profileId of ["me", "co1"]) {
    const dir = jobOutDir("stale-65-draft", profileId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "draft.json"), "{}", "utf8");
  }

  // Send ledger, send_events, and suppression entries must survive purge.
  await sentlog.record("me-applied-125@example.com", isoDaysAgo(100));
  suppression.add({ address: "blocked@example.com", reason: "opt-out", source: "manual", profileId: "me", at: isoDaysAgo(100) });
  db.prepare(
    `INSERT INTO send_events (mailbox_id, profile_id, address, job_id, day, status, created_at, sent_at)
     VALUES ('1', 'me', 'me-applied-125@example.com', 'me-applied-125', '2026-09-12', 'sent', ?, ?)`,
  ).run(isoDaysAgo(100), isoDaysAgo(100));

  const result = await runPurge({ now: NOW });
  assert.equal(result.deletedOver120, 2);
  assert.equal(result.deletedStale60, 3);
  assert.equal(result.deleted, 5);
  assert.equal(result.kept, 4);
  // Verify surviving jobs.
  const remainingIds = db
    .prepare("SELECT id FROM jobs ORDER BY id")
    .all()
    .map((r) => r.id as string);
  assert.deepEqual(remainingIds, ["bad-date", "co-applied-90", "fresh-55", "missing-date"]);

  // Verify related rows cleaned up for all profiles.
  for (const id of ["stale-65-new", "stale-65-draft", "stale-90-col", "co-applied-125", "me-applied-125"]) {
    assert.equal(db.prepare("SELECT 1 FROM applications WHERE job_id = ?").get(id), undefined);
    assert.equal(db.prepare("SELECT 1 FROM hidden_jobs WHERE job_id = ?").get(id), undefined);
    assert.equal(db.prepare("SELECT 1 FROM removed_sources WHERE job_id = ?").get(id), undefined);
    assert.ok(db.prepare("SELECT 1 FROM deleted_jobs WHERE id = ?").get(id));
  }

  // Verify draft folders removed for all profiles.
  assert.equal(existsSync(jobOutDir("stale-65-draft", "me")), false);
  assert.equal(existsSync(jobOutDir("stale-65-draft", "co1")), false);

  // Verify ledgers and suppression data untouched.
  assert.equal(await sentlog.lastSentTo("me-applied-125@example.com"), isoDaysAgo(100));
  assert.equal(suppression.isSuppressed("blocked@example.com"), true);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM send_events WHERE job_id = 'me-applied-125'").get()?.n,
    1,
  );

  // Verify re-upsert never resurrects purged ids for existing or newly created profiles.
  db.prepare("INSERT INTO profiles (id, type, name, created_at) VALUES (?, 'company', ?, ?)").run(
    "co2",
    "NewCo",
    isoDaysAgo(0),
  );
  assert.deepEqual(await store.upsertMany([stale65New, stale65Draft, meApplied125], {}, "me"), {
    added: 0,
    updated: 0,
  });
  assert.deepEqual(await store.upsertMany([stale65New, coApplied125], {}, "co1"), {
    added: 0,
    updated: 0,
  });
  assert.deepEqual(await store.upsertMany([stale65New], {}, "co2"), {
    added: 0,
    updated: 0,
  });
  assert.equal(db.prepare("SELECT 1 FROM jobs WHERE id = 'stale-65-new'").get(), undefined);
});

test("runPurge skips when disabled or a batch is running, and writes no backup", async () => {
  const env = await setupTempEnv();
  const db = database();
  await store.upsertMany([makeJob("old-1", isoDaysAgo(70))], {}, "me");
  const still = () => db.prepare("SELECT 1 FROM jobs WHERE id = 'old-1'").get();

  assert.equal((await runPurge({ now: NOW, isBatchRunning: () => true })).skipped, "batch_running");
  assert.ok(still());
  assert.equal((await runPurge({ now: NOW, env: { JOB_PURGE: "0" } })).skipped, "disabled");
  assert.ok(still());

  assert.equal((await runPurge({ now: NOW })).deleted, 1);
  assert.equal(still(), undefined);
  // A brand new database still writes its one-off migration copy; the cleanup adds nothing.
  assert.deepEqual(readdirSync(join(env.dataDir, "backups")), ["pre-profiles.db"]);
});
