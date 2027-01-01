import { rm } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_PROFILE_ID,
  EDITABLE_JOB_FIELDS,
  TRACKING_FIELDS,
  database,
  mergeJobCore,
  mergeJobRecord,
  putApplication,
  putJobCore,
  splitJobRecord,
  transaction,
} from "./db.js";
import { extractObfuscatedEmails, isNoEmailSource } from "./email-extract.js";
import { jobOutDir } from "./paths.js";
import { ProfileError, assertProfileInDb, type ProfileRecord } from "./profiles.js";
import { effectiveJobKind, type JobRecord, type Status } from "./types.js";

/**
 * The only module that reads or writes jobs. They live in SQLite (see db.ts);
 * drafts stay as files under out/<id>/.
 *
 * Job fields stay in `jobs`; per-profile tracking fields and corrections live in `applications`
 * and per-profile deletions live in `hidden_jobs`.
 */

const TRACKING_FIELD_SET = new Set<string>(TRACKING_FIELDS);
const EDITABLE_FIELD_SET = new Set<string>(EDITABLE_JOB_FIELDS);

/**
 * True for a source that reads one person's own mailbox or browser: what it finds is not a public listing.
 * Listings carry the site after a colon, e.g. "alerts:indeed" or "imported:linkedin".
 */
export function isPersonalSource(source: string | undefined): boolean {
  return /^(?:alerts|imported|linkedin)(?::|$)/.test(source ?? "");
}

const SELECT_FOR_PROFILE = `
  SELECT j.data AS job_data, a.status AS app_status, a.data AS app_data
  FROM jobs j
  LEFT JOIN applications a ON a.job_id = j.id AND a.profile_id = ?
  WHERE NOT EXISTS (SELECT 1 FROM hidden_jobs h WHERE h.profile_id = ? AND h.job_id = j.id)
`;

/**
 * Recovers obfuscated emails (e.g. "name [at] domain [dot] com") from stored post
 * text at read time without mutating SQLite or resurrecting stripped plain emails.
 */
function enrichContactEmail(job: JobRecord): JobRecord {
  if (job.contactEmail?.trim()) return job;
  if (typeof job.contactEmailOverride === "string") return job;
  if (!job.raw || isNoEmailSource(job.source)) return job;
  const recovered = extractObfuscatedEmails(job.raw)[0];
  return recovered ? { ...job, contactEmail: recovered } : job;
}

const toJob = (row: Record<string, unknown>, withEdits = true): JobRecord =>
  enrichContactEmail(
    mergeJobRecord(
      row.job_data as string,
      (row.app_status as string | null) ?? null,
      (row.app_data as string | null) ?? null,
      withEdits,
    ),
  );

/**
 * Single visibility gate for every read/write in the tracker:
 * - A record with `ownerProfileId` belongs strictly to that profile and is invisible to all others.
 * - Missing `kind` is derived at read time via `inferJobKind(role, notes, raw)` without rewriting the DB.
 * - Company profiles see all non-lead job posts (`job`, `contract`, `project`) plus their own `lead` records.
 * - Person profiles (`me`) never list `lead` records.
 */
function isVisibleToProfile(
  job: Partial<Pick<JobRecord, "kind" | "ownerProfileId" | "role" | "notes" | "raw">>,
  profile: ProfileRecord,
): boolean {
  if (job.ownerProfileId && job.ownerProfileId !== profile.id) return false;
  if (effectiveJobKind(job) === "lead") {
    return profile.type === "company" && job.ownerProfileId === profile.id;
  }
  return true;
}

/**
 * `shared: true` leaves out the profile's own corrections. Work done once for everybody (the link check, the
 * company lookup) must use it: a link one person typed must not decide whether the job stays for the rest.
 */
export async function load(
  profileId = DEFAULT_PROFILE_ID,
  options: { shared?: boolean } = {},
): Promise<JobRecord[]> {
  const db = database();
  const profile = assertProfileInDb(db, profileId);
  return db
    .prepare(`${SELECT_FOR_PROFILE} ORDER BY j.rowid`)
    .all(profileId, profileId)
    .map((row) => toJob(row, !options.shared))
    .filter((job) => isVisibleToProfile(job, profile));
}

