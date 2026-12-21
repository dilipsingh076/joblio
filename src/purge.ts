import type { DatabaseSync } from "node:sqlite";
import { runningBatch } from "./batch.js";
import { database, transaction } from "./db.js";
import { discardDrafts } from "./store.js";

export const STALE_UNAPPLIED_DAYS = 60;
export const MAX_JOB_AGE_DAYS = 120;
const DAY_MS = 86_400_000;
const APPLIED_STATUSES = new Set(["SENT", "REPLIED", "REJECTED", "GHOSTED"]);

export interface PurgeApplicationState {
  status?: string | null;
  sentAt?: string | null;
  whatsappSentAt?: string | null;
  appliedVia?: string | null;
  sentFrom?: string | null;
  followUpSentAt?: string | null;
  repliedAt?: string | null;
  replyAt?: string | null;
}

export interface PurgeJobInput {
  id: string;
  addedAt?: string | null;
  applications: PurgeApplicationState[];
}

export type PurgeReason = "older_than_120_days" | "older_than_60_days_unapplied";

export interface PurgePlanItem {
  id: string;
  reason: PurgeReason;
}

export interface PurgePlan {
  toDelete: PurgePlanItem[];
  kept: number;
}

export interface PurgeOptions {
  now?: number;
  env?: NodeJS.ProcessEnv;
  isBatchRunning?: () => boolean;
}

export interface PurgeResult {
  deleted: number;
  deletedOver120: number;
  deletedStale60: number;
  kept: number;
  skipped?: "disabled" | "batch_running";
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function toApplicationState(
  rowStatus: string | null,
  rowSentAt: string | null,
  data: Record<string, unknown>,
): PurgeApplicationState {
  return {
    status: hasText(rowStatus) ? rowStatus : hasText(data.status) ? data.status : null,
    sentAt: hasText(rowSentAt) ? rowSentAt : hasText(data.sentAt) ? data.sentAt : null,
    whatsappSentAt: hasText(data.whatsappSentAt) ? data.whatsappSentAt : null,
    appliedVia: hasText(data.appliedVia) ? data.appliedVia : null,
    sentFrom: hasText(data.sentFrom) ? data.sentFrom : null,
    followUpSentAt: hasText(data.followUpSentAt) ? data.followUpSentAt : null,
    repliedAt: hasText(data.repliedAt) ? data.repliedAt : null,
    replyAt: hasText(data.replyAt) ? data.replyAt : null,
  };
}

function extractAddedAt(jobData: Record<string, unknown>, columnAddedAt: string | null): string | null {
  if ("addedAt" in jobData) {
    return typeof jobData.addedAt === "string" ? jobData.addedAt : null;
  }
  return typeof columnAddedAt === "string" ? columnAddedAt : null;
}

/**
 * True if ANY profile has `sentAt`, or status SENT/REPLIED/REJECTED/GHOSTED
 * together with a recorded send. A draft alone never counts as applied.
 */
export function isJobApplied(applications: readonly PurgeApplicationState[]): boolean {
  return applications.some((app) => {
    if (hasText(app.sentAt)) return true;
    const status = typeof app.status === "string" ? app.status.toUpperCase() : "";
    if (!APPLIED_STATUSES.has(status)) return false;
    return (
      hasText(app.whatsappSentAt) ||
      hasText(app.appliedVia) ||
      hasText(app.sentFrom) ||
      hasText(app.followUpSentAt) ||
      hasText(app.repliedAt) ||
      hasText(app.replyAt)
    );
  });
}

/**
 * Pure deletion decision for one job:
 * - Missing or unparseable `addedAt` -> keep (`null`).
 * - Older than 120 days -> delete regardless of application status.
 * - Older than 60 days and never applied by any profile -> delete.
 */
export function decidePurge(job: PurgeJobInput, nowMs: number): PurgeReason | null {
  if (!hasText(job.addedAt)) return null;
  const addedMs = Date.parse(job.addedAt);
  if (!Number.isFinite(addedMs)) return null;
  const ageMs = nowMs - addedMs;
  if (ageMs > MAX_JOB_AGE_DAYS * DAY_MS) return "older_than_120_days";
  if (ageMs > STALE_UNAPPLIED_DAYS * DAY_MS && !isJobApplied(job.applications)) {
    return "older_than_60_days_unapplied";
  }
  return null;
}

export function planPurge(jobs: readonly PurgeJobInput[], nowMs: number): PurgePlan {
  const toDelete: PurgePlanItem[] = [];
  let kept = 0;
  for (const job of jobs) {
    const reason = decidePurge(job, nowMs);
    if (reason) toDelete.push({ id: job.id, reason });
    else kept++;
  }
  return { toDelete, kept };
}

export function isPurgeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.JOB_PURGE?.trim() !== "0";
}

