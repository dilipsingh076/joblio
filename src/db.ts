import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dataDir, registerProfileOwnerLookup } from "./paths.js";
import type { JobRecord, Status } from "./types.js";

/**
 * The database: one SQLite file, built into Node, on this machine.
 *
 * Jobs used to be a JSON array rewritten whole on every change, safe only inside
 * one process. SQLite gives transactions that hold across the server and the CLI,
 * and changes one row at a time.
 */

export const DEFAULT_PROFILE_ID = "me";

/** Tracking fields stored per profile in `applications` rather than on `jobs`. */
export const TRACKING_FIELDS = [
  "status",
  "sentAt",
  "whatsappSentAt",
  "lastError",
  "repliedAt",
  "bouncedAt",
  "followUpSentAt",
  "appliedVia",
  "sentFrom",
  "replyAt",
  "replyText",
  "replyKind",
  "replyKindByUser",
  "replyUid",
  "replyFolder",
  "replySubject",
  "replyFrom",
  "bounceUid",
  "bounceFolder",
  "optedOutAt",
  "stage",
  "nextAction",
  "nextActionAt",
  "contactEmailOverride",
] as const satisfies readonly (keyof JobRecord)[];

const TRACKING_FIELD_SET = new Set<string>(TRACKING_FIELDS);

/**
 * Fields of a shared job that a person can correct. The correction is kept as `edits` in that profile's
 * `applications` row, so one profile's notes or new title never show up for anyone else.
 */
export const EDITABLE_JOB_FIELDS = [
  "kind",
  "company",
  "role",
  "contactName",
  "contactPhone",
  "location",
  "notes",
  "applyUrl",
] as const satisfies readonly (keyof JobRecord)[];

const open = new Map<string, DatabaseSync>();

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS jobs (
    -- applications is the truth for status and sent_at; these legacy columns are stale and nothing may read them.
    id TEXT PRIMARY KEY, status TEXT NOT NULL, company TEXT, email TEXT,
    source TEXT, added_at TEXT, sent_at TEXT, data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);
  CREATE INDEX IF NOT EXISTS jobs_email ON jobs(email);
  CREATE TABLE IF NOT EXISTS deleted_jobs (id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS sent_addresses (address TEXT PRIMARY KEY, last_sent_at TEXT NOT NULL, count INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`;

const REMOVED_SOURCES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS removed_sources (
    profile_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    source TEXT NOT NULL,
    PRIMARY KEY (profile_id, job_id)
  );
`;

const SEND_SAFETY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS send_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mailbox_id TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    address TEXT NOT NULL,
    job_id TEXT,
    day TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('reserved', 'sent', 'failed')),
    error TEXT,
    created_at TEXT NOT NULL,
    sent_at TEXT,
    purpose TEXT
  );
  CREATE INDEX IF NOT EXISTS send_events_mailbox_day ON send_events(mailbox_id, day, status);
  CREATE INDEX IF NOT EXISTS send_events_address_status ON send_events(address, status);
  CREATE TABLE IF NOT EXISTS suppressed_addresses (
    address TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    source TEXT NOT NULL,
    profile_id TEXT,
    added_at TEXT NOT NULL
  );
`;

const AUTH_SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    disabled INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_seen TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
`;

const MAILBOXES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS mailboxes (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    from_address TEXT NOT NULL,
    smtp_host TEXT NOT NULL,
    smtp_port INTEGER NOT NULL,
    smtp_secure INTEGER NOT NULL,
    smtp_user TEXT NOT NULL,
    smtp_pass_enc TEXT NOT NULL,
    imap_host TEXT,
    imap_port INTEGER,
    imap_user TEXT,
    imap_pass_enc TEXT,
    reply_to TEXT,
    verified_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS mailboxes_profile ON mailboxes(profile_id);
  CREATE TABLE IF NOT EXISTS mailbox_aliases (
    profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    legacy_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, legacy_id)
  );
  CREATE INDEX IF NOT EXISTS mailbox_aliases_mailbox ON mailbox_aliases(mailbox_id);
`;

const AI_USAGE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS ai_usage (
    profile_id TEXT NOT NULL,
    month TEXT NOT NULL,
    calls INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(profile_id, month)
  );
`;

/** What was read from each resume, and the person's corrections to it. See cvdata.ts. */
const CV_DATA_SCHEMA = `
  CREATE TABLE IF NOT EXISTS cv_data (
    profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    resume_id TEXT NOT NULL,
    cv_hash TEXT NOT NULL,
    data TEXT NOT NULL,
    edits TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, resume_id)
  );
`;

