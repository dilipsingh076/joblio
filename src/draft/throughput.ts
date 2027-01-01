import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_PROFILE_ID } from "../db.js";
import { dataDirFor } from "../paths.js";
import { writeJsonAtomic } from "../atomic.js";
import { DEFAULT_MODEL, estimateSeconds, type DraftField } from "./ollama.js";

/**
 * How long a letter really takes on this machine.
 *
 * ── Why a measurement and not a constant ──────────────────────────────────────
 *
 * The ETA used to come from `estimateSeconds`: a token count divided by a hard-coded 34 tokens/second
 * for a small model. On this machine a draft takes about 30 seconds, not 7 — so "Write all 78 · 9m"
 * described a run that takes closer to forty minutes.
 *
 * Two things the constant cannot know. Tokens per second depends on the machine, the model and what
 * else is running; and a short draft is rejected and regenerated, so one letter can cost two or three
 * generations. Both are invisible to arithmetic and obvious from a stopwatch.
 *
 * So every completed draft is timed and the median of the recent ones is the estimate. The median
 * rather than the mean because a single retry storm should not move it much, and a warm-up draft on a
 * cold model should not either.
 */

const speedFile = (profileId = DEFAULT_PROFILE_ID): string =>
  join(dataDirFor(profileId), "draft-speed.json");

/** Enough to be stable, few enough to follow a change of model within one run. */
const KEEP = 20;
const MIN_SAMPLES = 3;

/**
 * Bounds on what counts as a sample.
 *
 * A sub-second "draft" is a cached result rather than a generation, and anything past ten minutes is a
 * machine that went to sleep mid-run. Neither says anything about throughput.
 */
const FLOOR_SECONDS = 1;
const CEILING_SECONDS = 600;

/**
 * A timing is only meaningful next to the model that produced it.
 *
 * Bare numbers meant that switching qwen2.5:3b for a 7b kept up to twenty timings from the old one,
 * so the ETA stayed confidently wrong until they aged out — exactly when a changed model makes the
 * estimate matter most.
 */
interface Sample {
  seconds: number;
  model: string;
}

const caches = new Map<string, Sample[]>();

async function load(profileId = DEFAULT_PROFILE_ID): Promise<Sample[]> {
  const file = speedFile(profileId);
  const existing = caches.get(file);
  if (existing) return existing;
  let samples: Sample[];
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as { samples?: unknown };
    samples = Array.isArray(parsed.samples)
      ? parsed.samples.flatMap((entry): Sample[] => {
          // Readable either way, so a file written before models were recorded still counts for
          // whatever model is loaded now rather than being thrown away.
          if (typeof entry === "number" && Number.isFinite(entry)) {
            return [{ seconds: entry, model: DEFAULT_MODEL }];
          }
          if (entry !== null && typeof entry === "object") {
            const { seconds, model } = entry as { seconds?: unknown; model?: unknown };
            if (typeof seconds === "number" && Number.isFinite(seconds)) {
              return [{ seconds, model: typeof model === "string" ? model : DEFAULT_MODEL }];
            }
          }
          return [];
        })
      : [];
  } catch {
    // No file yet, or an unreadable one. An estimate that starts from scratch is not an error.
    samples = [];
  }
  caches.set(file, samples);
  return samples;
}

/** Records one finished draft. Never throws: a failed write must not fail the run it measured. */
export async function recordDraftSeconds(
  seconds: number,
  profileId = DEFAULT_PROFILE_ID,
): Promise<void> {
  if (!Number.isFinite(seconds) || seconds < FLOOR_SECONDS || seconds > CEILING_SECONDS) return;
  try {
    const file = speedFile(profileId);
    const samples = [...(await load(profileId)), { seconds, model: DEFAULT_MODEL }].slice(-KEEP);
    caches.set(file, samples);
    await writeJsonAtomic(file, { samples });
  } catch {
    // Measuring is a convenience; drafting is the job.
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

/** The measured figure, or undefined until enough drafts have been timed to mean anything. */
export async function measuredSecondsPerDraft(
  profileId = DEFAULT_PROFILE_ID,
): Promise<number | undefined> {
  // Only this model's timings: another model's are a measurement of something else.
  const mine = (await load(profileId)).filter((sample) => sample.model === DEFAULT_MODEL);
  if (mine.length < MIN_SAMPLES) return undefined;
  return Math.round(median(mine.map((sample) => sample.seconds)));
}

/**
 * What to tell the user one letter will take.
 *
 * Falls back to the token arithmetic until this machine has been measured, so a fresh clone still
 * shows something rather than nothing.
 */
export async function secondsPerDraft(
  fields: DraftField[],
  profileId = DEFAULT_PROFILE_ID,
): Promise<number> {
  return (await measuredSecondsPerDraft(profileId)) ?? estimateSeconds(fields);
}
