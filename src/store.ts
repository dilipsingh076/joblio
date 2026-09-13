import { readFile, rm } from "node:fs/promises";
import { withFileLock, writeJsonAtomic } from "./atomic.js";
import { JOBS_FILE, jobOutDir } from "./paths.js";
import type { JobRecord, Status } from "./types.js";

/**
 * The only module that touches data/jobs.json. Writes go to a temp file and
 * then rename(), so an interrupted run can never leave a half-written store.
 */

export async function load(): Promise<JobRecord[]> {
  try {
    const text = await readFile(JOBS_FILE, "utf8");
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) {
      throw new Error(`${JOBS_FILE} does not contain a JSON array`);
    }
    return parsed as JobRecord[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function save(jobs: JobRecord[]): Promise<void> {
  await writeJsonAtomic(JOBS_FILE, jobs);
}

/**
 * Runs a read-modify-write with exclusive access to the store.
 *
 * Every mutation goes through this. Without it, two concurrent edits each read
 * the whole array before either wrote, and the second write erased the first —
 * measured at one surviving edit out of eight.
 */
function mutate<T>(task: () => Promise<T>): Promise<T> {
  return withFileLock(JOBS_FILE, task);
}

export async function get(id: string): Promise<JobRecord | undefined> {
  return (await load()).find((job) => job.id === id);
}

export async function query(filter: { status?: Status } = {}): Promise<JobRecord[]> {
  const jobs = await load();
  if (!filter.status) return jobs;
  return jobs.filter((job) => job.status === filter.status);
}

export async function update(id: string, patch: Partial<JobRecord>): Promise<JobRecord> {
  return mutate(async () => {
    const jobs = await load();
    const index = jobs.findIndex((job) => job.id === id);
    if (index === -1) throw new Error(`No job with id "${id}"`);
    const existing = jobs[index]!;
    const updated: JobRecord = { ...existing, ...patch, id: existing.id };
    jobs[index] = updated;
    await save(jobs);
    return updated;
  });
}

/**
 * Removes records. Needed because a bad parse (a mis-detected layout, say) can
 * put junk in the store, and ingest only ever adds or merges — without this the
 * only fix is hand-editing the JSON.
 */
export async function remove(ids: string[]): Promise<number> {
  return mutate(async () => {
    const wanted = new Set(ids);
    const jobs = await load();
    const kept = jobs.filter((job) => !wanted.has(job.id));
    const removed = jobs.length - kept.length;
    if (removed > 0) {
      await save(kept);
      await discardDrafts(ids);
    }
    return removed;
  });
}

/**
 * Deletes the generated files for removed jobs. Without this, out/<id>/ was left
 * behind forever — the store shrank but the directory kept growing, and orphaned
 * drafts for re-added ids would silently resurface as "already drafted".
 */
async function discardDrafts(ids: string[]): Promise<void> {
  await Promise.all(
    ids.map((id) => rm(jobOutDir(id), { recursive: true, force: true }).catch(() => {})),
  );
}

/** Removes every record from one ingest batch, e.g. to redo a bad paste. */
export async function removeBySource(source: string): Promise<number> {
  return mutate(async () => {
    const jobs = await load();
    const kept = jobs.filter((job) => job.source !== source);
    const dropped = jobs.filter((job) => job.source === source).map((job) => job.id);
    if (dropped.length > 0) {
      await save(kept);
      await discardDrafts(dropped);
    }
    return dropped.length;
  });
}

export interface UpsertResult {
  added: number;
  updated: number;
}

/**
 * Merge incoming records into the store. Re-ingest is idempotent: an existing
 * record keeps its status/sentAt/lastError and only gains newly-known fields —
 * a second ingest of the same list never resets progress.
 */
export async function upsertMany(incoming: JobRecord[]): Promise<UpsertResult> {
  return mutate(() => upsertLocked(incoming));
}

async function upsertLocked(incoming: JobRecord[]): Promise<UpsertResult> {
  const jobs = await load();
  const byId = new Map(jobs.map((job) => [job.id, job]));
  let added = 0;
  let updated = 0;

  for (const record of incoming) {
    const existing = byId.get(record.id);
    if (!existing) {
      byId.set(record.id, record);
      added++;
      continue;
    }

    const merged: JobRecord = { ...existing };
    let changed = false;
    for (const [key, value] of Object.entries(record) as [keyof JobRecord, unknown][]) {
      // Never let an ingest clobber tracking state or overwrite known fields.
      if (key === "status" || key === "sentAt" || key === "lastError" || key === "addedAt") {
        continue;
      }
      if (value === undefined || value === "") continue;
      if (merged[key] === undefined || merged[key] === "") {
        (merged as unknown as Record<string, unknown>)[key] = value;
        changed = true;
      }
    }
    if (changed) updated++;
    byId.set(record.id, merged);
  }

  await save([...byId.values()]);
  return { added, updated };
}
