import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isHosted } from "./auth.js";
import { writeJsonAtomic } from "./atomic.js";
import { cooldownUntil } from "./batch.js";
import { holdReasons } from "../shared/requirements.js";
import {
  applicationBlock,
  commitReservation,
  dailyLimitReason,
  releaseReservation,
  reserveSend,
} from "./sendguard.js";
import { DEFAULT_PROFILE_ID } from "./db.js";
import { draftJob, readDraft } from "./draft/index.js";
import { rankAll } from "./fit.js";
import * as mail from "./mail.js";
import { defaultMailboxFor } from "./mailboxes.js";
import { dataDirFor } from "./paths.js";
import { listProfiles } from "./profiles.js";
import * as store from "./store.js";
import * as suppression from "./suppression.js";
import type { JobRecord } from "./types.js";

const autopilotFile = (profileId = DEFAULT_PROFILE_ID) =>
  join(dataDirFor(profileId), "autopilot.json");

export interface AutopilotState {
  /** Master toggle for background autopilot */
  enabled: boolean;
  /** Automatically draft tailored pitch for matching newly discovered jobs */
  autoDraft: boolean;
  /** Minimum match/fit score to automatically generate a draft */
  minDraftScore: number;
  /** Automatically send high-confidence applications via SMTP */
  autoSend: boolean;
  /** Minimum match/fit score to automatically send without human review */
  minSendScore: number;
  /** Maximum automated sends per calendar day to protect sender reputation */
  maxDailySends: number;
  /** Number of automated applications sent today */
  todaySends: number;
  /** Date of the daily quota tracker (YYYY-MM-DD) */
  lastResetDate: string;
  /** Timestamp when autopilot last completed a cycle */
  lastRunAt: string | null;
  /** Human-readable description of last action taken */
  lastAction: string | null;
  /** Flag indicating an active cycle is in progress */
  isBusy: boolean;
  /** Count of new jobs awaiting draft */
  queuedDraftsCount: number;
  /** Count of drafted jobs awaiting send */
  queuedSendsCount: number;
}

const DEFAULT_STATE: AutopilotState = {
  enabled: true,
  autoDraft: false, // You choose which jobs to write for; turn on to draft the best matches in the background
  minDraftScore: 70,
  autoSend: false, // Safe default: user has full control to enable auto-send
  minSendScore: 80,
  maxDailySends: 15,
  todaySends: 0,
  lastResetDate: new Date().toISOString().slice(0, 10),
  lastRunAt: null,
  lastAction: null,
  isBusy: false,
  queuedDraftsCount: 0,
  queuedSendsCount: 0,
};

const states = new Map<string, AutopilotState>();
const loadedProfiles = new Set<string>();
let schedulerTimer: NodeJS.Timeout | null = null;

function defaultState(): AutopilotState {
  return {
    ...DEFAULT_STATE,
    lastResetDate: new Date().toISOString().slice(0, 10),
  };
}

async function loadPersistedState(profileId = DEFAULT_PROFILE_ID): Promise<AutopilotState> {
  try {
    const raw = await readFile(autopilotFile(profileId), "utf8");
    const parsed = JSON.parse(raw) as Partial<AutopilotState>;
    return {
      ...defaultState(),
      ...parsed,
      isBusy: false,
    };
  } catch {
    return defaultState();
  }
}

async function ensureState(profileId = DEFAULT_PROFILE_ID): Promise<AutopilotState> {
  let state = states.get(profileId);
  if (!state || !loadedProfiles.has(profileId)) {
    state = await loadPersistedState(profileId);
    states.set(profileId, state);
    loadedProfiles.add(profileId);
  }
  return state;
}

async function persistState(profileId = DEFAULT_PROFILE_ID, state?: AutopilotState): Promise<void> {
  const current = state ?? states.get(profileId);
  if (!current) return;
  await writeJsonAtomic(autopilotFile(profileId), current);
}

function checkDailyReset(state: AutopilotState): boolean {
  const today = new Date().toISOString().slice(0, 10);
  if (state.lastResetDate !== today) {
    state.lastResetDate = today;
    state.todaySends = 0;
    return true;
  }
  return false;
}