const PROFILES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS profiles (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('person', 'company')),
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS applications (
    profile_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    status TEXT NOT NULL,
    sent_at TEXT,
    data TEXT NOT NULL,
    PRIMARY KEY (profile_id, job_id)
  );
  CREATE INDEX IF NOT EXISTS applications_profile_status ON applications(profile_id, status);
  CREATE INDEX IF NOT EXISTS applications_job ON applications(job_id);
  CREATE TABLE IF NOT EXISTS hidden_jobs (
    profile_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    PRIMARY KEY (profile_id, job_id)
  );
  ${REMOVED_SOURCES_SCHEMA}
`;

/** Runs `task` as one all-or-nothing write. */
export function transaction<T>(db: DatabaseSync, task: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = task();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Splits a JobRecord into static job fields and per-profile tracking fields. */
export function splitJobRecord(record: Record<string, unknown>): {
  job: Record<string, unknown>;
  tracking: Record<string, unknown>;
} {
  const job: Record<string, unknown> = {};
  const tracking: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    if (TRACKING_FIELD_SET.has(key)) tracking[key] = value;
    else job[key] = value;
  }
  return { job, tracking };
}

/**
 * Rebuilds a JobRecord from its `jobs.data` JSON and optional `applications` row.
 * `withEdits: false` leaves out the profile's own corrections and gives the job as everyone shares it.
 */
export function mergeJobRecord(
  jobData: string,
  appStatus: string | null,
  appData: string | null,
  withEdits = true,
): JobRecord {
  const base = JSON.parse(jobData) as Record<string, unknown>;
  const { edits, ...app } = (appData ? JSON.parse(appData) : {}) as Record<string, unknown> & {
    edits?: Record<string, unknown>;
  };
  const status = (appStatus ?? app.status ?? base.status ?? "NEW") as Status;
  const merged: Record<string, unknown> = { ...base, ...app, id: base.id, status };
  if (typeof app.contactEmailOverride === "string") {
    const override = app.contactEmailOverride.trim();
    if (override) merged.contactEmail = override;
    else delete merged.contactEmail;
  }
  if (withEdits) {
    for (const [field, value] of Object.entries(edits ?? {})) {
      if (value === null) delete merged[field]; // Cleared by this profile.
      else merged[field] = value;
    }
  }
  return merged as unknown as JobRecord;
}

export function putJob(db: DatabaseSync, job: { id: string; status: string; company?: string; contactEmail?: string; source?: string; addedAt?: string; sentAt?: string }): void {
  db.prepare(
    `INSERT INTO jobs (id, status, company, email, source, added_at, sent_at, data) VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET status=excluded.status, company=excluded.company, email=excluded.email,
       source=excluded.source, added_at=excluded.added_at, sent_at=excluded.sent_at, data=excluded.data`,
  ).run(
    job.id, job.status ?? "NEW", job.company ?? null, job.contactEmail?.trim().toLowerCase() ?? null,
    job.source ?? null, job.addedAt ?? null, job.sentAt ?? null, JSON.stringify(job),
  );
}

/** Writes static job fields only. Existing `jobs.status`/`jobs.sent_at` columns are preserved on update. */
export function putJobCore(db: DatabaseSync, jobData: Record<string, unknown>): void {
  const id = jobData.id as string;
  const company = (jobData.company as string | undefined) ?? null;
  const email = (jobData.contactEmail as string | undefined)?.trim().toLowerCase() ?? null;
  const source = (jobData.source as string | undefined) ?? null;
  const addedAt = (jobData.addedAt as string | undefined) ?? null;
  db.prepare(
    `INSERT INTO jobs (id, status, company, email, source, added_at, sent_at, data) VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET company=excluded.company, email=excluded.email,
       source=excluded.source, added_at=excluded.added_at, data=excluded.data`,
  ).run(id, "NEW", company, email, source, addedAt, null, JSON.stringify(jobData));
}

/**
 * An existing job with what a new fetch knows about it. Known fields are never overwritten, except that a
 * longer description from the same source replaces a shorter one: some feeds were first saved from their
 * two-line summary, which names no skills to match on.
 */
export function mergeJobCore(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): { merged: Record<string, unknown>; changed: boolean } {
  const merged: Record<string, unknown> = { ...existing };
  let changed = false;
  for (const [key, value] of Object.entries(incoming)) {
    if (key === "addedAt" || key === "ownerProfileId" || TRACKING_FIELD_SET.has(key)) continue;
    if (value === undefined || value === "") continue;
    const fuller =
      key === "raw" &&
      existing.source === incoming.source &&
      typeof value === "string" &&
      typeof existing.raw === "string" &&
      value.length > existing.raw.length;
    if (merged[key] === undefined || merged[key] === "" || fuller) {
      merged[key] = value;
      changed = true;
    }
  }
  return { merged, changed };
}

/** Writes per-profile tracking fields for one job into `applications`. */
export function putApplication(
  db: DatabaseSync,
  profileId: string,
  jobId: string,
  tracking: Record<string, unknown>,
): void {
  const status = (typeof tracking.status === "string" && tracking.status ? tracking.status : "NEW") as Status;
  const sentAt = (typeof tracking.sentAt === "string" ? tracking.sentAt : null);
  const clean: Record<string, unknown> = { ...tracking, status };
  db.prepare(
    `INSERT INTO applications (profile_id, job_id, status, sent_at, data) VALUES (?,?,?,?,?)
     ON CONFLICT(profile_id, job_id) DO UPDATE SET
       status=excluded.status, sent_at=excluded.sent_at, data=excluded.data`,
  ).run(profileId, jobId, status, sentAt, JSON.stringify(clean));
}

/** A missing file is an empty list; a damaged one stops everything rather than starting blank. */
function readList(file: string): unknown[] {
  if (!existsSync(file)) return [];
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(parsed)) throw new Error(`${file} does not contain a list`);
  return parsed;
}

/** Moves the old JSON files in, once. The originals are renamed, never deleted. */
function importJson(db: DatabaseSync, dir: string): void {
  if (db.prepare("SELECT 1 FROM meta WHERE key = 'imported'").get()) return;
  const files = ["jobs.json", "deleted-jobs.json", "sent-addresses.json"].map((name) => join(dir, name));
  transaction(db, () => {
    const [jobs, deleted, sent] = files.map(readList) as [any[], string[], any[]];
    for (const job of jobs) putJob(db, job);
    for (const id of deleted) db.prepare("INSERT OR IGNORE INTO deleted_jobs VALUES (?)").run(id);
    for (const entry of sent) {
      db.prepare("INSERT OR REPLACE INTO sent_addresses VALUES (?,?,?)").run(entry.address, entry.lastSentAt, entry.count);
    }
    db.prepare("INSERT INTO meta VALUES ('imported', ?)").run(new Date().toISOString());
  });
  for (const file of files) if (existsSync(file)) renameSync(file, `${file}.migrated`);
}

/**
 * Splits job tracking fields into per-profile `applications` and moves `deleted_jobs`
 * entries into `hidden_jobs` for profile `'me'`. Runs once inside a single transaction
 * after saving `backups/pre-profiles.db`. Deletes no tables or rows.
 */
export function migrateProfiles(
  db: DatabaseSync,
  dir: string,
  options: { afterRow?: (count: number) => void; beforeTransaction?: () => void } = {},
): boolean {
  if (db.prepare("SELECT 1 FROM meta WHERE key = 'profiles_migrated'").get()) return false;

  const folder = join(dir, "backups");
  const preBackup = join(folder, "pre-profiles.db");
  if (!existsSync(preBackup)) {
    mkdirSync(folder, { recursive: true });
    db.prepare("VACUUM INTO ?").run(preBackup);
  }

  options.beforeTransaction?.();
  const now = new Date().toISOString();
  return transaction(db, () => {
    // Another process may have completed the migration before we acquired the write lock.
    if (db.prepare("SELECT 1 FROM meta WHERE key = 'profiles_migrated'").get()) return false;

    // DDL stays inside the transaction so any failure leaves the old schema intact.
    db.exec(PROFILES_SCHEMA);
    db.prepare(
      "INSERT OR IGNORE INTO profiles (id, type, name, created_at) VALUES (?, 'person', 'Me', ?)",
    ).run(DEFAULT_PROFILE_ID, now);

    const jobRows = db.prepare("SELECT id, data FROM jobs ORDER BY rowid").all();
    const updateJobData = db.prepare("UPDATE jobs SET data = ? WHERE id = ?");
    let processed = 0;
    for (const row of jobRows) {
      const id = row.id as string;
      const parsed = JSON.parse(row.data as string) as Record<string, unknown>;
      const { job, tracking } = splitJobRecord(parsed);
      putApplication(db, DEFAULT_PROFILE_ID, id, tracking);
      updateJobData.run(JSON.stringify(job), id);
      processed++;
      options.afterRow?.(processed);
    }

    const deletedRows = db.prepare("SELECT id FROM deleted_jobs").all();
    const insertHidden = db.prepare("INSERT OR IGNORE INTO hidden_jobs (profile_id, job_id) VALUES (?, ?)");
    for (const row of deletedRows) {
      insertHidden.run(DEFAULT_PROFILE_ID, row.id as string);
    }

    db.prepare("INSERT INTO meta VALUES ('profiles_migrated', ?)").run(now);
    return true;
  });
}

/** Ensures `users`, `sessions`, and nullable `profiles.owner_user_id` exist. Safe to re-run. */
export function migrateAuth(db: DatabaseSync): void {
  db.exec(AUTH_SCHEMA);
  const cols = db.prepare("PRAGMA table_info(profiles)").all();
  if (cols.length > 0 && !cols.some((col) => col.name === "owner_user_id")) {
    db.exec("ALTER TABLE profiles ADD COLUMN owner_user_id TEXT");
  }
  if (cols.length > 0) {
    db.exec("CREATE INDEX IF NOT EXISTS profiles_owner ON profiles(owner_user_id)");
  }
}

/** Ensures `mailboxes` and `mailbox_aliases` exist (plus `reply_to`). Safe to re-run. */
export function migrateMailboxes(db: DatabaseSync): void {
  db.exec(MAILBOXES_SCHEMA);
  const cols = db.prepare("PRAGMA table_info(mailboxes)").all();
  if (cols.length > 0 && !cols.some((col) => col.name === "reply_to")) {
    db.exec("ALTER TABLE mailboxes ADD COLUMN reply_to TEXT");
  }
}

/** Ensures `send_events` exists and says what each mail was for. Safe to re-run. */
export function migrateSendEvents(db: DatabaseSync): void {
  db.exec(SEND_SAFETY_SCHEMA);
  if (!db.prepare("PRAGMA table_info(send_events)").all().some((col) => col.name === "purpose")) {
    db.exec("ALTER TABLE send_events ADD COLUMN purpose TEXT");
  }
}

/** Ensures `ai_usage` exists. Safe to re-run. */
export function migrateAiUsage(db: DatabaseSync): void {
  db.exec(AI_USAGE_SCHEMA);
}

/**
 * One time only: addresses that bounced before bounces were kept on the shared list.
 *
 * The bounced address is read from the job's own error text, because the job may have been given a
 * working address since. Without that text, the current address counts only if it was really mailed.
 */
export function migrateBounces(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM meta WHERE key = 'bounces_suppressed'").get()) return;
  const rows = db
    .prepare(
      `SELECT a.profile_id, a.data AS app_data, j.data AS job_data
       FROM applications a LEFT JOIN jobs j ON j.id = a.job_id
       WHERE json_extract(a.data, '$.bouncedAt') IS NOT NULL`,
    )
    .all();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO suppressed_addresses (address, reason, source, profile_id, added_at)
     VALUES (?, ?, 'bounce', ?, ?)`,
  );
  const mailed = db.prepare("SELECT 1 FROM sent_addresses WHERE address = ?");
  for (const row of rows) {
    const app = JSON.parse(row.app_data as string) as Partial<JobRecord>;
    const job = JSON.parse((row.job_data as string | null) ?? "{}") as Partial<JobRecord>;
    const named = /^(?:mail to|Sent to) ([^\s,]+@[^\s,]+)/.exec(app.lastError ?? "")?.[1]?.toLowerCase();
    const current = (app.contactEmailOverride ?? job.contactEmail ?? "").trim().toLowerCase();
    const address = named ?? (current && mailed.get(current) ? current : "");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) continue;
    insert.run(
      address,
      `mail bounced on ${String(app.bouncedAt).slice(0, 10)}`,
      row.profile_id as string,
      new Date().toISOString(),
    );
  }
  db.prepare("INSERT OR IGNORE INTO meta VALUES ('bounces_suppressed', ?)").run(new Date().toISOString());
}

export function database(): DatabaseSync {
  const dir = dataDir();
  let db = open.get(dir);
  if (!db) {
    mkdirSync(dir, { recursive: true });
    db = new DatabaseSync(join(dir, "joblio.db"));
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    db.exec(SCHEMA);
    importJson(db, dir);
    migrateProfiles(db, dir);
    // Ensures already-migrated Phase 1 databases gain removed_sources, Phase 5 safety tables,
    // hosted auth tables, encrypted per-profile mailboxes, and AI usage tracking without re-running migrateProfiles.
    db.exec(REMOVED_SOURCES_SCHEMA);
    migrateSendEvents(db);
    migrateAuth(db);
    migrateMailboxes(db);
    migrateAiUsage(db);
    db.exec(CV_DATA_SCHEMA);
    migrateBounces(db);
    open.set(dir, db);
  }
  return db;
}

registerProfileOwnerLookup((profileId) => {
  const row = database()
    .prepare("SELECT owner_user_id FROM profiles WHERE id = ?")
    .get(profileId);
  if (!row) return undefined;
  return (row.owner_user_id as string | null) ?? null;
});