export async function get(id: string, profileId = DEFAULT_PROFILE_ID): Promise<JobRecord | undefined> {
  const db = database();
  const profile = assertProfileInDb(db, profileId);
  const row = db
    .prepare(`${SELECT_FOR_PROFILE} AND j.id = ?`)
    .get(profileId, profileId, id);
  if (!row) return undefined;
  const job = toJob(row);
  return isVisibleToProfile(job, profile) ? job : undefined;
}

export async function query(
  filter: { status?: Status } = {},
  profileId = DEFAULT_PROFILE_ID,
): Promise<JobRecord[]> {
  const db = database();
  const profile = assertProfileInDb(db, profileId);
  if (!filter.status) return load(profileId);
  return db
    .prepare(`${SELECT_FOR_PROFILE} AND COALESCE(a.status, 'NEW') = ? ORDER BY j.rowid`)
    .all(profileId, profileId, filter.status)
    .map((row) => toJob(row))
    .filter((job) => isVisibleToProfile(job, profile));
}

export async function update(
  id: string,
  patch: Partial<JobRecord>,
  profileId = DEFAULT_PROFILE_ID,
): Promise<JobRecord> {
  const db = database();
  const profile = assertProfileInDb(db, profileId);
  return transaction(db, () => {
    const row = db
      .prepare(
        `SELECT j.data AS job_data, a.status AS app_status, a.data AS app_data
         FROM jobs j
         LEFT JOIN applications a ON a.job_id = j.id AND a.profile_id = ?
         WHERE j.id = ?`,
      )
      .get(profileId, id);
    if (!row) throw new Error(`No job with id "${id}"`);

    const existing = mergeJobRecord(
      row.job_data as string,
      (row.app_status as string | null) ?? null,
      (row.app_data as string | null) ?? null,
    );
    if (!isVisibleToProfile(existing, profile)) throw new Error(`No job with id "${id}"`);

    const coreBase = JSON.parse(row.job_data as string) as Record<string, unknown>;
    const appBase = row.app_data ? (JSON.parse(row.app_data as string) as Record<string, unknown>) : {};
    const nextCore: Record<string, unknown> = { ...coreBase };
    const nextTracking: Record<string, unknown> = { ...appBase };

    // On shared jobs (not owned exclusively by this profile), keep contactEmail and other edits
    // scoped to this profile's `applications` row so one profile never surprises another.
    const shared = existing.ownerProfileId !== profileId;
    const edits = { ...(appBase.edits as Record<string, unknown> | undefined) };
    const effectivePatch: Record<string, unknown> = { ...patch };
    const shownEmail = enrichContactEmail(existing).contactEmail;
    if (shared && "contactEmail" in effectivePatch && effectivePatch.contactEmail === shownEmail) {
      delete effectivePatch.contactEmail; // Unchanged: a caller that saves the whole record back edits nothing.
    }
    if ("contactEmail" in effectivePatch && shared) {
      const rawEmail = effectivePatch.contactEmail;
      effectivePatch.contactEmailOverride =
        typeof rawEmail === "string" ? rawEmail.trim() : "";
      delete effectivePatch.contactEmail;
    } else if ("contactEmail" in effectivePatch) {
      effectivePatch.contactEmailOverride = undefined;
    }

    let touchesJob = false;
    let touchesTracking = !row.app_data;
    for (const [key, value] of Object.entries(effectivePatch)) {
      if (key === "id" || key === "ownerProfileId") continue;
      if (shared && EDITABLE_FIELD_SET.has(key)) {
        // Back to what everyone sees: nothing to keep, and later corrections to the job show again.
        if (value === coreBase[key] || (!value && !coreBase[key])) delete edits[key];
        else edits[key] = value ?? null;
        touchesTracking = true;
      } else if (TRACKING_FIELD_SET.has(key)) {
        touchesTracking = true;
        if (value === undefined) delete nextTracking[key];
        else nextTracking[key] = value;
      } else {
        touchesJob = true;
        if (value === undefined) delete nextCore[key];
        else nextCore[key] = value;
      }
    }

    if (Object.keys(edits).length > 0) nextTracking.edits = edits;
    else delete nextTracking.edits;

    nextCore.id = existing.id;
    if (existing.ownerProfileId === undefined) delete nextCore.ownerProfileId;
    else nextCore.ownerProfileId = existing.ownerProfileId;

    if (touchesJob) putJobCore(db, nextCore);
    if (touchesTracking) putApplication(db, profileId, existing.id, nextTracking);

    return enrichContactEmail(
      mergeJobRecord(
        JSON.stringify(nextCore),
        typeof nextTracking.status === "string" ? nextTracking.status : (row.app_status as string | null) ?? null,
        JSON.stringify(nextTracking),
      ),
    );
  });
}

