import { isHosted } from "../auth.js";
import { enrichInBackground } from "../company-enrich.js";
import { database, putJobCore, splitJobRecord, transaction } from "../db.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadProfile } from "../profile.js";
import { fetchSources } from "./registry.js";
import { upsertMany } from "../store.js";
import { inferJobKind, type JobRecord } from "../types.js";
import { dataDir } from "../paths.js";
import { writeJsonAtomic } from "../atomic.js";
import { loadPreferences } from "../preferences.js";

export interface AutoFetchState {
  enabled: boolean;
  /** 0: once a day at `fetchAt`. Otherwise every N hours (set AUTO_FETCH_HOURS). */
  intervalHours: number;
  /** Daily fetch time, HH:MM local, from your preferences. */
  fetchAt: string;
  running: boolean;
  lastRunAt: string | null;
  lastAdded: number;
  lastUpdated: number;
  lastSkippedOffField: number;
  lastError: string | null;
  nextRunAt: string | null;
  totalRuns: number;
}

/** Daily by default: new openings appear once a day on most boards, and once is enough to review. */
const DEFAULT_INTERVAL_HOURS = 0;
const STATE_FILE = () => join(dataDir(), "autofetch.json");

const state: AutoFetchState = {
  enabled: process.env.AUTO_FETCH !== "0",
  intervalHours: Number(process.env.AUTO_FETCH_HOURS || DEFAULT_INTERVAL_HOURS),
  fetchAt: "09:00",
  running: false,
  lastRunAt: null,
  lastAdded: 0,
  lastUpdated: 0,
  lastSkippedOffField: 0,
  lastError: null,
  nextRunAt: null,
  totalRuns: 0,
};

let timer: NodeJS.Timeout | null = null;

export function getAutoFetchState(): AutoFetchState {
  return { ...state };
}

export function updateAutoFetchConfig(patch: {
  enabled?: boolean;
  intervalHours?: number;
  fetchAt?: string;
}): AutoFetchState {
  if (typeof patch.enabled === "boolean") {
    state.enabled = patch.enabled;
  }
  if (typeof patch.intervalHours === "number" && (patch.intervalHours === 0 || patch.intervalHours >= 1)) {
    state.intervalHours = patch.intervalHours;
  }
  if (typeof patch.fetchAt === "string" && /^\d{2}:\d{2}$/.test(patch.fetchAt)) {
    state.fetchAt = patch.fetchAt;
  }
  scheduleNextRun();
  return getAutoFetchState();
}

/** Today's (or tomorrow's) fetch time, local clock. */
function dailySlot(after: Date): Date {
  const [h, m] = state.fetchAt.split(":").map(Number);
  const slot = new Date(after);
  slot.setHours(h ?? 9, m ?? 0, 0, 0);
  if (slot <= after) slot.setDate(slot.getDate() + 1);
  return slot;
}

/** The most recent fetch time that has already passed. */
function lastSlot(now: Date): Date {
  const next = dailySlot(now);
  next.setDate(next.getDate() - 1);
  return next;
}

/** When the next run is due. A missed slot (the laptop was asleep at 09:00) runs soon after start. */
function nextRunDate(now = new Date()): Date {
  if (state.intervalHours > 0) {
    const last = state.lastRunAt ? Date.parse(state.lastRunAt) : 0;
    return new Date(Math.max(now.getTime() + 30_000, last + state.intervalHours * 3600_000));
  }
  const ranSinceSlot = state.lastRunAt && Date.parse(state.lastRunAt) >= lastSlot(now).getTime();
  return ranSinceSlot ? dailySlot(now) : new Date(now.getTime() + 30_000);
}

async function loadSavedState(): Promise<void> {
  const saved = await readFile(STATE_FILE(), "utf8")
    .then((raw) => JSON.parse(raw) as Partial<AutoFetchState>)
    .catch(() => undefined);
  if (saved?.lastRunAt) state.lastRunAt = saved.lastRunAt;
  if (typeof saved?.lastAdded === "number") state.lastAdded = saved.lastAdded;
  if (typeof saved?.lastSkippedOffField === "number") state.lastSkippedOffField = saved.lastSkippedOffField;
  if (typeof saved?.totalRuns === "number") state.totalRuns = saved.totalRuns;
  const prefs = isHosted() ? undefined : await loadPreferences().catch(() => undefined);
  if (prefs?.fetchAt) state.fetchAt = prefs.fetchAt;
}

async function saveState(): Promise<void> {
  await writeJsonAtomic(STATE_FILE(), {
    lastRunAt: state.lastRunAt,
    lastAdded: state.lastAdded,
    lastSkippedOffField: state.lastSkippedOffField,
    totalRuns: state.totalRuns,
  }).catch(() => undefined);
}

