import { loadProfile } from "../profile.js";
import { fetchSources } from "./registry.js";
import { upsertMany } from "../store.js";
import type { JobRecord } from "../types.js";

export interface AutoFetchState {
  enabled: boolean;
  intervalHours: number;
  running: boolean;
  lastRunAt: string | null;
  lastAdded: number;
  lastUpdated: number;
  lastError: string | null;
  nextRunAt: string | null;
  totalRuns: number;
}

const DEFAULT_INTERVAL_HOURS = 4;

const state: AutoFetchState = {
  enabled: process.env.AUTO_FETCH !== "0",
  intervalHours: Number(process.env.AUTO_FETCH_HOURS || DEFAULT_INTERVAL_HOURS),
  running: false,
  lastRunAt: null,
  lastAdded: 0,
  lastUpdated: 0,
  lastError: null,
  nextRunAt: null,
  totalRuns: 0,
};

let timer: NodeJS.Timeout | null = null;

export function getAutoFetchState(): AutoFetchState {
  return { ...state };
}

export function updateAutoFetchConfig(patch: { enabled?: boolean; intervalHours?: number }): AutoFetchState {
  if (typeof patch.enabled === "boolean") {
    state.enabled = patch.enabled;
  }
  if (typeof patch.intervalHours === "number" && patch.intervalHours >= 1) {
    state.intervalHours = patch.intervalHours;
  }
  scheduleNextRun();
  return getAutoFetchState();
}

function calculateNextRun(): string | null {
  if (!state.enabled) return null;
  const delayMs = state.intervalHours * 3600 * 1000;
  return new Date(Date.now() + delayMs).toISOString();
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

  const delayMs = state.intervalHours * 3600 * 1000;
  state.nextRunAt = new Date(Date.now() + delayMs).toISOString();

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
export async function runAutoFetch(): Promise<{ added: number; updated: number; totalFound: number }> {
  if (state.running) {
    throw new Error("Auto-fetch cycle is already in progress");
  }

  state.running = true;
  state.lastError = null;

  try {
    const profile = await loadProfile();
    const result = await fetchSources([], {
      cv: profile.cv || undefined,
      emailOnly: true,
      freshOnly: true,
      limit: 300,
    });

    const savable = result.listings.filter((l) => !l.unrelated);
    const records: JobRecord[] = savable.map((l) => ({
      id: l.id,
      company: l.company,
      role: l.role,
      contactEmail: l.contactEmail,
      location: l.location,
      applyUrl: l.applyUrl,
      sourceUrl: l.sourceUrl,
      notes: [l.remote ? "remote" : "", `via ${l.sourceName}: ${l.sourceUrl}`]
        .filter(Boolean)
        .join("; "),
      raw: (l.excerpt || l.role).slice(0, 4000),
      source: l.sourceKey,
      status: "NEW",
      addedAt: new Date().toISOString(),
    }));

    const saved = await upsertMany(records);

    state.lastRunAt = new Date().toISOString();
    state.lastAdded = saved.added;
    state.lastUpdated = saved.updated;
    state.totalRuns += 1;

    console.log(
      `[AutoFetch] Completed cycle: ${saved.added} new leads added, ${saved.updated} updated (${savable.length} total valid found).`,
    );

    return { added: saved.added, updated: saved.updated, totalFound: savable.length };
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
 * Initializes the background scheduler on server startup.
 * Waits 30 seconds after server boot before checking if an initial run is needed.
 */
export function startAutoFetchScheduler(): void {
  if (timer) return;

  state.nextRunAt = new Date(Date.now() + 30_000).toISOString();

  // Initial delayed execution
  timer = setTimeout(async () => {
    if (state.enabled) {
      try {
        console.log("[AutoFetch] Running initial background lead discovery...");
        await runAutoFetch();
      } catch (err) {
        console.warn(`[AutoFetch] Initial run notice: ${(err as Error).message}`);
      }
    }
    scheduleNextRun();
  }, 30_000);

  timer.unref();
}

export function stopAutoFetchScheduler(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  state.nextRunAt = null;
}