function readPurgeCandidates(db: DatabaseSync): PurgeJobInput[] {
  const appsByJob = new Map<string, PurgeApplicationState[]>();
  const appRows = db.prepare("SELECT job_id, status, sent_at, data FROM applications").all();
  for (const row of appRows) {
    const jobId = row.job_id as string;
    const data = parseJsonObject(row.data as string | null);
    const state = toApplicationState(
      (row.status as string | null) ?? null,
      (row.sent_at as string | null) ?? null,
      data,
    );
    const list = appsByJob.get(jobId);
    if (list) list.push(state);
    else appsByJob.set(jobId, [state]);
  }

  // Never read legacy jobs.status or jobs.sent_at columns; applications is authoritative (see db.ts).
  const jobRows = db.prepare("SELECT id, added_at, data FROM jobs").all();
  return jobRows.map((row) => {
    const id = row.id as string;
    const data = parseJsonObject(row.data as string | null);
    const apps = appsByJob.get(id);
    const applications = apps && apps.length > 0 ? apps : [toApplicationState(null, null, data)];
    return {
      id,
      addedAt: extractAddedAt(data, (row.added_at as string | null) ?? null),
      applications,
    };
  });
}

/**
 * Deletes old jobs across all profiles inside one transaction, then compacts the
 * database. No backup is kept: the owner wants the space. Never touches send
 * ledgers or suppression data.
 */
export async function runPurge(options: PurgeOptions = {}): Promise<PurgeResult> {
  if (!isPurgeEnabled(options.env)) {
    return { deleted: 0, deletedOver120: 0, deletedStale60: 0, kept: 0, skipped: "disabled" };
  }
  const batchRunning = options.isBatchRunning ?? (() => Boolean(runningBatch()));
  if (batchRunning()) {
    return { deleted: 0, deletedOver120: 0, deletedStale60: 0, kept: 0, skipped: "batch_running" };
  }

  const nowMs = options.now ?? Date.now();
  const db = database();

  const initialPlan = planPurge(readPurgeCandidates(db), nowMs);
  if (initialPlan.toDelete.length === 0) {
    return {
      deleted: 0,
      deletedOver120: 0,
      deletedStale60: 0,
      kept: initialPlan.kept,
    };
  }

  const { deletedIds, deletedOver120, deletedStale60, kept, profileIds } = transaction(db, () => {
    const plan = planPurge(readPurgeCandidates(db), nowMs);
    const allProfileIds = db.prepare("SELECT id FROM profiles").all().map((row) => row.id as string);
    const markDeleted = db.prepare("INSERT OR IGNORE INTO deleted_jobs (id) VALUES (?)");
    const deleteApps = db.prepare("DELETE FROM applications WHERE job_id = ?");
    const deleteHidden = db.prepare("DELETE FROM hidden_jobs WHERE job_id = ?");
    const deleteRemovedSource = db.prepare("DELETE FROM removed_sources WHERE job_id = ?");
    const deleteJob = db.prepare("DELETE FROM jobs WHERE id = ?");

    let over120 = 0;
    let stale60 = 0;
    const ids: string[] = [];
    for (const item of plan.toDelete) {
      markDeleted.run(item.id);
      deleteApps.run(item.id);
      deleteHidden.run(item.id);
      deleteRemovedSource.run(item.id);
      deleteJob.run(item.id);
      ids.push(item.id);
      if (item.reason === "older_than_120_days") over120++;
      else stale60++;
    }

    return {
      deletedIds: ids,
      deletedOver120: over120,
      deletedStale60: stale60,
      kept: plan.kept,
      profileIds: allProfileIds,
    };
  });

  if (deletedIds.length > 0) {
    await discardDrafts(deletedIds, profileIds);
    // Deleted rows stay in the file until it is rewritten.
    db.exec("VACUUM");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  return {
    deleted: deletedIds.length,
    deletedOver120,
    deletedStale60,
    kept,
  };
}
