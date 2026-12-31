import { readFile } from "node:fs/promises";
import { AiQuotaError } from "./ai.js";
import { withFileLock, writeJsonAtomic } from "./atomic.js";
import { isHosted } from "./auth.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { defaultFields, draftJob, readDraft, type DraftOptions, type DraftResult } from "./draft/index.js";
import { estimateSeconds, type DraftField } from "./draft/ollama.js";
import { missingCompanyDraftFields } from "./draft/pitch.js";
import { recordDraftSeconds, secondsPerDraft } from "./draft/throughput.js";
import { DEFAULT_PROFILE_ID } from "./db.js";
import { assessAll, assessFit } from "./fit.js";
import * as followup from "./followup.js";
import * as inbox from "./inbox.js";
import { defaultMailboxFor } from "./mailboxes.js";
import { loadProfile } from "./profile.js";
import { assertProfileExists, isCompanyProfile, readCompanyData } from "./profiles.js";
import {
  CompanyReplyError,
  companyFollowUpsDue,
  companyFollowUpText,
  sendCompanyMessage,
} from "./company-reply.js";
import { matchJob } from "../shared/match.js";
import { loadPreferences } from "./preferences.js";
import { holdReasons } from "../shared/requirements.js";
import {
  CompanySendError,
  checkCompanySendBlock,
  ensureCompanySendReady,
  isDailyLimitError,
  isSmtpAuthFailure,
  prepareCompanySend,
  reserveAndSendCompany,
} from "./company-send.js";
import {
  applicationBlock,
  commitReservation,
  dailyLimit,
  dailyLimitReason,
  lastSendEventAt,
  releaseReservation,
  reserveSend,
  sentToday,
} from "./sendguard.js";
import * as mail from "./mail.js";
import { withBatchSlot } from "./limits.js";
import { dataDirFor } from "./paths.js";
import * as sentlog from "./sentlog.js";
import * as suppression from "./suppression.js";
import { cvStatus } from "./resumes.js";
import * as store from "./store.js";
import { jobLabel, type Draft, type JobRecord } from "./types.js";
import * as whatsapp from "./whatsapp.js";

/**
 * Runs a batch one item at a time and publishes a full snapshot after every
 * change, so the UI shows real progress instead of a spinner.
 *
 * Snapshots rather than incremental events: a batch is at most a few dozen
 * items, so re-sending the whole object is cheap and makes reconnecting trivial
 * — a client that drops and returns gets the current truth with no replay logic.
 *
 * Handles both drafting and sending. Drafting is the slow operation (~10-18s per
 * job on a local model), so it needs the progress treatment far more than
 * sending does; reusing this runner means it inherits cancel, history, ETA and
 * the CSV report for free.
 */

const batchesFile = (profileId = DEFAULT_PROFILE_ID) =>
  join(dataDirFor(profileId), "batches.json");
const MAX_HISTORY = 50;
export const MAX_DRAFT_BATCH_SIZE = 50;

export type ItemKind = "draft" | "email" | "whatsapp" | "followup";
export type ItemStatus = "pending" | "running" | "sent" | "failed" | "skipped";
export type BatchKind = "draft" | "send";

export interface BatchItem {
  jobId: string;
  label: string;
  kind: ItemKind;
  status: ItemStatus;
  /** Message id / sid on success, reason on failure or skip. */
  detail?: string;
  /** For WhatsApp items that must be opened by hand. */
  link?: string;
  /** Preview metadata populated for send review panels. */
  to?: string;
  from?: string;
  subject?: string;
  body?: string;
  account?: string;
  previewHash?: string;
  /** True on dry-run items that passed every check and would really be sent. */
  wouldSend?: boolean;
  finishedAt?: string;
}

export interface Batch {
  id: string;
  kind: BatchKind;
  /** Profile that owns this batch. Absent on legacy batches, which belong to `"me"`. */
  profileId?: string;
  createdAt: string;
  finishedAt?: string;
  /** "interrupted": the app was closed part-way. Only ever seen when reading history. */
  status: "running" | "done" | "cancelled" | "interrupted";
  /**
   * Set the moment cancel is requested. The loop can only stop between items —
   * an in-flight draft takes ~13 s — so without this the UI looks frozen after
   * the click.
   */
  cancelRequested?: boolean;
  dryRun: boolean;
  delaySeconds: number;
  /** Seconds the whole run is expected to take, from measured throughput. */
  etaSeconds: number;
  items: BatchItem[];
}

type Listener = (batch: Batch) => void;

const live = new Map<string, { batch: Batch; listeners: Set<Listener>; cancelled: boolean }>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function publish(id: string): void {
  const entry = live.get(id);
  if (!entry) return;
  for (const listener of entry.listeners) {
    try {
      listener(entry.batch);
    } catch {
      // A broken client must not stop the batch.
    }
  }
}

export function batchOwner(batch: Pick<Batch, "profileId">): string {
  return batch.profileId ?? DEFAULT_PROFILE_ID;
}

export function canAccessBatch(
  batch: Pick<Batch, "profileId" | "kind">,
  profileId: string,
): boolean {
  return batchOwner(batch) === profileId;
}

export function getBatch(id: string): Batch | undefined {
  return live.get(id)?.batch;
}

export function getBatchForProfile(
  id: string,
  profileId = DEFAULT_PROFILE_ID,
): Batch | undefined {
  const found = live.get(id)?.batch;
  if (!found) return undefined;
  return canAccessBatch(found, profileId) ? found : undefined;
}

export function subscribe(id: string, listener: Listener): () => void {
  const entry = live.get(id);
  if (!entry) return () => {};
  entry.listeners.add(listener);
  listener(entry.batch);
  return () => entry.listeners.delete(listener);
}

export function cancel(id: string, profileId?: string): boolean {
  const entry = live.get(id);
  if (!entry || entry.batch.status !== "running") return false;
  if (profileId !== undefined && !canAccessBatch(entry.batch, profileId)) {
    return false;
  }
  entry.cancelled = true;
  entry.batch.cancelRequested = true;
  publish(id);
  return true;
}

// ------------------------------------------------------------------ history