function scheduleNextRun(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }

  if (!state.enabled) {
    state.nextRunAt = null;
    return;
  }

  const next = nextRunDate();
  // setTimeout tops out near 24.8 days; a day is well inside that.
  const delayMs = Math.max(1000, next.getTime() - Date.now());
  state.nextRunAt = next.toISOString();

  timer = setTimeout(async () => {
    try {
      await runAutoFetch();
    } catch {
      // Handled inside runAutoFetch
    } finally {
      scheduleNextRun();
    }
  }, delayMs);

  timer.unref();
}

/**
 * Executes a single automated fetch cycle across all registered sources.
 * Deduplicates against existing records and persists new leads with timestamps.
 */
export async function runAutoFetch(): Promise<{
  added: number;
  updated: number;
  totalFound: number;
  skippedOffField: number;
}> {
  if (state.running) {
    throw new Error("Auto-fetch cycle is already in progress");
  }

  state.running = true;
  state.lastError = null;

  try {
    const profile = isHosted() ? undefined : await loadProfile();
    const result = await fetchSources([], {
      cv: profile?.cv || undefined,
      emailOnly: false,
      freshOnly: true,
      limit: 300,
    });

    const skippedOffField = result.skippedOffField;
    const savable = result.listings.filter((l) => !l.unrelated && l.relevance?.relevant !== false);
    const records: JobRecord[] = savable.map((l) => {
      const notes = [l.remote ? "remote" : "", `via ${l.sourceName}: ${l.sourceUrl}`]
        .filter(Boolean)
        .join("; ");
      const raw = (l.excerpt || l.role).slice(0, 4000);
      return {
        id: l.id,
        kind: inferJobKind({ role: l.role, notes, text: l.excerpt }),
        company: l.company,
        role: l.role,
        contactEmail: l.contactEmail,
        location: l.location,
        applyUrl: l.applyUrl,
        sourceUrl: l.sourceUrl,
        notes,
        raw,
        source: l.sourceKey,
        status: "NEW",
        addedAt: new Date().toISOString(),
      };
    });

    const saved = isHosted() ? upsertGlobalJobs(records) : await upsertMany(records);
    if (saved.added > 0) enrichInBackground();

    state.lastRunAt = new Date().toISOString();
    state.lastAdded = saved.added;
    state.lastUpdated = saved.updated;
    state.lastSkippedOffField = skippedOffField;
    state.totalRuns += 1;
    await saveState();

    console.log(
      `[AutoFetch] Completed cycle: ${saved.added} new leads added, ${saved.updated} updated (${savable.length} valid, ${skippedOffField} off-field skipped).`,
    );

    return { added: saved.added, updated: saved.updated, totalFound: savable.length, skippedOffField };
  } catch (err) {
    const message = (err as Error).message || String(err);
    state.lastError = message;
    console.error(`[AutoFetch] Cycle failed: ${message}`);
    throw err;
  } finally {
    state.running = false;
  }
}

/**
 * Writes public job listings into the shared `jobs` table in hosted mode
 * without reading any user's CV/preferences or attaching `applications` rows.
 */
function upsertGlobalJobs(records: JobRecord[]): { added: number; updated: number } {
  const db = database();
  return transaction(db, () => {
    const deleted = new Set(
      db.prepare("SELECT id FROM deleted_jobs").all().map((row) => row.id as string),
    );
    const byId = new Map(
      db.prepare("SELECT id, data FROM jobs").all().map((row) => [
        row.id as string,
        JSON.parse(row.data as string) as Record<string, unknown>,
      ]),
    );
    let added = 0;
    let updated = 0;
    for (const record of records) {
      if (deleted.has(record.id)) continue;
      const { job: incomingCore } = splitJobRecord(
        JSON.parse(JSON.stringify(record)) as Record<string, unknown>,
      );
      const existing = byId.get(record.id);
      if (!existing) {
        putJobCore(db, incomingCore);
        byId.set(record.id, incomingCore);
        added++;
        continue;
      }
      if (existing.ownerProfileId) continue;
      const merged: Record<string, unknown> = { ...existing };
      let changed = false;
      for (const [key, value] of Object.entries(incomingCore)) {
        if (key === "addedAt" || key === "ownerProfileId") continue;
        if (value === undefined || value === "") continue;
        if (merged[key] === undefined || merged[key] === "") {
          merged[key] = value;
          changed = true;
        }
      }
      if (changed) {
        putJobCore(db, merged);
        byId.set(record.id, merged);
        updated++;
      }
    }
    return { added, updated };
  });
}

/**
 * Starts the scheduler on server start. Runs once a day at your fetch time; if today's run was
 * missed (the computer was off), it runs 30 seconds after start. Restarting does not fetch again.
 */
export function startAutoFetchScheduler(): void {
  if (timer) return;
  void loadSavedState().then(() => {
    if (!timer) scheduleNextRun();
  });
}

export function stopAutoFetchScheduler(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  state.nextRunAt = null;
}
