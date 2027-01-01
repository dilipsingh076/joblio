import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DEFAULT_PROFILE_ID, TRACKING_FIELDS, database, migrateProfiles, putJob } from "../src/db.js";
import { hasValidShape } from "../src/emailcheck.js";
import { assertSafeAddress } from "../src/mail.js";
import * as sentlog from "../src/sentlog.js";
import * as store from "../src/store.js";
import { effectiveJobKind, type JobRecord } from "../src/types.js";

const LEGACY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, company TEXT, email TEXT,
    source TEXT, added_at TEXT, sent_at TEXT, data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);
  CREATE INDEX IF NOT EXISTS jobs_email ON jobs(email);
  CREATE TABLE IF NOT EXISTS deleted_jobs (id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS sent_addresses (address TEXT PRIMARY KEY, last_sent_at TEXT NOT NULL, count INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`;

const makeJob = (over: Partial<JobRecord> = {}): JobRecord => ({
  id: "job-1",
  company: "Acme Corp",
  role: "Senior Engineer",
  contactEmail: "hr@acme.example",
  location: "Remote",
  source: "hn",
  status: "SENT",
  addedAt: "2026-01-10T00:00:00Z",
  sentAt: "2026-01-12T00:00:00Z",
  whatsappSentAt: "2026-01-13T00:00:00Z",
  lastError: "temp timeout",
  repliedAt: "2026-01-15T00:00:00Z",
  bouncedAt: "2026-01-16T00:00:00Z",
  followUpSentAt: "2026-01-20T00:00:00Z",
  appliedVia: "email",
  sentFrom: "1",
  replyAt: "2026-01-15T00:00:00Z",
  replyText: "Can we talk Tuesday?",
  replyKind: "interview",
  replyKindByUser: true,
  stage: "interview",
  nextAction: "Send slots",
  nextActionAt: "2026-01-22",
  ...over,
});

function tableNames(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((r) => r.name as string);
}

test("migration creates backup, moves all tracking fields, copies deleted_jobs, and is idempotent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "joblio-migrate-"));
  const db = new DatabaseSync(join(dir, "joblio.db"));
  db.exec(LEGACY_SCHEMA);
  const full = makeJob();
  putJob(db, full);
  db.prepare("INSERT INTO deleted_jobs VALUES (?)").run("deleted-1");
  db.prepare("INSERT INTO sent_addresses VALUES (?,?,?)").run("hr@acme.example", "2026-01-12T00:00:00Z", 1);

  assert.equal(migrateProfiles(db, dir), true);
  assert.ok(existsSync(join(dir, "backups", "pre-profiles.db")));

  // Default profile created.
  const profile = db.prepare("SELECT id, type, name FROM profiles WHERE id = ?").get(DEFAULT_PROFILE_ID);
  assert.deepEqual({ ...profile }, { id: "me", type: "person", name: "Me" });

  // Tracking fields moved out of jobs.data and into applications.data.
  const jobRow = db.prepare("SELECT data FROM jobs WHERE id = 'job-1'").get()!;
  const jobData = JSON.parse(jobRow.data as string) as Record<string, unknown>;
  for (const field of TRACKING_FIELDS) {
    assert.equal(field in jobData, false, `expected "${field}" to move out of jobs.data`);
  }
  assert.equal(jobData.company, "Acme Corp");
  assert.equal(jobData.contactEmail, "hr@acme.example");

  const appRow = db
    .prepare("SELECT status, sent_at, data FROM applications WHERE profile_id = 'me' AND job_id = 'job-1'")
    .get()!;
  assert.equal(appRow.status, "SENT");
  assert.equal(appRow.sent_at, "2026-01-12T00:00:00Z");
  const appData = JSON.parse(appRow.data as string) as Record<string, unknown>;
  for (const field of TRACKING_FIELDS) {
    assert.equal(appData[field], full[field], `expected "${field}" to match in applications.data`);
  }

  // deleted_jobs preserved AND copied into hidden_jobs for 'me'.
  assert.equal(db.prepare("SELECT id FROM deleted_jobs WHERE id = 'deleted-1'").get()?.id, "deleted-1");
  assert.equal(
    db.prepare("SELECT job_id FROM hidden_jobs WHERE profile_id = 'me' AND job_id = 'deleted-1'").get()?.job_id,
    "deleted-1",
  );

  // sent_addresses untouched.
  assert.equal(
    db.prepare("SELECT count FROM sent_addresses WHERE address = 'hr@acme.example'").get()?.count,
    1,
  );

  // Running migration a second time changes nothing.
  const beforeApps = db.prepare("SELECT * FROM applications ORDER BY profile_id, job_id").all();
  const beforeHidden = db.prepare("SELECT * FROM hidden_jobs ORDER BY profile_id, job_id").all();
  const beforeMeta = db.prepare("SELECT * FROM meta ORDER BY key").all();
  assert.equal(migrateProfiles(db, dir), false);
  assert.deepEqual(db.prepare("SELECT * FROM applications ORDER BY profile_id, job_id").all(), beforeApps);
  assert.deepEqual(db.prepare("SELECT * FROM hidden_jobs ORDER BY profile_id, job_id").all(), beforeHidden);
  assert.deepEqual(db.prepare("SELECT * FROM meta ORDER BY key").all(), beforeMeta);

  db.close();
});

test("mid-migration failure rolls back DDL and leaves old schema and data intact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "joblio-rollback-"));
  const db = new DatabaseSync(join(dir, "joblio.db"));
  db.exec(LEGACY_SCHEMA);
  putJob(db, makeJob({ id: "j1", status: "SENT", sentAt: "2026-01-12T00:00:00Z" }));
  putJob(db, makeJob({ id: "j2", status: "DRAFTED", sentAt: undefined }));
  db.prepare("INSERT INTO deleted_jobs VALUES (?)").run("d1");

  const originalTables = tableNames(db);
  const originalJobs = db.prepare("SELECT id, status, sent_at, data FROM jobs ORDER BY id").all();

  assert.throws(
    () =>
      migrateProfiles(db, dir, {
        afterRow: (count) => {
          if (count === 1) throw new Error("simulated crash midway");
        },
      }),
    /simulated crash midway/,
  );

  assert.deepEqual(tableNames(db), originalTables);
  assert.deepEqual(db.prepare("SELECT id, status, sent_at, data FROM jobs ORDER BY id").all(), originalJobs);
  assert.equal(db.prepare("SELECT 1 FROM meta WHERE key = 'profiles_migrated'").get(), undefined);
  assert.equal(db.prepare("SELECT id FROM deleted_jobs WHERE id = 'd1'").get()?.id, "d1");

  // Backup exists from before the failed attempt, and a retry succeeds cleanly.
  assert.ok(existsSync(join(dir, "backups", "pre-profiles.db")));
  assert.equal(migrateProfiles(db, dir), true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM applications WHERE profile_id = 'me'").get()?.n, 2);
  db.close();
});

test("two profiles keep independent status, replies, hidden_jobs, and share jobs and sent_addresses", async () => {
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-store-profiles-"));
  const db = database();
  db.prepare("INSERT INTO profiles (id, type, name, created_at) VALUES (?, 'company', ?, ?)").run(
    "co1",
    "CoreTech",
    "2026-02-01T00:00:00Z",
  );

  const base: JobRecord = {
    id: "shared-1",
    kind: "contract",
    company: "Globex",
    role: "Full Stack Contract",
    contactEmail: "lead@globex.example",
    status: "NEW",
    addedAt: "2026-02-01T00:00:00Z",
  };
  await store.upsertMany([base], {}, "me");

  // Both profiles see the job initially as NEW.
  assert.equal((await store.get("shared-1", "me"))?.status, "NEW");
  assert.equal((await store.get("shared-1", "co1"))?.status, "NEW");

  // Update status and reply independently per profile.
  await store.update(
    "shared-1",
    { status: "REPLIED", sentAt: "2026-02-02T00:00:00Z", replyKind: "interview", stage: "interview" },
    "me",
  );
  await store.update(
    "shared-1",
    { status: "DRAFTED", notes: "B2B pitch angle" },
    "co1",
  );

  const meJob = (await store.get("shared-1", "me"))!;
  const coJob = (await store.get("shared-1", "co1"))!;
  assert.equal(meJob.status, "REPLIED");
  assert.equal(meJob.stage, "interview");
  assert.equal(coJob.notes, "B2B pitch angle");
  assert.equal(meJob.notes, undefined); // one profile's notes never show for another
  assert.equal(coJob.status, "DRAFTED");
  assert.equal(coJob.sentAt, undefined);
  assert.equal(coJob.stage, undefined);

  assert.equal((await store.query({ status: "REPLIED" }, "me")).length, 1);
  assert.equal((await store.query({ status: "DRAFTED" }, "me")).length, 0);
  assert.equal((await store.query({ status: "DRAFTED" }, "co1")).length, 1);

  // Removing in one profile hides it there without deleting the other profile's record.
  await store.remove(["shared-1"], { remember: true }, "me");
  assert.equal(await store.get("shared-1", "me"), undefined);
  assert.equal((await store.get("shared-1", "co1"))?.status, "DRAFTED");

  // sent_addresses stays shared across profiles.
  await sentlog.record("lead@globex.example", "2026-02-02T00:00:00Z");
  assert.equal(await sentlog.lastSentTo("lead@globex.example"), "2026-02-02T00:00:00Z");
});

test("remove keeps shared job until every profile hides it, and preserves remember:false for solo me", async () => {
  // Multi-profile case: company profile has not touched the job (no applications row).
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-remove-multi-"));
  const multiDb = database();
  multiDb
    .prepare("INSERT INTO profiles (id, type, name, created_at) VALUES (?, 'company', ?, ?)")
    .run("co1", "CoreTech", "2026-02-01T00:00:00Z");

  await store.upsertMany(
    [
      { id: "shared-1", kind: "contract", company: "Globex", role: "Dev", status: "NEW", addedAt: "2026-02-01T00:00:00Z" },
      { id: "shared-2", kind: "contract", company: "Initech", role: "Dev", status: "NEW", addedAt: "2026-02-01T00:00:00Z" },
    ],
    {},
    "me",
  );

  assert.equal(await store.remove(["shared-1"], { remember: true }, "me"), 1);
  assert.equal(await store.get("shared-1", "me"), undefined);
  assert.equal((await store.get("shared-1", "co1"))?.status, "NEW");
  assert.ok(multiDb.prepare("SELECT 1 FROM jobs WHERE id = 'shared-1'").get());

  // remember:false with another profile present also keeps the shared job.
  assert.equal(await store.remove(["shared-2"], { remember: false }, "me"), 1);
  assert.ok(multiDb.prepare("SELECT 1 FROM jobs WHERE id = 'shared-2'").get());
  assert.equal((await store.get("shared-2", "co1"))?.status, "NEW");

  // Once every profile hides shared-1, the shared job is removed.
  assert.equal(await store.remove(["shared-1"], { remember: true }, "co1"), 1);
  assert.equal(multiDb.prepare("SELECT 1 FROM jobs WHERE id = 'shared-1'").get(), undefined);

  // Solo 'me' case: remember:false drops job without hiding it; default hides it.
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-remove-solo-"));
  const soloDb = database();
  const solo1: JobRecord = { id: "solo-1", company: "A", role: "Dev", status: "NEW", addedAt: "2026-02-01T00:00:00Z" };
  const solo2: JobRecord = { id: "solo-2", company: "B", role: "Dev", status: "NEW", addedAt: "2026-02-01T00:00:00Z" };
  await store.upsertMany([solo1, solo2], {}, "me");

  assert.equal(await store.remove(["solo-1"], { remember: false }), 1);
  assert.equal(soloDb.prepare("SELECT 1 FROM jobs WHERE id = 'solo-1'").get(), undefined);
  assert.equal(soloDb.prepare("SELECT 1 FROM hidden_jobs WHERE profile_id = 'me' AND job_id = 'solo-1'").get(), undefined);
  assert.equal((await store.upsertMany([solo1])).added, 1);

  assert.equal(await store.remove(["solo-2"]), 1);
  assert.equal(soloDb.prepare("SELECT 1 FROM jobs WHERE id = 'solo-2'").get(), undefined);
  assert.ok(soloDb.prepare("SELECT 1 FROM hidden_jobs WHERE profile_id = 'me' AND job_id = 'solo-2'").get());
  assert.equal((await store.upsertMany([solo2])).added, 0);
});

test("removeBySource scopes to profileId, protects tracked/visible jobs, and keeps solo me unremembered", async () => {
  // Multi-profile case.
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-rmsrc-multi-"));
  const multiDb = database();
  multiDb
    .prepare("INSERT INTO profiles (id, type, name, created_at) VALUES (?, 'company', ?, ?)")
    .run("co1", "CoreTech", "2026-02-01T00:00:00Z");

  await store.upsertMany(
    [
      { id: "src-1", kind: "contract", company: "A", role: "Dev", source: "batch-a", status: "NEW", addedAt: "2026-02-01T00:00:00Z" },
      { id: "src-2", kind: "contract", company: "B", role: "Dev", source: "batch-a", status: "NEW", addedAt: "2026-02-01T00:00:00Z" },
      { id: "src-3", kind: "contract", company: "C", role: "Dev", source: "batch-a", status: "NEW", addedAt: "2026-02-01T00:00:00Z" },
    ],
    {},
    "me",
  );
  // co1 tracks src-1 as SENT, has not touched src-2, and already hid src-3.
  await store.update("src-1", { status: "SENT", sentAt: "2026-02-02T00:00:00Z" }, "co1");
  await store.remove(["src-3"], { remember: true }, "co1");

  assert.equal(await store.removeBySource("batch-a", "me"), 3);

  // All three are hidden for 'me'.
  assert.equal(await store.get("src-1", "me"), undefined);
  assert.equal(await store.get("src-2", "me"), undefined);
  assert.equal(await store.get("src-3", "me"), undefined);

  // co1 keeps its SENT record on src-1 and still sees src-2.
  const co1Src1 = (await store.get("src-1", "co1"))!;
  assert.equal(co1Src1.status, "SENT");
  assert.equal(co1Src1.sentAt, "2026-02-02T00:00:00Z");
  assert.equal((await store.get("src-2", "co1"))?.status, "NEW");

  // src-3 was already hidden by co1 and had no remaining applications row, so it is dropped.
  assert.equal(multiDb.prepare("SELECT 1 FROM jobs WHERE id = 'src-3'").get(), undefined);

  // Solo 'me' case: keeps old "not remembered" behaviour.
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-rmsrc-solo-"));
  const soloDb = database();
  const batchJob: JobRecord = {
    id: "solo-src-1",
    company: "X",
    role: "Dev",
    source: "batch-bad",
    status: "NEW",
    addedAt: "2026-02-01T00:00:00Z",
  };
  await store.upsertMany([batchJob]);

  assert.equal(await store.removeBySource("batch-bad"), 1);
  assert.equal(soloDb.prepare("SELECT 1 FROM jobs WHERE id = 'solo-src-1'").get(), undefined);
  assert.equal(soloDb.prepare("SELECT 1 FROM hidden_jobs WHERE profile_id = 'me' AND job_id = 'solo-src-1'").get(), undefined);
  assert.equal((await store.upsertMany([batchJob])).added, 1);
});

test("migrateProfiles returns false without throwing when another process migrates before transaction", async () => {
  const dir = await mkdtemp(join(tmpdir(), "joblio-race-"));
  const db = new DatabaseSync(join(dir, "joblio.db"));
  db.exec(LEGACY_SCHEMA);
  putJob(db, makeJob({ id: "j1" }));

  const migrated = migrateProfiles(db, dir, {
    beforeTransaction: () => {
      const other = new DatabaseSync(join(dir, "joblio.db"));
      try {
        assert.equal(migrateProfiles(other, dir), true);
      } finally {
        other.close();
      }
    },
  });

  assert.equal(migrated, false);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM applications WHERE profile_id = 'me'").get()?.n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key = 'profiles_migrated'").get()?.n, 1);
  db.close();
});

test("legacy posts without kind derive kind at read time without rewriting the database", async () => {
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-legacy-kind-"));
  const db = database();
  db.prepare("INSERT INTO profiles (id, type, name, created_at) VALUES (?, 'company', ?, ?)").run(
    "co1",
    "CoreTech",
    "2026-02-01T00:00:00Z",
  );

  const legacyRows: JobRecord[] = [
    {
      id: "legacy-role",
      company: "Acme",
      role: "Senior React Contractor",
      status: "NEW",
      addedAt: "2026-01-10T00:00:00Z",
    },
    {
      id: "legacy-notes",
      company: "Beta",
      role: "Backend Engineer",
      notes: "Freelance; remote",
      status: "NEW",
      addedAt: "2026-01-10T00:00:00Z",
    },
    {
      id: "legacy-raw",
      company: "Gamma",
      role: "Platform Engineer",
      raw: "Hiring a 1099 contractor for a 6-month engagement.",
      status: "NEW",
      addedAt: "2026-01-10T00:00:00Z",
    },
    {
      id: "legacy-fulltime",
      company: "Delta",
      role: "Staff Engineer",
      notes: "full-time; remote",
      raw: "No contractors please. Building smart contracts.",
      status: "NEW",
      addedAt: "2026-01-10T00:00:00Z",
    },
    {
      id: "explicit-job",
      kind: "job",
      company: "Epsilon",
      role: "Contract Manager",
      status: "NEW",
      addedAt: "2026-01-10T00:00:00Z",
    },
    {
      id: "lead-co1-1",
      kind: "lead",
      ownerProfileId: "co1",
      company: "Zeta",
      role: "",
      status: "NEW",
      addedAt: "2026-02-01T00:00:00Z",
    },
  ];
  await store.upsertMany(
    legacyRows.filter((row) => row.ownerProfileId !== "co1"),
    {},
    "me",
  );
  await store.upsertMany(
    legacyRows.filter((row) => row.ownerProfileId === "co1"),
    {},
    "co1",
  );

  // Company profile sees ALL non-lead job posts plus its own lead (regardless of kind).
  const coIds = (await store.load("co1")).map((job) => job.id).sort();
  assert.deepEqual(coIds, [
    "explicit-job",
    "lead-co1-1",
    "legacy-fulltime",
    "legacy-notes",
    "legacy-raw",
    "legacy-role",
  ]);
  assert.ok(await store.get("legacy-role", "co1"));
  assert.ok(await store.get("legacy-notes", "co1"));
  assert.ok(await store.get("legacy-raw", "co1"));
  assert.ok(await store.get("legacy-fulltime", "co1"));
  assert.ok(await store.get("explicit-job", "co1"));
  assert.deepEqual(
    (await store.query({ status: "NEW" }, "co1")).map((job) => job.id).sort(),
    ["explicit-job", "lead-co1-1", "legacy-fulltime", "legacy-notes", "legacy-raw", "legacy-role"],
  );

  // Derived kinds match inferJobKind while preserving explicit kinds.
  assert.equal(effectiveJobKind((await store.get("legacy-role", "co1"))!), "contract");
  assert.equal(effectiveJobKind((await store.get("legacy-notes", "co1"))!), "contract");
  assert.equal(effectiveJobKind((await store.get("legacy-raw", "co1"))!), "contract");
  assert.equal(effectiveJobKind((await store.get("legacy-fulltime", "me"))!), "job");
  assert.equal(effectiveJobKind((await store.get("explicit-job", "me"))!), "job");

  // `me` sees exactly the same non-lead records as before.
  const meIds = (await store.load("me")).map((job) => job.id).sort();
  assert.deepEqual(meIds, [
    "explicit-job",
    "legacy-fulltime",
    "legacy-notes",
    "legacy-raw",
    "legacy-role",
  ]);

  // Tracking updates and reads must not rewrite jobs.data to add `kind`.
  await store.update("legacy-role", { status: "DRAFTED" }, "co1");
  for (const id of ["legacy-role", "legacy-notes", "legacy-raw", "legacy-fulltime"]) {
    const row = db.prepare("SELECT data FROM jobs WHERE id = ?").get(id)!;
    const parsed = JSON.parse(row.data as string) as Record<string, unknown>;
    assert.equal("kind" in parsed, false, `expected "${id}" to remain without stored kind`);
  }
});

test("company profiles see job, contract, project, and own leads with per-profile state and strict lead isolation", async () => {
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-company-all-kinds-"));
  const db = database();
  db.prepare("INSERT INTO profiles (id, type, name, created_at) VALUES (?, 'company', ?, ?)").run(
    "co1",
    "CoreTech",
    "2026-02-01T00:00:00Z",
  );
  db.prepare("INSERT INTO profiles (id, type, name, created_at) VALUES (?, 'company', ?, ?)").run(
    "co2",
    "OtherCo",
    "2026-02-01T00:00:00Z",
  );

  await store.upsertMany(
    [
      {
        id: "shared-job",
        kind: "job",
        company: "Stripe",
        role: "Senior Frontend Engineer",
        location: "San Francisco, CA (US only, no visa sponsorship)",
        notes: "full-time",
        status: "NEW",
        addedAt: "2026-02-01T00:00:00Z",
      },
      {
        id: "shared-contract",
        kind: "contract",
        company: "Acme",
        role: "React Contractor",
        status: "NEW",
        addedAt: "2026-02-01T00:00:00Z",
      },
      {
        id: "shared-project",
        kind: "project",
        company: "Beta",
        role: "Portal Redesign",
        status: "NEW",
        addedAt: "2026-02-01T00:00:00Z",
      },
    ],
    {},
    "me",
  );
  await store.upsertMany(
    [{ id: "lead-co1", kind: "lead", ownerProfileId: "co1", company: "Co1 Lead", role: "", status: "NEW", addedAt: "2026-02-01T00:00:00Z" }],
    {},
    "co1",
  );
  await store.upsertMany(
    [{ id: "lead-co2", kind: "lead", ownerProfileId: "co2", company: "Co2 Lead", role: "", status: "NEW", addedAt: "2026-02-01T00:00:00Z" }],
    {},
    "co2",
  );
  // Defensive check: an unowned lead record must stay invisible to every profile.
  db.prepare(
    "INSERT INTO jobs (id, status, company, email, source, added_at, sent_at, data) VALUES (?, 'NEW', ?, NULL, 'manual', ?, NULL, ?)",
  ).run(
    "lead-unowned",
    "Orphan Lead",
    "2026-02-01T00:00:00Z",
    JSON.stringify({ id: "lead-unowned", kind: "lead", company: "Orphan Lead", role: "", addedAt: "2026-02-01T00:00:00Z" }),
  );

  assert.deepEqual(
    (await store.load("co1")).map((j) => j.id).sort(),
    ["lead-co1", "shared-contract", "shared-job", "shared-project"],
  );
  assert.deepEqual(
    (await store.load("co2")).map((j) => j.id).sort(),
    ["lead-co2", "shared-contract", "shared-job", "shared-project"],
  );
  assert.deepEqual(
    (await store.load("me")).map((j) => j.id).sort(),
    ["shared-contract", "shared-job", "shared-project"],
  );

  assert.equal(await store.get("lead-co1", "me"), undefined);
  assert.equal(await store.get("lead-co1", "co2"), undefined);
  assert.equal(await store.get("lead-co2", "co1"), undefined);
  assert.equal(await store.get("lead-unowned", "me"), undefined);
  assert.equal(await store.get("lead-unowned", "co1"), undefined);
  assert.equal(await store.get("lead-unowned", "co2"), undefined);

  // Per-profile application state remains independent on shared full-time jobs.
  await store.update("shared-job", { status: "DRAFTED" }, "co1");
  await store.update("shared-job", { status: "SENT", sentAt: "2026-02-05T00:00:00Z" }, "me");
  assert.equal((await store.get("shared-job", "co1"))?.status, "DRAFTED");
  assert.equal((await store.get("shared-job", "co1"))?.sentAt, undefined);
  assert.equal((await store.get("shared-job", "me"))?.status, "SENT");
  assert.equal((await store.get("shared-job", "co2"))?.status, "NEW");
});

test("recipient email edits on shared jobs stay isolated per profile, never leak into jobs.data, and own leads update directly", async () => {
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-email-override-"));
  const db = database();
  db.prepare("INSERT INTO profiles (id, type, name, created_at) VALUES (?, 'company', ?, ?)").run(
    "co1",
    "CoreTech",
    "2026-02-01T00:00:00Z",
  );

  await store.upsertMany(
    [
      {
        id: "shared-no-email",
        kind: "job",
        company: "Acme",
        role: "Backend Engineer",
        raw: "Building APIs.",
        status: "NEW",
        addedAt: "2026-04-01T00:00:00Z",
      },
      {
        id: "shared-with-email",
        kind: "job",
        company: "Globex",
        role: "Frontend Engineer",
        contactEmail: "jobs@globex.com",
        status: "NEW",
        addedAt: "2026-04-01T00:00:00Z",
      },
    ],
    {},
    "me",
  );
  await store.upsertMany(
    [
      {
        id: "lead-co1-own",
        kind: "lead",
        ownerProfileId: "co1",
        company: "OwnCo",
        role: "",
        status: "NEW",
        addedAt: "2026-04-01T00:00:00Z",
      },
    ],
    {},
    "co1",
  );

  // Company adds recipient email to shared job with no email -> personal view stays unchanged.
  const updatedCo = await store.update("shared-no-email", { contactEmail: "sales@acme.com" }, "co1");
  assert.equal(updatedCo.contactEmail, "sales@acme.com");
  assert.equal((await store.get("shared-no-email", "co1"))?.contactEmail, "sales@acme.com");
  assert.equal((await store.get("shared-no-email", "me"))?.contactEmail, undefined);
  const rawNoEmailCore = JSON.parse(
    db.prepare("SELECT data FROM jobs WHERE id = 'shared-no-email'").get()!.data as string,
  ) as Record<string, unknown>;
  assert.equal(rawNoEmailCore.contactEmail, undefined);

  // Updating another core field while override exists must NOT leak the override into jobs.data.
  await store.update("shared-no-email", { notes: "Shared note" }, "co1");
  const rawAfterNoteCore = JSON.parse(
    db.prepare("SELECT data FROM jobs WHERE id = 'shared-no-email'").get()!.data as string,
  ) as Record<string, unknown>;
  assert.equal(rawAfterNoteCore.contactEmail, undefined);
  assert.equal((await store.get("shared-no-email", "co1"))?.contactEmail, "sales@acme.com");
  assert.equal((await store.get("shared-no-email", "me"))?.contactEmail, undefined);

  // Company overrides fetched email on shared job -> personal profile keeps fetched email.
  await store.update("shared-with-email", { contactEmail: "b2b@globex.com" }, "co1");
  assert.equal((await store.get("shared-with-email", "co1"))?.contactEmail, "b2b@globex.com");
  assert.equal((await store.get("shared-with-email", "me"))?.contactEmail, "jobs@globex.com");

  // Personal profile setting its own email override does NOT alter company's view.
  await store.update("shared-with-email", { contactEmail: "hr@globex.com" }, "me");
  assert.equal((await store.get("shared-with-email", "me"))?.contactEmail, "hr@globex.com");
  assert.equal((await store.get("shared-with-email", "co1"))?.contactEmail, "b2b@globex.com");

  // Clearing email on shared job for co1 hides it for co1 only.
  await store.update("shared-with-email", { contactEmail: undefined }, "co1");
  assert.equal((await store.get("shared-with-email", "co1"))?.contactEmail, undefined);
  assert.equal((await store.get("shared-with-email", "me"))?.contactEmail, "hr@globex.com");

  // Company's own manual lead updates jobs.data directly.
  await store.update("lead-co1-own", { contactEmail: "owner@ownco.com" }, "co1");
  assert.equal((await store.get("lead-co1-own", "co1"))?.contactEmail, "owner@ownco.com");
  const rawOwnLead = JSON.parse(
    db.prepare("SELECT data FROM jobs WHERE id = 'lead-co1-own'").get()!.data as string,
  ) as Record<string, unknown>;
  assert.equal(rawOwnLead.contactEmail, "owner@ownco.com");

  // Validation used by PATCH /api/jobs/:id accepts valid addresses and rejects bad/injected ones.
  assert.equal(hasValidShape(assertSafeAddress("sales@acme.com")), true);
  assert.equal(hasValidShape("not-an-email"), false);
  assert.equal(hasValidShape("user@domain.invalidtld"), false);
  assert.throws(() => assertSafeAddress("a\r\nb@acme.com"));
});