/** Get live status and telemetry of the autopilot engine for `profileId`. */
export async function getAutopilotState(profileId = DEFAULT_PROFILE_ID): Promise<AutopilotState> {
  const memoryState = await ensureState(profileId);
  checkDailyReset(memoryState);
  try {
    const jobs = await store.load(profileId);
    const fits = await rankAll(jobs, undefined, profileId);

    let queuedDrafts = 0;
    let queuedSends = 0;

    for (const j of jobs) {
      const score = eligibleScore(fits.get(j.id));
      if (j.status === "NEW" && score >= memoryState.minDraftScore) {
        queuedDrafts++;
      }
      if (
        j.status === "DRAFTED" &&
        Boolean(j.contactEmail) &&
        j.appliedVia !== "link" &&
        score >= memoryState.minSendScore
      ) {
        queuedSends++;
      }
    }

    memoryState.queuedDraftsCount = queuedDrafts;
    memoryState.queuedSendsCount = queuedSends;
  } catch {
    // Keep cached counts if evaluation fails
  }
  return { ...memoryState };
}

/** Update autopilot configuration settings for `profileId`. */
export async function updateAutopilotConfig(
  patch: Partial<AutopilotState>,
  profileId = DEFAULT_PROFILE_ID,
): Promise<AutopilotState> {
  const memoryState = await ensureState(profileId);
  if (typeof patch.enabled === "boolean") memoryState.enabled = patch.enabled;
  if (typeof patch.autoDraft === "boolean") memoryState.autoDraft = patch.autoDraft;
  if (typeof patch.autoSend === "boolean") memoryState.autoSend = patch.autoSend;

  if (typeof patch.minDraftScore === "number" && Number.isFinite(patch.minDraftScore)) {
    memoryState.minDraftScore = Math.max(0, Math.min(100, patch.minDraftScore));
  }
  if (typeof patch.minSendScore === "number" && Number.isFinite(patch.minSendScore)) {
    memoryState.minSendScore = Math.max(0, Math.min(100, patch.minSendScore));
  }
  if (typeof patch.maxDailySends === "number" && Number.isFinite(patch.maxDailySends)) {
    memoryState.maxDailySends = Math.max(1, Math.min(50, patch.maxDailySends));
  }

  await persistState(profileId, memoryState);
  return getAutopilotState(profileId);
}