async function loadHistory(file: string): Promise<Batch[]> {
  try {
    const text = await readFile(file, "utf8");
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? (parsed as Batch[]) : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function saveHistory(batches: Batch[], file: string): Promise<void> {
  await writeJsonAtomic(file, batches.slice(0, MAX_HISTORY));
}

/** A batch saved as running that no longer runs here was cut off when the app closed. */
export function settleInterrupted(batch: Batch): Batch {
  if (batch.status !== "running") return batch;
  const items = batch.items.map((item): BatchItem => {
    if (item.status === "pending") {
      return { ...item, status: "skipped", detail: "the app closed before this was reached" };
    }
    if (item.status === "running") {
      return {
        ...item,
        status: "failed",
        detail: "the app closed while this was in progress — check the job before trying again",
      };
    }
    return item;
  });
  const finishedAt = items.map((item) => item.finishedAt ?? "").sort().at(-1) || batch.createdAt;
  return { ...batch, status: "interrupted", finishedAt, items };
}

/** Newest first. Includes any batch still running for the requested profile. */
export async function listBatches(
  profileId = DEFAULT_PROFILE_ID,
): Promise<Batch[]> {
  const history = (await loadHistory(batchesFile(profileId))).map(
    (batch) => live.get(batch.id)?.batch ?? settleInterrupted(batch),
  );
  const running = [...live.values()]
    .map((entry) => entry.batch)
    .filter((batch) => batch.status === "running" && canAccessBatch(batch, profileId));
  const seen = new Set(running.map((batch) => batch.id));
  return [
    ...running,
    ...history.filter((batch) => !seen.has(batch.id) && canAccessBatch(batch, profileId)),
  ];
}

/**
 * Two runs finishing together used to race here the same way the job store did:
 * both read the history, both wrote, one lost. The lock makes the read-modify-write
 * a unit.
 */
async function persist(batch: Batch): Promise<void> {
  // Worked out once: if the folder setting changed between the read and the write, an empty
  // history would be read from one place and written over the real one in the other.
  const file = batchesFile(batchOwner(batch));
  await withFileLock(file, async () => {
    const history = await loadHistory(file);
    await saveHistory([batch, ...history.filter((entry) => entry.id !== batch.id)], file);
  });
}

export const persistForTesting = persist;

/** Keeps history current while a run is going. Failing to write it must not stop the run. */
async function saveProgress(batch: Batch): Promise<void> {
  if (batch.dryRun) return; // nothing happened that is worth recovering
  await persist(batch).catch((error: unknown) => {
    console.error(`[batch] could not save progress: ${(error as Error).message}`);
  });
}

// ------------------------------------------------------------------- building

export class BatchError extends Error {}

export interface SendRequest {
  targets: Array<{ jobId: string; channels: Array<"email" | "whatsapp">; previewHash?: string }>;
  dryRun: boolean;
  /** Profile that owns the batch and mailboxes. Defaults to `"me"`. */
  profileId?: string;
  /** SMTP account to send from. */
  account?: string;
  delaySeconds?: number;
  /**
   * Send at most one email per recipient address per run. On by default: this
   * job list has ten separate openings behind jobs@latinumhr.com, and ten
   * applications arriving at once reads as spam and costs the sender their
   * standing with a recruiter who posts often.
   */
  oneEmailPerAddress?: boolean;
  /**
   * Job ids allowed through the ?FIT block, one at a time and on purpose.
   *
   * A warning was not enough: 13 of the first 40 applications went to roles marked
   * ?FIT — housekeeping, nursing, accountancy — from a React and Node CV, with the
   * warning on screen the whole time.
   */
  allowMismatch?: string[];
  /** Optional environment override for tests. */
  env?: NodeJS.ProcessEnv;
}

export interface CompanySendBatchRequest {
  profileId: string;
  targets: Array<{ jobId: string; previewHash?: string }>;
  dryRun: boolean;
  /** Explicit confirmation required for live company batch sends. */
  confirm?: boolean;
  delaySeconds?: number;
  /** Send at most one email per recipient address per batch (on by default). */
  oneEmailPerAddress?: boolean;
  /** Optional environment override for tests. */
  env?: NodeJS.ProcessEnv;
  /** Optional inbox freshness override for tests so no IMAP connection occurs. */
  ensureFresh?: () => Promise<void>;
}

/**
 * Days before the same recipient may receive another application.
 *
 * The one-per-address rule used to apply only within a single run, so two runs an
 * hour apart each sent to addresses the other had already used — two recruiters
 * received duplicates that way.
 */
export function addressCooldownDays(env = process.env): number {
  const raw = Number(env.ADDRESS_COOLDOWN_DAYS ?? 7);
  return Number.isFinite(raw) && raw >= 0 ? raw : 7;
}

/**
 * When this address may next be used, or undefined if it is free now.
 *
 * Reads the standalone ledger as well as the job rows. Rows alone were not enough:
 * deleting a job removed the evidence that its recipient had already been written to,
 * so a tidy-up of out-of-field roles quietly re-opened 15 recruiters to a second letter.
 * The ledger survives deletion; see sentlog.ts.
 */
export async function cooldownUntil(
  jobs: JobRecord[],
  address: string,
  profileId?: string,
): Promise<string | undefined> {
  const days = addressCooldownDays();
  if (days === 0) return undefined;
  const key = address.trim().toLowerCase();

  const fromRows = jobs
    .filter((job) => job.sentAt && (job.contactEmail ?? "").trim().toLowerCase() === key)
    .map((job) => Date.parse(job.sentAt!));
  const logged = await sentlog.lastSentTo(key, profileId);
  if (logged) fromRows.push(Date.parse(logged));
  const eventAt = lastSendEventAt(key, profileId);
  if (eventAt) fromRows.push(Date.parse(eventAt));

  const lastSent = fromRows.filter(Number.isFinite).sort((a, b) => b - a)[0];
  if (lastSent === undefined) return undefined;
  const free = lastSent + days * 86_400_000;
  return free > Date.now() ? new Date(free).toISOString() : undefined;
}

/**
 * Nothing runs without a CV.
 *
 * Every letter this app writes quotes the CV verbatim; with an empty one the output is
 * generic filler that still goes out under the user's name to a real employer. The app used
 * to warn about this and then let it happen anyway — a warning nobody can act on is not a
 * safeguard, and there was no way to supply a CV from the UI at all until cvfile.ts.
 *
 * So it is a refusal rather than a warning, at the two points where it matters: writing
 * letters and sending them.
 */
async function requireCv(
  what: "write letters" | "send applications",
  profileId = DEFAULT_PROFILE_ID,
): Promise<void> {
  const cv = await cvStatus(profileId);
  if (!cv.hasText) {
    throw new BatchError(
      `there is no CV on file, so ${what} would produce generic text with nothing of yours in ` +
        `it. Add yours under Settings → Your CV first — a PDF is enough.`,
    );
  }
}

export interface DraftRequest {
  jobIds: string[];
  fields?: DraftField[];
  /** Redraft jobs that already have a draft. */
  force?: boolean;
  /**
   * "sendable" drafts only what a run could actually send: one job per recipient
   * address, skipping roles marked ?FIT.
   *
   * Sending already holds back duplicates for one address, so drafting ten letters
   * to one recruiter spends minutes on nine that stay on disk. On the real list
   * this is 43 drafts down to 23 — five minutes to two.
   */
  scope?: "all" | "sendable";
  /** Profile that owns the batch and whose drafts/status are updated. Defaults to `"me"`. */
  profileId?: string;
  /** Optional override for drafting one job (used in unit tests to avoid real Ollama/network). */
  draftRunner?: (job: JobRecord, options: DraftOptions) => Promise<DraftResult>;
}

/**
 * Picks which of several jobs sharing one recipient address to actually send.
 * Prefers a role that fits the CV, then the strongest evidence of fit.
 */
async function pickBestForAddress(
  jobs: JobRecord[],
  profileId = DEFAULT_PROFILE_ID,
): Promise<JobRecord> {
  const scored = await Promise.all(
    jobs.map(async (job) => {
      const fit = await assessFit(job, undefined, profileId);
      return { job, mismatch: fit.likelyMismatch ? 1 : 0, overlap: fit.overlap.length };
    }),
  );
  scored.sort((a, b) => a.mismatch - b.mismatch || b.overlap - a.overlap);
  return scored[0]!.job;
}

function isJob(job: JobRecord | undefined): job is JobRecord {
  return job !== undefined;
}

/**
 * The ids worth drafting: one per recipient address, no ?FIT roles, and nothing
 * that cannot be emailed at all. The choice of which job wins an address is the
 * same one sending makes, so what gets drafted is what would go out.
 */
async function sendableSubset(
  jobs: JobRecord[],
  profileId = DEFAULT_PROFILE_ID,
): Promise<string[]> {
  const fit = await assessAll(jobs, undefined, profileId);
  const byAddress = new Map<string, JobRecord[]>();
  for (const job of jobs) {
    if (!job.contactEmail) continue;
    if (fit.get(job.id)?.likelyMismatch) continue;
    const key = job.contactEmail.trim().toLowerCase();
    byAddress.set(key, [...(byAddress.get(key) ?? []), job]);
  }
  const chosen: string[] = [];
  for (const group of byAddress.values()) {
    chosen.push(group.length === 1 ? group[0]!.id : (await pickBestForAddress(group, profileId)).id);
  }
  return chosen;
}

export async function startSendBatch(request: SendRequest): Promise<Batch> {
  const profileId = request.profileId ?? DEFAULT_PROFILE_ID;
  // The CV comes before everything; see requireCv.
  await requireCv("send applications", profileId);

  const env = request.env ?? process.env;
  const account =
    request.account?.trim() || (defaultMailboxFor(profileId, env)?.id ?? "");
  if (!request.dryRun && (!account || !mail.sendingAllowed(env, account, profileId))) {
    throw new BatchError(
      "sending from that account is off — add a mailbox in Profile → Mailboxes and ensure ALLOW_SEND=1",
    );
  }

  const all = await store.load(profileId);
  const jobs = new Map(all.map((job) => [job.id, job]));
  const hashByJobId = new Map<string, string>();
  const items: BatchItem[] = [];
  const allowed = new Set(request.allowMismatch ?? []);
  const fit = await assessAll(all, undefined, profileId);
  const [{ cv }, prefs] = await Promise.all([loadProfile(profileId), loadPreferences(profileId)]);
  const now = new Date().toISOString();
  const skip = (job: JobRecord, kind: ItemKind, detail: string) =>
    items.push({ ...newItem(job, kind), status: "skipped", detail, finishedAt: now });

  // Deduplicate targets per jobId preserving order.
  const seenJobIds = new Set<string>();
  const emailJobs: JobRecord[] = [];
  const whatsappJobs: JobRecord[] = [];
  for (const target of request.targets) {
    if (seenJobIds.has(target.jobId)) continue;
    seenJobIds.add(target.jobId);
    if (target.previewHash) hashByJobId.set(target.jobId, target.previewHash);

    const job = jobs.get(target.jobId);
    if (!job) continue;

    // A role outside the CV's field is refused unless it was allowed explicitly.
    if (fit.get(job.id)?.likelyMismatch && !allowed.has(job.id)) {
      skip(job, target.channels.includes("email") ? "email" : "whatsapp",
        `skipped — this role is outside your CV's field (?FIT). Allow it on the job itself if you ` +
        `really want to apply.`);
      continue;
    }
    // Never contact an address on the shared suppression list (any profile, any channel).
    const suppressed = suppression.blockReason(job.contactEmail);
    if (suppressed) {
      skip(job, target.channels.includes("email") ? "email" : "whatsapp", `skipped — ${suppressed}`);
      continue;
    }
    // Never write to an address that already bounced.
    if (job.bouncedAt) {
      skip(job, "email", `skipped — mail to ${job.contactEmail} bounced on ` +
        `${job.bouncedAt.slice(0, 10)}, so the address looks dead`);
      continue;
    }
    // Already applied to this job.
    if (target.channels.includes("email") && job.sentAt) {
      skip(job, "email", `you already applied to this job on ${job.sentAt.slice(0, 10)}`);
      continue;
    }
    // The post has a rule a bulk run cannot judge: it goes out only from the job itself.
    const hold = target.channels.includes("email")
      ? [...matchJob(job, cv, prefs).blockers, ...holdReasons(job.raw ?? "")]
      : [];
    if (hold.length > 0) {
      skip(job, "email", `held back — open the job and send it from there. ${hold.join(" ")}`);
      continue;
    }
    if (target.channels.includes("email")) emailJobs.push(job);
    if (target.channels.includes("whatsapp")) whatsappJobs.push(job);
  }

  const dedupe = request.oneEmailPerAddress !== false;
  const byAddress = new Map<string, JobRecord[]>();
  for (const job of emailJobs) {
    const key = (job.contactEmail ?? "").trim().toLowerCase();
    byAddress.set(key, [...(byAddress.get(key) ?? []), job]);
  }

  const chosenEmailJobs: JobRecord[] = [];
  for (const [address, group] of byAddress) {
    // Has this address heard from us recently, in an earlier run?
    const until = dedupe ? await cooldownUntil(all, address, profileId) : undefined;
    if (until) {
      for (const job of group) {
        skip(job, "email",
          `held back — ${address} already had an application from you. Free again on ` +
          `${until.slice(0, 10)}.`);
      }
      continue;
    }
    if (!dedupe || group.length === 1) {
      chosenEmailJobs.push(...group);
      continue;
    }
    const chosen = await pickBestForAddress(group, profileId);
    chosenEmailJobs.push(chosen);
    for (const job of group) {
      if (job.id === chosen.id) continue;
      items.push({
        ...newItem(job, "email"),
        status: "skipped",
        detail:
          `held back — ${group.length} jobs share ${address}; sent "${chosen.role}" this run. ` +
          `Send the rest in a later batch.`,
        finishedAt: new Date().toISOString(),
      });
    }
  }

  if (request.dryRun) {
    const limit = dailyLimit(env, account);
    const usedToday = await sentToday(account);
    let remaining = Math.max(0, limit - usedToday);

    for (const job of chosenEmailJobs) {
      const draft = await readDraft(job.id, profileId);
      if (!draft) {
        skip(job, "email", "no draft — generate one first");
        continue;
      }
      let message: mail.PreparedMessage;
      try {
        message = await mail.prepare(job, draft, account, profileId, env);
      } catch (error) {
        skip(job, "email", (error as Error).message);
        continue;
      }
      if (remaining <= 0) {
        skip(
          job,
          "email",
          account === "1"
            ? `today's limit of ${limit} emails is used up — send the rest tomorrow (DAILY_SEND_LIMIT in .env)`
            : `today's limit of ${limit} emails for mailbox ${account} is used up — send the rest tomorrow`,
        );
        continue;
      }
      remaining--;
      items.push({
        ...newItem(job, "email"),
        status: "skipped",
        wouldSend: true,
        detail: `dry run — would send to ${message.to}`,
        to: message.to,
        from: message.from,
        subject: message.subject,
        body: message.text,
        account: message.account,
        previewHash: mail.messageHash(message, profileId, job.id),
        finishedAt: new Date().toISOString(),
      });
    }

    for (const job of whatsappJobs) {
      const draft = await readDraft(job.id, profileId);
      if (!draft) {
        skip(job, "whatsapp", "no draft — generate one first");
        continue;
      }
      try {
        const prepared = await whatsapp.prepare(job, draft, profileId);
        items.push({
          ...newItem(job, "whatsapp"),
          status: "skipped",
          wouldSend: true,
          link: prepared.link,
          detail: `dry run — would message ${prepared.to}`,
          to: prepared.to,
          body: prepared.message,
          finishedAt: new Date().toISOString(),
        });
      } catch (error) {
        skip(job, "whatsapp", (error as Error).message);
      }
    }

    if (items.length === 0) throw new BatchError("nothing selected to send");
    return registerResolvedBatch(
      {
        kind: "send",
        profileId,
        dryRun: true,
        delaySeconds: request.delaySeconds ?? mail.sendDelaySeconds(env),
        etaSeconds: 0,
        items,
      },
      false,
    );
  }

  for (const job of chosenEmailJobs) {
    const hash = hashByJobId.get(job.id);
    items.push({
      ...newItem(job, "email"),
      ...(hash ? { previewHash: hash } : {}),
    });
  }
  for (const job of whatsappJobs) items.push(newItem(job, "whatsapp"));

  if (items.length === 0) throw new BatchError("nothing selected to send");

  const delaySeconds = request.delaySeconds ?? mail.sendDelaySeconds(env);
  const toSend = items.filter((item) => item.status === "pending").length;
  return register({
    kind: "send",
    profileId,
    account,
    env,
    dryRun: false,
    delaySeconds,
    etaSeconds: Math.max(1, toSend * 2 + Math.max(0, toSend - 1) * delaySeconds),
    items,
  });
}

export async function startCompanySendBatch(request: CompanySendBatchRequest): Promise<Batch> {
  const profile = assertProfileExists(request.profileId);
  if (profile.type !== "company") {
    throw new BatchError(`Profile "${profile.id}" is not a company profile`);
  }
  const profileId = profile.id;
  const env = request.env ?? process.env;
  const companyData = await readCompanyData(profileId);
  const mailbox = mail.companyMailboxStatus(companyData.company.mailboxId, env, profileId);
  if (!mailbox.ok || !mailbox.id) {
    throw new BatchError(mailbox.problem ?? "Company mailbox is not configured.");
  }

  if (!request.dryRun) {
    if (request.confirm !== true) {
      throw new BatchError("Explicit confirmation (confirm: true) is required before sending.");
    }
    await ensureCompanySendReady(mailbox.id, profileId, {
      env,
      ensureFresh: request.ensureFresh,
    });
  }

  // Deduplicate targets by jobId while preserving user order.
  const uniqueTargets: Array<{ jobId: string; previewHash?: string }> = [];
  const seenIds = new Set<string>();
  for (const target of request.targets) {
    if (!target.jobId || seenIds.has(target.jobId)) continue;
    seenIds.add(target.jobId);
    uniqueTargets.push(target);
  }

  const all = await store.load(profileId);
  const jobs = new Map(all.map((job) => [job.id, job]));
  const items: BatchItem[] = [];
  const now = new Date().toISOString();
  const skip = (job: JobRecord, detail: string) =>
    items.push({ ...newItem(job, "email"), status: "skipped", detail, finishedAt: now });

  interface Candidate {
    target: { jobId: string; previewHash?: string };
    job: JobRecord;
    prepared: Awaited<ReturnType<typeof prepareCompanySend>> extends infer R
      ? R extends { ok: true; prepared: infer P }
        ? P
        : never
      : never;
  }

  const candidates: Candidate[] = [];
  for (const target of uniqueTargets) {
    const job = jobs.get(target.jobId);
    if (!job) {
      items.push({
        jobId: target.jobId,
        label: target.jobId,
        kind: "email",
        status: "skipped",
        detail: "not found in this profile",
        finishedAt: now,
      });
      continue;
    }

    const prep = await prepareCompanySend(job, profileId, { companyData, env });
    if (!prep.ok) {
      skip(job, prep.reason);
      continue;
    }

    const block = await checkCompanySendBlock(job, prep.prepared.message, profileId, {
      allJobs: all,
      env,
      checkDailyLimit: false,
    });
    if (block) {
      skip(job, block.reason);
      continue;
    }

    candidates.push({ target, job, prepared: prep.prepared });
  }

  // Enforce one email per recipient address per batch (on by default).
  const dedupe = request.oneEmailPerAddress !== false;
  const survivors: Candidate[] = [];
  const seenAddresses = new Map<string, string>();
  for (const candidate of candidates) {
    const addrKey = candidate.prepared.message.to.trim().toLowerCase();
    const firstLabel = seenAddresses.get(addrKey);
    if (dedupe && firstLabel !== undefined) {
      skip(
        candidate.job,
        `held back — another selected lead shares ${candidate.prepared.message.to}; only one email per address per batch (sending "${firstLabel}")`,
      );
      continue;
    }
    const label = jobLabel(candidate.job);
    seenAddresses.set(addrKey, label);
    survivors.push(candidate);
  }

  const limit = dailyLimit(env, mailbox.id);
  const usedToday = await sentToday(mailbox.id);
  let remaining = Math.max(0, limit - usedToday);

  for (const { target, job, prepared } of survivors) {
    const { message, previewHash } = prepared;
    if (remaining <= 0) {
      skip(
        job,
        `today's limit of ${limit} emails for mailbox ${mailbox.id} is used up — send the rest tomorrow`,
      );
      continue;
    }

    if (request.dryRun) {
      remaining--;
      items.push({
        ...newItem(job, "email"),
        status: "skipped",
        wouldSend: true,
        detail: `dry run — would send to ${message.to}`,
        to: message.to,
        from: message.from,
        subject: message.subject,
        body: message.text,
        account: message.account,
        previewHash,
        finishedAt: now,
      });
      continue;
    }

    if (!target.previewHash) {
      items.push({
        ...newItem(job, "email"),
        status: "failed",
        detail: "refused — preview hash required; preview the batch before sending",
        to: message.to,
        from: message.from,
        subject: message.subject,
        account: message.account,
        finishedAt: now,
      });
      continue;
    }

    if (target.previewHash !== previewHash) {
      items.push({
        ...newItem(job, "email"),
        status: "failed",
        detail: "refused — draft or recipient changed after review; preview again before sending",
        to: message.to,
        from: message.from,
        subject: message.subject,
        account: message.account,
        finishedAt: now,
      });
      continue;
    }

    remaining--;
    items.push({
      ...newItem(job, "email"),
      to: message.to,
      from: message.from,
      subject: message.subject,
      body: message.text,
      account: message.account,
      previewHash,
    });
  }

  if (items.length === 0) throw new BatchError("nothing selected to send");

  const rawDelay = request.delaySeconds ?? mail.sendDelaySeconds(env);
  const delaySeconds = Number.isFinite(rawDelay) && rawDelay >= 0 ? rawDelay : mail.sendDelaySeconds(env);

  if (request.dryRun) {
    return registerResolvedBatch(
      {
        kind: "send",
        profileId,
        dryRun: true,
        delaySeconds,
        etaSeconds: 0,
        items,
      },
      false,
    );
  }

  const toSend = items.filter((item) => item.status === "pending").length;
  if (toSend === 0) {
    return registerResolvedBatch(
      {
        kind: "send",
        profileId,
        dryRun: false,
        delaySeconds,
        etaSeconds: 0,
        items,
      },
      true,
    );
  }

  return register({
    kind: "send",
    profileId,
    companyProfile: true,
    account: mailbox.id,
    env,
    dryRun: false,
    delaySeconds,
    etaSeconds: Math.max(1, toSend * 2 + Math.max(0, toSend - 1) * delaySeconds),
    items,
  });
}

export async function startDraftBatch(request: DraftRequest): Promise<Batch> {
  const profileId = request.profileId ?? DEFAULT_PROFILE_ID;
  const profileRecord = profileId === DEFAULT_PROFILE_ID ? undefined : assertProfileExists(profileId);
  const companyProfile = profileRecord?.type === "company";

  const uniqueIds = [...new Set(request.jobIds.filter((id) => typeof id === "string" && id.trim() !== ""))];
  if (uniqueIds.length > MAX_DRAFT_BATCH_SIZE) {
    throw new BatchError(`at most ${MAX_DRAFT_BATCH_SIZE} jobs can be drafted in one batch`);
  }

  if (companyProfile) {
    const { company } = await readCompanyData(profileId);
    const missing = missingCompanyDraftFields(company);
    if (missing.length > 0) {
      throw new BatchError(
        `missing required company profile fields: ${missing.join(", ")}. Fill them in under Company before drafting.`,
      );
    }
  } else {
    // The CV comes before everything; see requireCv.
    await requireCv("write letters", profileId);
  }

  const jobs = new Map((await store.load(profileId)).map((job) => [job.id, job]));
  const fields = companyProfile ? undefined : (request.fields ?? defaultFields());
  const items: BatchItem[] = [];
  const wanted =
    !companyProfile && request.scope === "sendable"
      ? await sendableSubset(uniqueIds.map((id) => jobs.get(id)).filter(isJob), profileId)
      : uniqueIds;

  const personal = companyProfile ? undefined : await Promise.all([loadProfile(profileId), loadPreferences(profileId)]);
  for (const id of wanted) {
    const job = jobs.get(id);
    if (!job) continue;
    // In a bulk run for personal profile, don't spend a letter on a job you are ruled out of.
    // One you pick alone is yours to decide.
    const blockers = personal && wanted.length > 1 ? matchJob(job, personal[0].cv, personal[1]).blockers : [];
    if (blockers.length > 0) {
      items.push({ ...newItem(job, "draft"), status: "skipped", detail: blockers.join("; "), finishedAt: new Date().toISOString() });
      continue;
    }
    if (!request.force && (await readDraft(id, profileId))) {
      items.push({
        ...newItem(job, "draft"),
        status: "skipped",
        detail: "already drafted — use Redraft to regenerate",
        finishedAt: new Date().toISOString(),
      });
      continue;
    }
    items.push(newItem(job, "draft"));
  }

  if (items.length === 0) throw new BatchError("nothing to draft");

  const todo = items.filter((item) => item.status === "pending").length;
  return register({
    kind: "draft",
    profileId,
    companyProfile,
    dryRun: false,
    delaySeconds: 0,
    etaSeconds: Math.max(1, todo * (await secondsPerDraft(fields ?? ["email"], profileId))),
    items,
    fields,
    force: request.force === true,
    draftRunner: request.draftRunner,
  });
}

function newItem(job: JobRecord, kind: ItemKind): BatchItem {
  return { jobId: job.id, label: jobLabel(job), kind, status: "pending" };
}

interface RegisterOptions {
  kind: BatchKind;
  profileId?: string;
  companyProfile?: boolean;
  dryRun: boolean;
  delaySeconds: number;
  etaSeconds: number;
  items: BatchItem[];
  fields?: DraftField[];
  force?: boolean;
  account?: string;
  env?: NodeJS.ProcessEnv;
  draftRunner?: (job: JobRecord, options: DraftOptions) => Promise<DraftResult>;
}

/**
 * The run in progress, if any.
 * When `profileId` is given, matches only batches owned by that profile.
 */
export function runningBatch(profileId?: string): Batch | undefined {
  for (const entry of live.values()) {
    if (entry.batch.status !== "running") continue;
    if (profileId === undefined || canAccessBatch(entry.batch, profileId)) {
      return entry.batch;
    }
  }
  return undefined;
}

/**
 * Thrown when a second run is requested while one is going.
 *
 * Carries the running batch's id so the caller can attach to it rather than just
 * reporting a failure.
 */
export class BatchBusyError extends BatchError {
  readonly runningId: string;
  constructor(running: Batch) {
    super(
      `a ${running.kind === "draft" ? "drafting" : running.dryRun ? "rehearsal" : "sending"} run ` +
        `is already going — watch it or stop it first`,
    );
    this.name = "BatchBusyError";
    this.runningId = running.id;
  }
}

function registerResolvedBatch(
  options: Pick<RegisterOptions, "kind" | "profileId" | "dryRun" | "delaySeconds" | "etaSeconds" | "items">,
  persistHistory: boolean,
): Batch {
  const now = new Date().toISOString();
  const batch: Batch = {
    id: randomUUID(),
    kind: options.kind,
    profileId: options.profileId ?? DEFAULT_PROFILE_ID,
    createdAt: now,
    finishedAt: now,
    status: "done",
    dryRun: options.dryRun,
    delaySeconds: options.delaySeconds,
    etaSeconds: options.etaSeconds,
    items: options.items,
  };
  live.set(batch.id, { batch, listeners: new Set(), cancelled: false });
  if (persistHistory) void persist(batch);
  setTimeout(() => live.delete(batch.id), 60_000).unref?.();
  return batch;
}

function register(options: RegisterOptions): Batch {
  // Local mode: one run at a time globally (unchanged).
  // Hosted mode: one run at a time per profile so one user's long batch never
  // blocks another user's sends; global concurrency is bounded by batchSemaphore.
  const owner = options.profileId ?? DEFAULT_PROFILE_ID;
  const running = isHosted(options.env) ? runningBatch(owner) : runningBatch();
  if (running) throw new BatchBusyError(running);

  const batch: Batch = {
    id: randomUUID(),
    kind: options.kind,
    profileId: owner,
    createdAt: new Date().toISOString(),
    status: "running",
    dryRun: options.dryRun,
    delaySeconds: options.delaySeconds,
    etaSeconds: options.etaSeconds,
    items: options.items,
  };
  live.set(batch.id, { batch, listeners: new Set(), cancelled: false });
  void withBatchSlot(() => run(batch.id, options));
  return batch;
}

// -------------------------------------------------------------------- running

async function run(id: string, options: RegisterOptions): Promise<void> {
  const entry = live.get(id);
  if (!entry) return;
  const { batch } = entry;
  await saveProgress(batch);

  // Verify SMTP once rather than per item, and only if a real email is queued.
  const needsSmtp =
    batch.kind === "send" &&
    !batch.dryRun &&
    batch.items.some((item) => item.kind === "email" && item.status === "pending");
  if (needsSmtp) {
    try {
      await mail.verifyConnection(options.account, options.env, options.profileId ?? DEFAULT_PROFILE_ID);
    } catch (error) {
      for (const item of batch.items) {
        if (item.kind === "email" && item.status === "pending") {
          finishItem(item, "failed", (error as Error).message);
        }
      }
      publish(id);
    }
  }

  for (const [index, item] of batch.items.entries()) {
    if (entry.cancelled) {
      batch.status = "cancelled";
      // Everything not reached has to be resolved, or the batch is archived
      // claiming work is still pending and quotes a remaining time forever.
      for (const rest of batch.items) {
        if (rest.status === "pending") {
          finishItem(rest, "skipped", "cancelled before this job was reached");
        }
      }
      break;
    }
    if (item.status !== "pending") continue; // pre-skipped or pre-failed

    item.status = "running";
    publish(id);

    const owner = batchOwner(batch);
    const job = await store.get(item.jobId, owner);
    if (!job) {
      finishItem(item, "skipped", "the job was removed from the tracker");
      publish(id);
      continue;
    }

    let outcome: ItemStatus = "failed";
    let stopReason: string | undefined;
    try {
      if (item.kind === "draft") {
        outcome = await runDraftItem(job, item, options);
      } else if (options.companyProfile && item.kind === "followup") {
        const res = await runCompanyFollowUpItem(job, item, options);
        outcome = res.status;
        stopReason = res.stopReason;
      } else if (options.companyProfile && item.kind === "email") {
        const res = await runCompanySendItem(job, item, options);
        outcome = res.status;
        stopReason = res.stopReason;
      } else {
        const res = await runSendItem(job, item, batch.dryRun, options.account, options.env, owner);
        outcome = res.status;
        stopReason = res.stopReason;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      finishItem(item, "failed", reason);
      if (error instanceof AiQuotaError) {
        stopReason = reason;
      }
      if (item.kind !== "draft" && !batch.dryRun) {
        await store.update(job.id, { lastError: reason }, owner);
      }
      if (item.kind !== "draft" && !batch.dryRun && isSmtpAuthFailure(error)) {
        stopReason = `stopped — SMTP login failed: ${reason}`;
      }
    }
    publish(id);
    if (outcome !== "skipped") await saveProgress(batch);

    if (stopReason) {
      for (const rest of batch.items) {
        if (rest.status === "pending") {
          finishItem(rest, "skipped", stopReason);
        }
      }
      break;
    }

    // Only a real send needs pacing; drafting is already the slow part and
    // skips/failures contacted nobody.
    const isLast = index === batch.items.length - 1;
    const pace =
      batch.kind === "send" && !batch.dryRun && outcome === "sent" ? batch.delaySeconds : 0;
    if (!isLast && pace > 0) await sleep(pace * 1000);
  }

  if (batch.status === "running") batch.status = "done";
  batch.finishedAt = new Date().toISOString();
  publish(id);
  await persist(batch);

  setTimeout(() => live.delete(id), 60_000).unref?.();
}

async function runDraftItem(
  job: JobRecord,
  item: BatchItem,
  options: RegisterOptions,
): Promise<ItemStatus> {
  const profileId = options.profileId ?? DEFAULT_PROFILE_ID;
  const isCompany = options.companyProfile === true;
  const runner = options.draftRunner ?? draftJob;
  // Timed so the ETA can stop being arithmetic and start being a measurement of this machine.
  const startedAt = Date.now();
  const result = await runner(job, {
    force: options.force === true,
    fields: isCompany ? undefined : options.fields,
    profileId,
  });
  if (result.cached) {
    finishItem(item, "skipped", "already drafted — use Redraft to regenerate");
    return "skipped";
  }
  // A cached draft returns instantly and is filtered out by the recorder's floor.
  if (!isCompany) await recordDraftSeconds((Date.now() - startedAt) / 1000, profileId);
  if (job.status === "NEW") await store.update(job.id, { status: "DRAFTED" }, profileId);
  const by = result.draft.generatedBy;
  const skipped = result.attempts.map((a) => a.provider).join(", ");
  finishItem(item, "sent", `${by}${result.draft.model ? ` (${result.draft.model})` : ""}${skipped ? ` — skipped ${skipped}` : ""}`);
  return "sent";
}

async function runCompanySendItem(
  job: JobRecord,
  item: BatchItem,
  options: RegisterOptions,
): Promise<{ status: ItemStatus; stopReason?: string }> {
  const profileId = options.profileId!;
  const env = options.env ?? process.env;
  const companyData = await readCompanyData(profileId);
  const prep = await prepareCompanySend(job, profileId, { companyData, env });
  if (!prep.ok) {
    finishItem(item, "failed", prep.reason);
    await store.update(job.id, { lastError: prep.reason }, profileId);
    return { status: "failed" };
  }

  const { prepared } = prep;
  if (!item.previewHash || prepared.previewHash !== item.previewHash) {
    const reason = "refused — draft or recipient changed after review; preview again before sending";
    finishItem(item, "failed", reason);
    return { status: "failed" };
  }

  const block = await checkCompanySendBlock(job, prepared.message, profileId, {
    allJobs: await store.load(profileId),
    env,
  });
  if (block) {
    finishItem(item, "skipped", block.reason);
    return block.isDailyLimit ? { status: "skipped", stopReason: block.reason } : { status: "skipped" };
  }

  try {
    const sent = await reserveAndSendCompany(prepared, {
      env,
      expectedPreviewHash: item.previewHash,
    });
    finishItem(item, "sent", sent.messageId);
    return { status: "sent" };
  } catch (error) {
    if (error instanceof CompanySendError) {
      if (error.isDailyLimit) {
        finishItem(item, "skipped", error.message);
        return { status: "skipped", stopReason: error.message };
      }
      finishItem(item, "failed", error.message);
      if (error.isSmtpAuthError) {
        return { status: "failed", stopReason: `stopped — SMTP login failed: ${error.message}` };
      }
      return { status: "failed" };
    }
    throw error;
  }
}

async function runCompanyFollowUpItem(
  job: JobRecord,
  item: BatchItem,
  options: RegisterOptions,
): Promise<{ status: ItemStatus; stopReason?: string }> {
  const profileId = options.profileId!;
  const env = options.env ?? process.env;
  const { company } = await readCompanyData(profileId);
  if (options.dryRun) {
    finishItem(item, "skipped", `dry run — would follow up with ${job.contactEmail}`);
    return { status: "skipped" };
  }
  const { subject, body } = companyFollowUpText(job, company.name);
  try {
    // Checks again that it is due, reserves the address and the daily limit, then sends.
    const sent = await sendCompanyMessage({ profileId, jobId: job.id, kind: "followup", subject, body, confirm: true, env });
    finishItem(item, "sent", sent.messageId);
    return { status: "sent" };
  } catch (error) {
    // A refusal is not a failure: the reply, opt-out or limit arrived since the list was made.
    if (!(error instanceof CompanyReplyError) || error.status !== 409) throw error;
    finishItem(item, "skipped", error.message);
    return isDailyLimitError(error.message)
      ? { status: "skipped", stopReason: error.message }
      : { status: "skipped" };
  }
}

async function runSendItem(
  job: JobRecord,
  item: BatchItem,
  dryRun: boolean,
  account?: string,
  env?: NodeJS.ProcessEnv,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<{ status: ItemStatus; stopReason?: string }> {
  if (item.kind === "followup") {
    return { status: await sendFollowUpItem(job, item, dryRun, account, env, profileId) };
  }

  const draft = await readDraft(job.id, profileId);
  if (!draft) {
    finishItem(item, "skipped", "no draft — generate one first");
    return { status: "skipped" };
  }
  return item.kind === "email"
    ? sendEmailItem(job, draft, item, dryRun, account, env, profileId)
    : { status: await sendWhatsAppItem(job, draft, item, dryRun, profileId) };
}

/**
 * The nudge is written at send time rather than stored as a draft.
 *
 * Its content depends on how long the application has been waiting, so a copy
 * written days earlier would quote the wrong number — and there is nothing to
 * review across runs the way a first application has.
 */
async function sendFollowUpItem(
  job: JobRecord,
  item: BatchItem,
  dryRun: boolean,
  account?: string,
  env: NodeJS.ProcessEnv = process.env,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<ItemStatus> {
  const days = job.sentAt
    ? Math.floor((Date.now() - Date.parse(job.sentAt)) / 86_400_000)
    : 0;
  const resolvedAccount =
    account?.trim() || job.sentFrom || (defaultMailboxFor(profileId, env)?.id ?? "");
  const suppressed = dryRun ? undefined : suppression.blockReason(job.contactEmail);
  if (suppressed) {
    finishItem(item, "skipped", suppressed);
    return "skipped";
  }
  const limit = dryRun ? undefined : await dailyLimitReason(resolvedAccount, env);
  if (limit) {
    finishItem(item, "skipped", limit);
    return "skipped";
  }
  const nudge = await followup.compose(job, days, profileId);
  const message = await mail.prepare(
    job,
    {
      subject: nudge.subject,
      emailBody: nudge.body,
      coverLetter: "",
      generatedBy: "template",
      generatedAt: new Date().toISOString(),
    },
    resolvedAccount,
    profileId,
    env,
  );
  if (dryRun) {
    finishItem(item, "skipped", `dry run — would follow up with ${message.to}`);
    return "skipped";
  }
  const reservation = reserveSend({
    mailboxId: message.account,
    profileId,
    address: message.to,
    jobId: job.id,
    skipCooldown: true,
  });
  if (!reservation.ok) {
    finishItem(item, "skipped", reservation.reason);
    return "skipped";
  }
  let messageId: string;
  try {
    messageId = await mail.send(message, env, profileId);
  } catch (error) {
    releaseReservation(reservation.reservation.id, (error as Error).message);
    throw error;
  }
  commitReservation(reservation.reservation.id);
  await store.update(job.id, { followUpSentAt: new Date().toISOString(), lastError: undefined }, profileId);
  finishItem(item, "sent", `follow-up after ${days} days — ${messageId}`);
  return "sent";
}

/**
 * Queues a nudge for every application that is due one.
 *
 * Paced like any other send, and refused while another run is going, because it
 * goes to real people exactly as the first application did.
 */
export async function startFollowUpBatch(request: {
  dryRun: boolean;
  delaySeconds?: number;
  account?: string;
  profileId?: string;
  /** Explicit confirmation, required for a live company run. */
  confirm?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Replaces the mailbox check in tests, so no IMAP connection is made. */
  ensureFresh?: () => Promise<void>;
}): Promise<Batch> {
  const profileId = request.profileId ?? DEFAULT_PROFILE_ID;
  const env = request.env ?? process.env;
  if (isCompanyProfile(profileId)) return startCompanyFollowUpBatch({ ...request, profileId, env });
  const account =
    request.account?.trim() || (defaultMailboxFor(profileId, env)?.id ?? "");
  if (!request.dryRun && (!account || !mail.sendingAllowed(env, account, profileId))) {
    throw new BatchError(
      "sending is off — add a mailbox in Profile → Mailboxes and ensure ALLOW_SEND=1",
    );
  }
  // Look for replies first, so nobody who answered gets chased.
  if (!request.dryRun) {
    await inbox.ensureFresh(undefined, profileId).catch((error: Error) => {
      throw new BatchError(`could not check for replies, so no follow-ups were sent: ${error.message}`);
    });
  }
  const due = await followup.candidates(Date.now(), profileId);
  if (due.length === 0) {
    const next = await followup.nextDue(Date.now(), profileId);
    throw new BatchError(
      next
        ? `nothing is due a follow-up yet — the next is "${next.role}" in ${next.inDays} day(s)`
        : `nothing is waiting on a reply, so there is nothing to follow up`,
    );
  }
  const delaySeconds = request.delaySeconds ?? mail.sendDelaySeconds(env);
  const items = due.map(({ job }) => newItem(job, "followup"));
  return register({
    kind: "send",
    profileId,
    account,
    env,
    dryRun: request.dryRun,
    delaySeconds,
    // The nudge itself is instant unless FOLLOW_UP_MODEL=1, so the pacing is the cost.
    etaSeconds: Math.max(
      1,
      items.length * (followup.useModel() ? 8 : 2) + Math.max(0, items.length - 1) * delaySeconds,
    ),
    items,
  });
}

async function startCompanyFollowUpBatch(request: {
  dryRun: boolean;
  confirm?: boolean;
  delaySeconds?: number;
  profileId: string;
  env: NodeJS.ProcessEnv;
  ensureFresh?: () => Promise<void>;
}): Promise<Batch> {
  const { profileId, env, dryRun } = request;
  if (!dryRun) {
    if (request.confirm !== true) {
      throw new BatchError("Explicit confirmation (confirm: true) is required before sending.");
    }
    const { company } = await readCompanyData(profileId);
    const mailbox = mail.companyMailboxStatus(company.mailboxId, env, profileId);
    if (!mailbox.ok || !mailbox.id) {
      throw new BatchError(mailbox.problem ?? "Company mailbox is not configured.");
    }
    // Look for replies and opt-outs first, so nobody who answered gets chased.
    await ensureCompanySendReady(mailbox.id, profileId, { env, ensureFresh: request.ensureFresh });
  }
  const due = await companyFollowUpsDue(profileId);
  if (due.length === 0) throw new BatchError("nothing is due a follow-up");
  const delaySeconds = request.delaySeconds ?? mail.sendDelaySeconds(env);
  return register({
    kind: "send",
    profileId,
    companyProfile: true,
    env,
    dryRun,
    delaySeconds,
    etaSeconds: Math.max(1, due.length * 2 + (due.length - 1) * delaySeconds),
    items: due.map(({ job }) => ({ ...newItem(job, "followup"), to: job.contactEmail })),
  });
}

async function sendEmailItem(
  job: JobRecord,
  draft: Draft,
  item: BatchItem,
  dryRun: boolean,
  account?: string,
  env: NodeJS.ProcessEnv = process.env,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<{ status: ItemStatus; stopReason?: string }> {
  const resolvedAccount =
    account?.trim() || (defaultMailboxFor(profileId, env)?.id ?? "");
  const suppressed = dryRun ? undefined : suppression.blockReason(job.contactEmail);
  if (suppressed) {
    finishItem(item, "skipped", suppressed);
    return { status: "skipped" };
  }
  const block = dryRun
    ? undefined
    : ((await applicationBlock(job, await store.load(profileId), profileId)) ?? (await dailyLimitReason(resolvedAccount, env)));
  // The per-address wait is decided for the whole run when it starts; here only what is final.
  if (block && (job.sentAt || block.startsWith("today") || block.includes("suppression list"))) {
    finishItem(item, "skipped", block);
    return isDailyLimitError(block)
      ? { status: "skipped", stopReason: block }
      : { status: "skipped" };
  }
  const message = await mail.prepare(job, draft, resolvedAccount, profileId, env);
  if (!dryRun && item.previewHash) {
    const currentHash = mail.messageHash(message, profileId, job.id);
    if (currentHash !== item.previewHash) {
      finishItem(
        item,
        "failed",
        "refused — draft or recipient changed after review; preview again before sending",
      );
      return { status: "failed" };
    }
  }
  if (dryRun) {
    finishItem(item, "skipped", `dry run — would send to ${message.to}`);
    return { status: "skipped" };
  }
  const reservation = reserveSend({
    mailboxId: message.account,
    profileId,
    address: message.to,
    jobId: job.id,
    limit: dailyLimit(env, message.account),
    cooldownDays: addressCooldownDays(env),
  });
  if (!reservation.ok) {
    finishItem(item, "skipped", reservation.reason);
    return isDailyLimitError(reservation.reason)
      ? { status: "skipped", stopReason: reservation.reason }
      : { status: "skipped" };
  }
  let messageId: string;
  try {
    messageId = await mail.send(message, env, profileId);
  } catch (error) {
    releaseReservation(reservation.reservation.id, (error as Error).message);
    throw error;
  }
  const sentAt = new Date().toISOString();
  // Commits send_events AND updates the shared sent_addresses ledger atomically.
  commitReservation(reservation.reservation.id, sentAt);
  await store.update(job.id, { status: "SENT", sentAt, sentFrom: message.account, lastError: undefined }, profileId);
  finishItem(item, "sent", messageId);
  return { status: "sent" };
}

async function sendWhatsAppItem(
  job: JobRecord,
  draft: Draft,
  item: BatchItem,
  dryRun: boolean,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<ItemStatus> {
  const prepared = await whatsapp.prepare(job, draft, profileId);
  item.link = prepared.link;

  if (dryRun) {
    finishItem(item, "skipped", `dry run — would message ${prepared.to}`);
    return "skipped";
  }
  if (!whatsapp.apiSendingAvailable()) {
    finishItem(item, "skipped", "open the WhatsApp link to send this one by hand");
    return "skipped";
  }
  const sid = await whatsapp.sendViaTwilio(prepared);
  await store.update(job.id, { whatsappSentAt: new Date().toISOString(), lastError: undefined }, profileId);
  finishItem(item, "sent", sid);
  return "sent";
}

function finishItem(item: BatchItem, status: ItemStatus, detail?: string): void {
  item.status = status;
  item.detail = detail;
  item.finishedAt = new Date().toISOString();
}

export interface BatchSummary {
  total: number;
  sent: number;
  failed: number;
  skipped: number;
  pending: number;
  /** Seconds left, from the ETA and how much is done. */
  remainingSeconds: number;
}

export function summarize(batch: Batch): BatchSummary {
  const count = (status: ItemStatus) => batch.items.filter((item) => item.status === status).length;
  const pending = count("pending") + count("running");
  const done = batch.items.length - pending;
  const perItem = batch.items.length > 0 ? batch.etaSeconds / batch.items.length : 0;
  return {
    total: batch.items.length,
    sent: count("sent"),
    failed: count("failed"),
    skipped: count("skipped"),
    pending,
    remainingSeconds: batch.status === "running" ? Math.round(pending * perItem) : 0,
  };
}