function isOnlyDefaultProfile(db: DatabaseSync): boolean {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS total, SUM(CASE WHEN id = ? THEN 1 ELSE 0 END) AS has_default FROM profiles",
    )
    .get(DEFAULT_PROFILE_ID);
  return row?.total === 1 && row?.has_default === 1;
}

function allProfilesHideJob(db: DatabaseSync, jobId: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS ok
       WHERE EXISTS (SELECT 1 FROM profiles)
         AND NOT EXISTS (
           SELECT 1 FROM profiles p
           WHERE NOT EXISTS (
             SELECT 1 FROM hidden_jobs h WHERE h.profile_id = p.id AND h.job_id = ?
           )
         )`,
    )
    .get(jobId);
  return Boolean(row);
}

/**
 * Hides records for a profile. Needed because a bad parse (a mis-detected layout,
 * say) can put junk in the store, and ingest only ever adds or merges.
 *
 * Ids are remembered by default per profile in `hidden_jobs`: fetching runs every
 * day and finds the same openings again, and a removed job must not come back.
 * The shared `jobs` row (and drafts) are only removed when every profile in
 * `profiles` has it in `hidden_jobs` (or, when `me` is the only profile and
 * `remember` is false, immediately as before).
 */
export async function remove(
  ids: string[],
  options: { remember?: boolean } = {},
  profileId = DEFAULT_PROFILE_ID,
): Promise<number> {
  const db = database();
  const profile = assertProfileInDb(db, profileId);
  const { removed, droppedJobIds, profileIds } = transaction(db, () => {
    const onlyDefault = profileId === DEFAULT_PROFILE_ID && isOnlyDefaultProfile(db);
    const allProfileIds = db.prepare("SELECT id FROM profiles").all().map((row) => row.id as string);
    let count = 0;
    const dropped: string[] = [];
    for (const id of new Set(ids)) {
      const existingRow = db.prepare("SELECT data FROM jobs WHERE id = ?").get(id);
      const exists = Boolean(existingRow);
      const existingData = existingRow ? (JSON.parse(existingRow.data as string) as Partial<JobRecord>) : undefined;
      // Never delete or hide a record owned by a different profile.
      if (existingData?.ownerProfileId && existingData.ownerProfileId !== profileId) continue;
      if (existingData && !isVisibleToProfile(existingData, profile)) continue;

      const hiddenAlready = Boolean(
        db.prepare("SELECT 1 FROM hidden_jobs WHERE profile_id = ? AND job_id = ?").get(profileId, id),
      );
      if (exists && !hiddenAlready) count++;

      db.prepare("DELETE FROM applications WHERE profile_id = ? AND job_id = ?").run(profileId, id);
      // Explicit removal overrides any earlier removeBySource marker so it stays hidden.
      db.prepare("DELETE FROM removed_sources WHERE profile_id = ? AND job_id = ?").run(profileId, id);
      // An owned job from an alert or import is found again by the next fetch, so it is remembered too.
      const foundAgain = !existingData?.ownerProfileId || isPersonalSource(existingData.source);
      if (options.remember !== false && foundAgain) {
        db.prepare("INSERT OR IGNORE INTO hidden_jobs (profile_id, job_id) VALUES (?, ?)").run(profileId, id);
      }

      const ownedByThisProfile = existingData?.ownerProfileId === profileId;
      const shouldDrop =
        exists &&
        (ownedByThisProfile || (onlyDefault && options.remember === false) || allProfilesHideJob(db, id));
      if (shouldDrop) {
        // Keep hidden_jobs/removed_sources for shared jobs so future fetches do not resurrect them.
        if (ownedByThisProfile && !foundAgain) {
          db.prepare("DELETE FROM hidden_jobs WHERE profile_id = ? AND job_id = ?").run(profileId, id);
        }
        db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
        dropped.push(id);
      }
    }
    return { removed: count, droppedJobIds: dropped, profileIds: allProfileIds };
  });
  if (droppedJobIds.length > 0) await discardDrafts(droppedJobIds, profileIds);
  return removed;
}

/**
 * Deletes the generated files for removed jobs. Without this, out/<id>/ was left
 * behind forever — the store shrank but the directory kept growing, and orphaned
 * drafts for re-added ids would silently resurface as "already drafted".
 */
export async function discardDrafts(ids: string[], profileIds: string[] = [DEFAULT_PROFILE_ID]): Promise<void> {
  const tasks: Promise<void>[] = [];
  for (const profileId of profileIds) {
    for (const id of ids) {
      tasks.push(rm(jobOutDir(id, profileId), { recursive: true, force: true }).catch(() => {}));
    }
  }
  await Promise.all(tasks);
}

/**
 * Removes every record from one ingest batch for a profile, e.g. to redo a bad paste.
 * When `me` is the only profile, jobs are dropped without hiding them so the batch
 * can be re-ingested. With multiple profiles, each job is hidden for `profileId` and
 * recorded in `removed_sources` so re-ingesting the same batch by the same profile
 * unhides it without disturbing other profiles or manually deleted jobs.
 */
export async function removeBySource(
  source: string,
  profileId = DEFAULT_PROFILE_ID,
): Promise<number> {
  const db = database();
  const profile = assertProfileInDb(db, profileId);
  const { count, dropped, profileIds } = transaction(db, () => {
    const rows = db
      .prepare("SELECT id, data FROM jobs WHERE source = ?")
      .all(source)
      .map((row) => ({
        id: row.id as string,
        data: JSON.parse(row.data as string) as Partial<JobRecord>,
      }))
      .filter((row) => isVisibleToProfile(row.data, profile));
    const ids = rows.map((row) => row.id);
    const deleteApp = db.prepare("DELETE FROM applications WHERE profile_id = ? AND job_id = ?");
    const deleteRemovedSource = db.prepare("DELETE FROM removed_sources WHERE profile_id = ? AND job_id = ?");
    const onlyDefault = profileId === DEFAULT_PROFILE_ID && isOnlyDefaultProfile(db);
    const allProfileIds = db.prepare("SELECT id FROM profiles").all().map((row) => row.id as string);

    if (onlyDefault) {
      const deleteHidden = db.prepare("DELETE FROM hidden_jobs WHERE profile_id = ? AND job_id = ?");
      const deleteJob = db.prepare("DELETE FROM jobs WHERE id = ?");
      for (const id of ids) {
        deleteApp.run(profileId, id);
        deleteHidden.run(profileId, id);
        deleteRemovedSource.run(profileId, id);
        deleteJob.run(id);
      }
      return { count: ids.length, dropped: ids, profileIds: allProfileIds };
    }

    const isHidden = db.prepare("SELECT 1 FROM hidden_jobs WHERE profile_id = ? AND job_id = ?");
    const insertHidden = db.prepare("INSERT OR IGNORE INTO hidden_jobs (profile_id, job_id) VALUES (?, ?)");
    const insertRemovedSource = db.prepare(
      "INSERT OR REPLACE INTO removed_sources (profile_id, job_id, source) VALUES (?, ?, ?)",
    );
    const hasApp = db.prepare("SELECT 1 FROM applications WHERE job_id = ? LIMIT 1");
    const deleteJob = db.prepare("DELETE FROM jobs WHERE id = ?");

    let removed = 0;
    const droppedJobIds: string[] = [];
    for (const row of rows) {
      const id = row.id;
      const ownedByThisProfile = row.data.ownerProfileId === profileId;
      if (!isHidden.get(profileId, id)) {
        removed++;
        if (!ownedByThisProfile) insertRemovedSource.run(profileId, id, source);
      }
      deleteApp.run(profileId, id);
      if (!ownedByThisProfile) insertHidden.run(profileId, id);

      if (ownedByThisProfile || (!hasApp.get(id) && allProfilesHideJob(db, id))) {
        deleteJob.run(id);
        droppedJobIds.push(id);
      }
    }
    return { count: removed, dropped: droppedJobIds, profileIds: allProfileIds };
  });
  if (dropped.length > 0) await discardDrafts(dropped, profileIds);
  return count;
}

export interface UpsertResult {
  added: number;
  updated: number;
}

/**
 * Merge incoming records into the store. Re-ingest is idempotent: an existing
 * record keeps its tracking state and only gains newly-known fields —
 * a second ingest of the same list never resets progress.
 *
 * Jobs previously cleared with `removeBySource` for this same profile and source
 * are unhidden on re-ingest; jobs explicitly deleted via `remove` stay hidden
 * unless `evenIfDeleted` is true.
 */
export async function upsertMany(
  incoming: JobRecord[],
  options: { evenIfDeleted?: boolean } = {},
  profileId = DEFAULT_PROFILE_ID,
): Promise<UpsertResult> {
  const db = database();
  const profile = assertProfileInDb(db, profileId);
  for (const record of incoming) {
    if (record.ownerProfileId && record.ownerProfileId !== profileId) {
      throw new ProfileError(`Cannot write record owned by profile "${record.ownerProfileId}" as "${profileId}"`, 403);
    }
  }
  return transaction(db, () => {
    const byId = new Map(
      db.prepare("SELECT id, data FROM jobs").all().map((row) => [
        row.id as string,
        JSON.parse(row.data as string) as Record<string, unknown>,
      ]),
    );

    const canTouchExisting = (id: string): boolean => {
      const existing = byId.get(id);
      if (!existing) return true;
      return isVisibleToProfile(
        existing as Partial<Pick<JobRecord, "kind" | "ownerProfileId" | "role" | "notes" | "raw">>,
        profile,
      );
    };

    const unhiddenIds = new Set<string>();
    const unhide = db.prepare("DELETE FROM hidden_jobs WHERE profile_id = ? AND job_id = ?");
    const clearRemovedSource = db.prepare("DELETE FROM removed_sources WHERE profile_id = ? AND job_id = ?");

    if (options.evenIfDeleted) {
      // Added by hand: you want it back for this profile, so it is no longer hidden.
      const undelete = db.prepare("DELETE FROM deleted_jobs WHERE id = ?");
      for (const record of incoming) {
        if (!canTouchExisting(record.id)) continue;
        unhide.run(profileId, record.id);
        clearRemovedSource.run(profileId, record.id);
        undelete.run(record.id);
      }
    } else {
      const deleted = new Set(
        db.prepare("SELECT id FROM deleted_jobs").all().map((row) => row.id as string),
      );
      const gone = new Set(
        db.prepare("SELECT job_id FROM hidden_jobs WHERE profile_id = ?").all(profileId).map((row) => row.job_id as string),
      );
      const removedBySource = new Map(
        db
          .prepare("SELECT job_id, source FROM removed_sources WHERE profile_id = ?")
          .all(profileId)
          .map((row) => [row.job_id as string, row.source as string]),
      );
      incoming = incoming.filter((record) => {
        if (deleted.has(record.id)) return false;
        if (!gone.has(record.id)) return true;
        if (record.source && removedBySource.get(record.id) === record.source && canTouchExisting(record.id)) {
          unhide.run(profileId, record.id);
          clearRemovedSource.run(profileId, record.id);
          unhiddenIds.add(record.id);
          return true;
        }
        return false;
      });
    }

    let added = 0;
    let updated = 0;

    for (const record of incoming) {
      const { job: incomingCore, tracking: incomingTracking } = splitJobRecord(
        JSON.parse(JSON.stringify(record)) as Record<string, unknown>,
      );
      const existing = byId.get(record.id);
      if (!existing) {
        byId.set(record.id, incomingCore);
        putJobCore(db, incomingCore);
        putApplication(db, profileId, record.id, incomingTracking);
        added++;
        continue;
      }

      // Never merge into, modify, or attach an application row to a record invisible to this profile.
      if (
        !isVisibleToProfile(
          existing as Partial<Pick<JobRecord, "kind" | "ownerProfileId" | "role" | "notes" | "raw">>,
          profile,
        )
      ) {
        continue;
      }

      const { merged, changed } = mergeJobCore(existing, incomingCore);
      if (changed) {
        putJobCore(db, merged);
      }
      if (unhiddenIds.has(record.id)) {
        putApplication(db, profileId, record.id, incomingTracking);
        added++;
      } else if (changed) {
        updated++;
      }
      byId.set(record.id, merged);
    }

    return { added, updated };
  });
}
