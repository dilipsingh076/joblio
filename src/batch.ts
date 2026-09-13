import { readFile } from "node:fs/promises";
import { withFileLock, writeJsonAtomic } from "./atomic.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { defaultFields, draftJob, readDraft } from "./draft/index.js";
import { estimateSeconds, type DraftField } from "./draft/ollama.js";
import { recordDraftSeconds, secondsPerDraft } from "./draft/throughput.js";
import { assessAll, assessFit } from "./fit.js";
import * as followup from "./followup.js";
import * as mail from "./mail.js";
import { DATA_DIR } from "./paths.js";
import * as sentlog from "./sentlog.js";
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

const BATCHES_FILE = join(DATA_DIR, "batches.json");
const MAX_HISTORY = 50;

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
  finishedAt?: string;
}

export interface Batch {
  id: string;
  kind: BatchKind;
  createdAt: string;
  finishedAt?: string;
  status: "running" | "done" | "cancelled";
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

export function getBatch(id: string): Batch | undefined {
  return live.get(id)?.batch;
}

export function subscribe(id: string, listener: Listener): () => void {
  const entry = live.get(id);
  if (!entry) return () => {};
  entry.listeners.add(listener);
  listener(entry.batch);
  return () => entry.listeners.delete(listener);
}

export function cancel(id: string): boolean {
  const entry = live.get(id);
  if (!entry || entry.batch.status !== "running") return false;
  entry.cancelled = true;
  entry.batch.cancelRequested = true;
  publish(id);
  return true;
}

// ------------------------------------------------------------------ history

async function loadHistory(): Promise<Batch[]> {
  try {
    const text = await readFile(BATCHES_FILE, "utf8");
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? (parsed as Batch[]) : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function saveHistory(batches: Batch[]): Promise<void> {
  await writeJsonAtomic(BATCHES_FILE, batches.slice(0, MAX_HISTORY));
}

/** Newest first. Includes any batch still running. */
export async function listBatches(): Promise<Batch[]> {
  const history = await loadHistory();
  const running = [...live.values()]
    .map((entry) => entry.batch)
    .filter((batch) => batch.status === "running");
  const seen = new Set(running.map((batch) => batch.id));
  return [...running, ...history.filter((batch) => !seen.has(batch.id))];
}

/**
 * Two runs finishing together used to race here the same way the job store did:
 * both read the history, both wrote, one lost. The lock makes the read-modify-write
 * a unit.
 */
async function persist(batch: Batch): Promise<void> {
  await withFileLock(BATCHES_FILE, async () => {
    const history = await loadHistory();
    await saveHistory([batch, ...history.filter((entry) => entry.id !== batch.id)]);
  });
}

// ------------------------------------------------------------------- building

export class BatchError extends Error {}

export interface SendRequest {
  targets: Array<{ jobId: string; channels: Array<"email" | "whatsapp"> }>;
  dryRun: boolean;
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
): Promise<string | undefined> {
  const days = addressCooldownDays();
  if (days === 0) return undefined;
  const key = address.trim().toLowerCase();

  const fromRows = jobs
    .filter((job) => job.sentAt && (job.contactEmail ?? "").trim().toLowerCase() === key)
    .map((job) => Date.parse(job.sentAt!));
  const logged = await sentlog.lastSentTo(key);
  if (logged) fromRows.push(Date.parse(logged));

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
async function requireCv(what: "write letters" | "send applications"): Promise<void> {
  const cv = await cvStatus();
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
}

/**
 * Picks which of several jobs sharing one recipient address to actually send.
 * Prefers a role that fits the CV, then the strongest evidence of fit.
 */
async function pickBestForAddress(jobs: JobRecord[]): Promise<JobRecord> {
  const scored = await Promise.all(
    jobs.map(async (job) => {
      const fit = await assessFit(job);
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
async function sendableSubset(jobs: JobRecord[]): Promise<string[]> {
  const fit = await assessAll(jobs);
  const byAddress = new Map<string, JobRecord[]>();
  for (const job of jobs) {
    if (!job.contactEmail) continue;
    if (fit.get(job.id)?.likelyMismatch) continue;
    const key = job.contactEmail.trim().toLowerCase();
    byAddress.set(key, [...(byAddress.get(key) ?? []), job]);
  }
  const chosen: string[] = [];
  for (const group of byAddress.values()) {
    chosen.push(group.length === 1 ? group[0]!.id : (await pickBestForAddress(group)).id);
  }
  return chosen;
}

export async function startSendBatch(request: SendRequest): Promise<Batch> {
  // The CV comes before everything; see requireCv.
  await requireCv("send applications");

  if (!request.dryRun && !mail.sendingAllowed()) {
    throw new BatchError("ALLOW_SEND is not set to 1 in .env — refusing to send");
  }

  const all = await store.load();
  const jobs = new Map(all.map((job) => [job.id, job]));
  const items: BatchItem[] = [];
  const allowed = new Set(request.allowMismatch ?? []);
  const fit = await assessAll(all);
  const now = new Date().toISOString();
  const skip = (job: JobRecord, kind: ItemKind, detail: string) =>
    items.push({ ...newItem(job, kind), status: "skipped", detail, finishedAt: now });

  // Group the requested email targets by recipient so duplicates can be held back.
  const emailJobs: JobRecord[] = [];
  const whatsappJobs: JobRecord[] = [];
  for (const target of request.targets) {
    const job = jobs.get(target.jobId);
    if (!job) continue;

    // A role outside the CV's field is refused unless it was allowed explicitly.
    if (fit.get(job.id)?.likelyMismatch && !allowed.has(job.id)) {
      skip(job, target.channels.includes("email") ? "email" : "whatsapp",
        `skipped — this role is outside your CV's field (?FIT). Allow it on the job itself if you ` +
        `really want to apply.`);
      continue;
    }
    // Never write to an address that already bounced.
    if (job.bouncedAt) {
      skip(job, "email", `skipped — mail to ${job.contactEmail} bounced on ` +
        `${job.bouncedAt.slice(0, 10)}, so the address looks dead`);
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

  for (const [address, group] of byAddress) {
    // Has this address heard from us recently, in an earlier run?
    const until = dedupe ? await cooldownUntil(all, address) : undefined;
    if (until) {
      for (const job of group) {
        skip(job, "email",
          `held back — ${address} already had an application from you. Free again on ` +
          `${until.slice(0, 10)}.`);
      }
      continue;
    }
    if (!dedupe || group.length === 1) {
      for (const job of group) items.push(newItem(job, "email"));
      continue;
    }
    const chosen = await pickBestForAddress(group);
    items.push(newItem(chosen, "email"));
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

  for (const job of whatsappJobs) items.push(newItem(job, "whatsapp"));

  if (items.length === 0) throw new BatchError("nothing selected to send");

  const delaySeconds = request.delaySeconds ?? mail.sendDelaySeconds();
  const toSend = items.filter((item) => item.status === "pending").length;
  return register({
    kind: "send",
    dryRun: request.dryRun,
    delaySeconds,
    etaSeconds: Math.max(1, toSend * 2 + Math.max(0, toSend - 1) * delaySeconds),
    items,
  });
}

export async function startDraftBatch(request: DraftRequest): Promise<Batch> {
  // The CV comes before everything; see requireCv.
  await requireCv("write letters");

  const jobs = new Map((await store.load()).map((job) => [job.id, job]));
  const fields = request.fields ?? defaultFields();
  const items: BatchItem[] = [];
  const wanted =
    request.scope === "sendable"
      ? await sendableSubset(request.jobIds.map((id) => jobs.get(id)).filter(isJob))
      : request.jobIds;

  for (const id of wanted) {
    const job = jobs.get(id);
    if (!job) continue;
    if (!request.force && (await readDraft(id))) {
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
    dryRun: false,
    delaySeconds: 0,
    etaSeconds: Math.max(1, todo * (await secondsPerDraft(fields))),
    items,
    fields,
    force: request.force,
  });
}

function newItem(job: JobRecord, kind: ItemKind): BatchItem {
  return { jobId: job.id, label: jobLabel(job), kind, status: "pending" };
}

interface RegisterOptions {
  kind: BatchKind;
  dryRun: boolean;
  delaySeconds: number;
  etaSeconds: number;
  items: BatchItem[];
  fields?: DraftField[];
  force?: boolean;
}

/** The run in progress, if any. */
export function runningBatch(): Batch | undefined {
  for (const entry of live.values()) {
    if (entry.batch.status === "running") return entry.batch;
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

function register(options: RegisterOptions): Batch {
  // One run at a time. A double-click on "Draft the undrafted" started two runs
  // over the same jobs: each drafted every job, each overwrote the other, and
  // both crawled because Ollama serves one request at a time. For a send run it
  // is worse — the one-email-per-address rule is computed per batch, so two
  // batches can each send to the same recipient.
  const running = runningBatch();
  if (running) throw new BatchBusyError(running);

  const batch: Batch = {
    id: randomUUID(),
    kind: options.kind,
    createdAt: new Date().toISOString(),
    status: "running",
    dryRun: options.dryRun,
    delaySeconds: options.delaySeconds,
    etaSeconds: options.etaSeconds,
    items: options.items,
  };
  live.set(batch.id, { batch, listeners: new Set(), cancelled: false });
  void run(batch.id, options);
  return batch;
}

// -------------------------------------------------------------------- running

async function run(id: string, options: RegisterOptions): Promise<void> {
  const entry = live.get(id);
  if (!entry) return;
  const { batch } = entry;

  // Verify SMTP once rather than per item, and only if a real email is queued.
  const needsSmtp =
    batch.kind === "send" &&
    !batch.dryRun &&
    batch.items.some((item) => item.kind === "email" && item.status === "pending");
  if (needsSmtp) {
    try {
      await mail.verifyConnection();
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

    const job = await store.get(item.jobId);
    if (!job) {
      finishItem(item, "skipped", "the job was removed from the tracker");
      publish(id);
      continue;
    }

    let outcome: ItemStatus = "failed";
    try {
      outcome =
        item.kind === "draft"
          ? await runDraftItem(job, item, options)
          : await runSendItem(job, item, batch.dryRun);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      finishItem(item, "failed", reason);
      if (item.kind !== "draft" && !batch.dryRun) {
        await store.update(job.id, { lastError: reason });
      }
    }
    publish(id);

    // Only a real send needs pacing; drafting is already the slow part and
    // skips/failures contacted nobody.
    const isLast = index === batch.items.length - 1;
    const pace =
      batch.kind === "send"
        ? batch.dryRun
          ? Math.min(batch.delaySeconds, 1)
          : outcome === "sent"
            ? batch.delaySeconds
            : 0
        : 0;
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
  // Timed so the ETA can stop being arithmetic and start being a measurement of this machine.
  const startedAt = Date.now();
  const result = await draftJob(job, {
    force: options.force ?? true,
    fields: options.fields,
  });
  // A cached draft returns instantly and is filtered out by the recorder's floor.
  if (!result.cached) await recordDraftSeconds((Date.now() - startedAt) / 1000);
  if (job.status === "NEW") await store.update(job.id, { status: "DRAFTED" });
  const by = result.draft.generatedBy;
  const skipped = result.attempts.map((a) => a.provider).join(", ");
  finishItem(item, "sent", `${by}${result.draft.model ? ` (${result.draft.model})` : ""}${skipped ? ` — skipped ${skipped}` : ""}`);
  return "sent";
}

async function runSendItem(
  job: JobRecord,
  item: BatchItem,
  dryRun: boolean,
): Promise<ItemStatus> {
  if (item.kind === "followup") return sendFollowUpItem(job, item, dryRun);

  const draft = await readDraft(job.id);
  if (!draft) {
    finishItem(item, "skipped", "no draft — generate one first");
    return "skipped";
  }
  return item.kind === "email"
    ? sendEmailItem(job, draft, item, dryRun)
    : sendWhatsAppItem(job, draft, item, dryRun);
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
): Promise<ItemStatus> {
  const days = job.sentAt
    ? Math.floor((Date.now() - Date.parse(job.sentAt)) / 86_400_000)
    : 0;
  const nudge = await followup.compose(job, days);
  const message = await mail.prepare(job, {
    subject: nudge.subject,
    emailBody: nudge.body,
    coverLetter: "",
    generatedBy: "template",
    generatedAt: new Date().toISOString(),
  });
  if (dryRun) {
    finishItem(item, "skipped", `dry run — would follow up with ${message.to}`);
    return "skipped";
  }
  const messageId = await mail.send(message);
  await store.update(job.id, { followUpSentAt: new Date().toISOString(), lastError: undefined });
  finishItem(item, "sent", `follow-up after ${days} days — ${messageId}`);
  return "sent";
}

/**
 * Queues a nudge for every application that is due one.
 *
 * Paced like any other send, and refused while another run is going, because it
 * goes to real people exactly as the first application did.
 */
export async function startFollowUpBatch(request: { dryRun: boolean; delaySeconds?: number }): Promise<Batch> {
  if (!request.dryRun && !mail.sendingAllowed()) {
    throw new BatchError("ALLOW_SEND is not set to 1 in .env — refusing to send");
  }
  const due = await followup.candidates();
  if (due.length === 0) {
    const next = await followup.nextDue();
    throw new BatchError(
      next
        ? `nothing is due a follow-up yet — the next is "${next.role}" in ${next.inDays} day(s)`
        : `nothing is waiting on a reply, so there is nothing to follow up`,
    );
  }
  const delaySeconds = request.delaySeconds ?? mail.sendDelaySeconds();
  const items = due.map(({ job }) => newItem(job, "followup"));
  return register({
    kind: "send",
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

async function sendEmailItem(
  job: JobRecord,
  draft: Draft,
  item: BatchItem,
  dryRun: boolean,
): Promise<ItemStatus> {
  const message = await mail.prepare(job, draft);
  if (dryRun) {
    finishItem(item, "skipped", `dry run — would send to ${message.to}`);
    return "skipped";
  }
  const messageId = await mail.send(message);
  const sentAt = new Date().toISOString();
  await store.update(job.id, { status: "SENT", sentAt, lastError: undefined });
  // After the message is accepted, and to a store that outlives the job record — this
  // is what keeps the promise not to write to the same recruiter twice even after the
  // job has been deleted.
  await sentlog.record(message.to, sentAt);
  finishItem(item, "sent", messageId);
  return "sent";
}

async function sendWhatsAppItem(
  job: JobRecord,
  draft: Draft,
  item: BatchItem,
  dryRun: boolean,
): Promise<ItemStatus> {
  const prepared = await whatsapp.prepare(job, draft);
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
  await store.update(job.id, { whatsappSentAt: new Date().toISOString(), lastError: undefined });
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