/** Run an autonomous evaluation, auto-drafting and auto-sending cycle for one profile. */
export async function runAutopilotCycle(profileId = DEFAULT_PROFILE_ID): Promise<{
  drafted: number;
  sent: number;
  state: AutopilotState;
}> {
  const memoryState = await ensureState(profileId);
  if (memoryState.isBusy) {
    return { drafted: 0, sent: 0, state: await getAutopilotState(profileId) };
  }

  memoryState.isBusy = true;
  checkDailyReset(memoryState);
  let drafted = 0;
  let sent = 0;

  try {
    if (!memoryState.enabled) {
      memoryState.lastAction = "Autopilot is paused.";
      return { drafted: 0, sent: 0, state: await getAutopilotState(profileId) };
    }

    const jobs = await store.load(profileId);
    const fits = await rankAll(jobs, undefined, profileId);

    // ──────────────────────────────────────────────────────── Phase 1: Auto-Drafting
    if (memoryState.autoDraft) {
      const draftCandidates: Array<{ job: JobRecord; score: number }> = [];

      for (const j of jobs) {
        if (j.status !== "NEW") continue;
        const score = eligibleScore(fits.get(j.id));
        if (score >= memoryState.minDraftScore) {
          const existingDraft = await readDraft(j.id, profileId);
          if (!existingDraft) {
            draftCandidates.push({ job: j, score });
          }
        }
      }

      draftCandidates.sort((a, b) => b.score - a.score);
      const batchToDraft = draftCandidates.slice(0, 3); // Max 3 per cycle to keep CPU fast

      for (const { job } of batchToDraft) {
        try {
          await draftJob(job, { force: false, profileId });
          await store.update(job.id, { status: "DRAFTED" }, profileId);
          drafted++;
        } catch {
          // Continue to next candidate
        }
      }
    }

    // ──────────────────────────────────────────────────────── Phase 2: Safe Auto-Sending
    // Never touch the global `.env` mailbox in hosted mode.
    const defaultAccount = defaultMailboxFor(profileId)?.id;
    if (!isHosted() && defaultAccount && memoryState.autoSend && memoryState.todaySends < memoryState.maxDailySends) {
      if (mail.sendingAllowed(process.env, defaultAccount, profileId)) {
        const sendCandidates: Array<{ job: JobRecord; score: number }> = [];

        for (const j of jobs) {
          if (j.status !== "DRAFTED") continue;
          if (!j.contactEmail || j.appliedVia === "link") continue;
          const score = eligibleScore(fits.get(j.id));
          if (score >= memoryState.minSendScore) {
            sendCandidates.push({ job: j, score });
          }
        }

        sendCandidates.sort((a, b) => b.score - a.score);

        for (const { job } of sendCandidates) {
          if (memoryState.todaySends >= memoryState.maxDailySends) break;

          const recipient = job.contactEmail!.trim().toLowerCase();
          if (suppression.isSuppressed(recipient)) continue;
          const cooldown = await cooldownUntil(jobs, recipient, profileId);
          if (cooldown) continue; // Respect cooldown
          if (await applicationBlock(job, jobs, profileId)) continue;
          if (holdReasons(job.raw ?? "").length > 0) continue;
          if (await dailyLimitReason(defaultAccount)) break;

          const draft = await readDraft(job.id, profileId);
          if (!draft) continue;

          try {
            const message = await mail.prepare(job, draft, defaultAccount, profileId);
            const reservation = reserveSend({
              mailboxId: message.account,
              profileId,
              address: message.to,
              jobId: job.id,
            });
            if (!reservation.ok) {
              if (reservation.reason.startsWith("today's limit")) break;
              continue;
            }
            try {
              await mail.send(message, process.env, profileId);
            } catch (error) {
              releaseReservation(reservation.reservation.id, (error as Error).message);
              throw error;
            }
            const sentAt = new Date().toISOString();
            commitReservation(reservation.reservation.id, sentAt);

            await store.update(job.id, {
              status: "SENT",
              sentAt,
              appliedVia: "mail",
              sentFrom: message.account,
              lastError: undefined,
            }, profileId);

            sent++;
            memoryState.todaySends++;
            break; // Send at most 1 per cycle to space them out naturally
          } catch (error) {
            await store.update(job.id, { lastError: (error as Error).message }, profileId);
          }
        }
      }
    }

    memoryState.lastRunAt = new Date().toISOString();
    const actions: string[] = [];
    if (drafted > 0) actions.push(`Drafted ${drafted} role(s)`);
    if (sent > 0) actions.push(`Sent ${sent} application(s)`);
    if (actions.length === 0) actions.push("Openings checked, all up to date");

    memoryState.lastAction = actions.join(", ");
    await persistState(profileId, memoryState);
  } finally {
    memoryState.isBusy = false;
  }

  return { drafted, sent, state: await getAutopilotState(profileId) };
}

/** Runs one autopilot pass across all eligible person profiles (one at a time, isolated). */
async function runAllAutopilotCycles(): Promise<void> {
  if (!isHosted()) {
    const state = await ensureState(DEFAULT_PROFILE_ID);
    if (state.enabled) {
      await runAutopilotCycle(DEFAULT_PROFILE_ID);
    }
    return;
  }
  for (const profile of listProfiles()) {
    if (profile.type !== "person") continue;
    try {
      const state = await ensureState(profile.id);
      if (state.enabled) {
        await runAutopilotCycle(profile.id);
      }
    } catch (err) {
      console.error(`[Autopilot:${profile.id}] Background cycle error:`, err);
    }
  }
}

/** Initialize background scheduler for autonomous job hunting */
export async function startAutopilotScheduler(intervalMinutes = 15): Promise<void> {
  if (!isHosted()) {
    const state = await ensureState(DEFAULT_PROFILE_ID);
    checkDailyReset(state);
  }

  if (schedulerTimer) clearInterval(schedulerTimer);

  schedulerTimer = setInterval(() => {
    runAllAutopilotCycles().catch((err) => {
      console.error("[Autopilot] Background cycle error:", err);
    });
  }, intervalMinutes * 60 * 1000);

  schedulerTimer.unref();

  // Initial cycle shortly after boot
  setTimeout(() => {
    runAllAutopilotCycles().catch(() => {});
  }, 10_000).unref();
}

/** The match score, or 0 for a job outside your field or somewhere you cannot work. */
function eligibleScore(fit: { score: number; likelyMismatch?: boolean; location?: { ok: boolean | null }; blockers?: string[] } | undefined): number {
  if (!fit || fit.likelyMismatch || fit.location?.ok === false || fit.blockers?.length) return 0;
  return fit.score;
}
