import { isHosted } from "./auth.js";
import { cooldownUntil } from "./batch.js";
import { DEFAULT_PROFILE_ID, database, putApplication, transaction } from "./db.js";
import { envDailyLimit } from "./mailboxes.js";
import * as sentlog from "./sentlog.js";
import * as suppression from "./suppression.js";
import type { JobRecord } from "./types.js";

/**
 * The one answer to "may this email go out?".
 *
 * Each send path used to carry its own checks, and the Send button carried none,
 * so it would email a bounced address or the same job twice.
 */

export function dayKey(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function dailyLimit(env = process.env, mailboxId = "1"): number {
  return envDailyLimit(env, mailboxId);
}

function legacySentAddressesToday(day: string): string[] {
  return database()
    .prepare("SELECT address, last_sent_at FROM sent_addresses")
    .all()
    .filter((row) => {
      const ts = Date.parse(row.last_sent_at as string);
      return Number.isFinite(ts) && dayKey(new Date(ts)) === day;
    })
    .map((row) => row.address as string);
}

function countMailboxUsage(mailboxId: string, day: string): number {
  const db = database();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM send_events
       WHERE mailbox_id = ? AND day = ? AND status IN ('reserved', 'sent')`,
    )
    .get(mailboxId, day);
  let used = Number(row?.n ?? 0);

  // Account for legacy sends recorded only in `sent_addresses` (no `send_events` row) for mailbox 1.
  if (mailboxId === "1") {
    const trackedToday = new Set(
      db
        .prepare("SELECT address FROM send_events WHERE day = ? AND status IN ('reserved', 'sent')")
        .all(day)
        .map((r) => r.address as string),
    );
    for (const addr of legacySentAddressesToday(day)) {
      if (!trackedToday.has(addr)) used++;
    }
  }
  return used;
}

/**
 * Addresses emailed today: per mailbox when `mailboxId` is supplied,
 * otherwise across the personal ledger + tracked events (scoped to `profileId` in hosted mode).
 */
export async function sentToday(
  mailboxId?: string,
  now = new Date(),
  profileId?: string,
): Promise<number> {
  const day = dayKey(now);
  if (mailboxId) return countMailboxUsage(mailboxId, day);
  if (isHosted() && profileId) {
    const fromEvents = Number(
      database()
        .prepare("SELECT COUNT(*) AS n FROM send_events WHERE profile_id = ? AND day = ? AND status IN ('reserved', 'sent')")
        .get(profileId, day)?.n ?? 0,
    );
    return fromEvents;
  }
  const todayStr = now.toDateString();
  const fromLedger = (await sentlog.all()).filter((e) => new Date(e.lastSentAt).toDateString() === todayStr).length;
  const fromEvents = Number(
    database()
      .prepare("SELECT COUNT(*) AS n FROM send_events WHERE day = ? AND status IN ('reserved', 'sent')")
      .get(day)?.n ?? 0,
  );
  return Math.max(fromLedger, fromEvents);
}

export async function dailyLimitReason(mailboxId = "1", env = process.env, now = new Date()): Promise<string | undefined> {
  const limit = dailyLimit(env, mailboxId);
  const used = countMailboxUsage(mailboxId, dayKey(now));
  if (used >= limit) {
    return mailboxId === "1"
      ? `today's limit of ${limit} emails is used up — send the rest tomorrow (DAILY_SEND_LIMIT in .env)`
      : `today's limit of ${limit} emails for mailbox ${mailboxId} is used up — send the rest tomorrow`;
  }
  return undefined;
}

/** Most recent reserved or sent timestamp for an address (scoped to `profileId` in hosted mode). */
export function lastSendEventAt(
  address: string | undefined,
  profileId?: string,
): string | undefined {
  const normalized = (address ?? "").trim().toLowerCase();
  if (!normalized) return undefined;
  const row =
    isHosted() && profileId
      ? database()
          .prepare(
            `SELECT MAX(COALESCE(sent_at, created_at)) AS last_at
             FROM send_events
             WHERE profile_id = ? AND address = ? AND status IN ('reserved', 'sent')`,
          )
          .get(profileId, normalized)
      : database()
          .prepare(
            `SELECT MAX(COALESCE(sent_at, created_at)) AS last_at
             FROM send_events
             WHERE address = ? AND status IN ('reserved', 'sent')`,
          )
          .get(normalized);
  const val = row?.last_at;
  return typeof val === "string" && val ? val : undefined;
}

/**
 * A reservation left 'reserved' longer than this is treated as possibly sent
 * (process crashed mid-send): no longer "in progress", but still counted for
 * cooldown and the daily limit, and never sent again until the person says it did not go.
 */
export const STALE_RESERVATION_MS = 15 * 60_000;

/** What a mail is for. It decides what is written on the job once it has gone, and what may not go twice. */
export type SendPurpose = "application" | "followup" | "reply" | "outreach";

/** Nobody knows whether this one went: the app closed, or the connection dropped, before the server answered. */
const UNSETTLED = `status = 'reserved' AND (error IS NOT NULL OR created_at <= ?)`;
const staleBefore = (now = Date.now()) => new Date(now - STALE_RESERVATION_MS).toISOString();

export interface UnsettledSend {
  address: string;
  at: string;
  purpose: SendPurpose;
}

const unsettledReason = (address: string, at: string) =>
  `this mail may already have gone to ${address} on ${at.slice(0, 10)}: the app closed or the connection dropped ` +
  "while it was being sent. Look in your Sent folder, then open the job and say whether it went";

/** Why this job's application or follow-up must not go to this address again, however long ago it was. */
function sentBefore(
  profileId: string,
  jobId: string,
  address: string,
  purpose: SendPurpose,
  now = Date.now(),
): string | undefined {
  if (purpose !== "application" && purpose !== "followup") return undefined;
  const row = database()
    .prepare(
      `SELECT status, COALESCE(sent_at, created_at) AS at FROM send_events
       WHERE profile_id = ? AND job_id = ? AND address = ? AND (status = 'sent' OR (${UNSETTLED}))
         ${purpose === "followup" ? "AND purpose = 'followup'" : ""}
       ORDER BY status = 'sent' DESC, id DESC LIMIT 1`,
    )
    .get(profileId, jobId, address, staleBefore(now));
  if (!row) return undefined;
  if (row.status !== "sent") return unsettledReason(address, row.at as string);
  return purpose === "followup"
    ? "a follow-up has already gone out"
    : `a mail about this job already went to ${address} on ${(row.at as string).slice(0, 10)}`;
}

/** Applications and follow-ups whose outcome is not known, by job id. */
export function unsettledSends(profileId: string): Map<string, UnsettledSend> {
  const rows = database()
    .prepare(
      `SELECT job_id, address, created_at, purpose FROM send_events
       WHERE profile_id = ? AND job_id IS NOT NULL AND COALESCE(purpose, 'application') IN ('application', 'followup')
         AND ${UNSETTLED}
       ORDER BY id`,
    )
    .all(profileId, staleBefore());
  return new Map(
    rows.map((row) => [
      row.job_id as string,
      {
        address: row.address as string,
        at: row.created_at as string,
        purpose: (row.purpose ?? "application") as SendPurpose,
      },
    ]),
  );
}

/** The person looked in their Sent folder. Returns how many sends that settled. */
export function settleSends(profileId: string, jobId: string, sent: boolean): number {
  const rows = database()
    .prepare(
      `SELECT id, created_at FROM send_events
       WHERE profile_id = ? AND job_id = ? AND COALESCE(purpose, 'application') IN ('application', 'followup')
         AND ${UNSETTLED}`,
    )
    .all(profileId, jobId, staleBefore());
  for (const row of rows) {
    if (sent) commitReservation(Number(row.id), row.created_at as string);
    else releaseReservation(Number(row.id), "you said it was not sent");
  }
  return rows.length;
}

export interface SendReservation {
  id: number;
  mailboxId: string;
  profileId: string;
  address: string;
  jobId?: string;
  day: string;
}

export function isValidMailboxId(id: string): boolean {
  const trimmed = id.trim();
  return /^[1-5]$/.test(trimmed) || /^db:[A-Za-z0-9_-]{1,80}$/.test(trimmed);
}

/**
 * Atomically checks the shared suppression list, cross-profile in-flight/cooldown
 * state, and per-mailbox daily limit inside a single SQLite `BEGIN IMMEDIATE`
 * transaction, and reserves one send slot before the SMTP transport is called.
 *
 * Two concurrent sends can never exceed the mailbox's daily limit or email the
 * same address twice.
 */
export function reserveSend(input: {
  mailboxId: string;
  profileId: string;
  address: string;
  jobId?: string;
  /** "application" unless said otherwise. A follow-up or a reply continues a conversation, so it does not wait. */
  purpose?: SendPurpose;
  limit?: number;
  cooldownDays?: number;
  now?: Date;
}): { ok: true; reservation: SendReservation } | { ok: false; reason: string } {
  const address = input.address.trim().toLowerCase();
  if (!address) return { ok: false, reason: "recipient address is empty" };
  const mailboxId = input.mailboxId.trim();
  if (!isValidMailboxId(mailboxId)) {
    return { ok: false, reason: `invalid mailbox id ${JSON.stringify(input.mailboxId)}` };
  }
  const purpose = input.purpose ?? "application";
  const continues = purpose === "followup" || purpose === "reply";
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const day = dayKey(now);
  const rawCooldown = input.cooldownDays ?? Number(process.env.ADDRESS_COOLDOWN_DAYS ?? 7);
  const cooldownDays = Number.isFinite(rawCooldown) && rawCooldown >= 0 ? rawCooldown : 7;
  const limit = input.limit ?? dailyLimit(process.env, mailboxId);
  const db = database();

  return transaction(db, () => {
    const suppressed = suppression.blockReason(address);
    if (suppressed) return { ok: false as const, reason: suppressed };

    // Always block while another send to this address is still in flight (even for a reply).
    // Reservations older than 15 minutes are treated as possibly sent instead of in progress.
    // In hosted mode, scope in-flight/cooldown checks to the sending profile (suppression remains global).
    const reservedRows = isHosted()
      ? db
          .prepare("SELECT created_at FROM send_events WHERE profile_id = ? AND address = ? AND status = 'reserved'")
          .all(input.profileId, address)
      : db
          .prepare("SELECT created_at FROM send_events WHERE address = ? AND status = 'reserved'")
          .all(address);
    const hasInFlight = reservedRows.some((row) => {
      const createdMs = typeof row.created_at === "string" ? Date.parse(row.created_at) : NaN;
      return !Number.isFinite(createdMs) || nowMs - createdMs <= STALE_RESERVATION_MS;
    });
    if (hasInFlight) {
      return { ok: false as const, reason: `a send to ${address} is already in progress` };
    }

    const before = input.jobId ? sentBefore(input.profileId, input.jobId, address, purpose, nowMs) : undefined;
    if (before) return { ok: false as const, reason: before };

    if (!continues && cooldownDays > 0) {
      const candidates = isHosted()
        ? [
            (() => {
              const eventRow = db
                .prepare(
                  "SELECT MAX(COALESCE(sent_at, created_at)) AS last_at FROM send_events WHERE profile_id = ? AND address = ? AND status IN ('sent', 'reserved')",
                )
                .get(input.profileId, address);
              return typeof eventRow?.last_at === "string" ? Date.parse(eventRow.last_at) : NaN;
            })(),
          ].filter(Number.isFinite)
        : (() => {
            const ledgerRow = db
              .prepare("SELECT last_sent_at FROM sent_addresses WHERE address = ?")
              .get(address);
            const eventRow = db
              .prepare(
                "SELECT MAX(COALESCE(sent_at, created_at)) AS last_at FROM send_events WHERE address = ? AND status IN ('sent', 'reserved')",
              )
              .get(address);
            return [
              typeof ledgerRow?.last_sent_at === "string" ? Date.parse(ledgerRow.last_sent_at) : NaN,
              typeof eventRow?.last_at === "string" ? Date.parse(eventRow.last_at) : NaN,
            ].filter(Number.isFinite);
          })();
      const lastSent = candidates.length > 0 ? Math.max(...candidates) : undefined;
      if (lastSent !== undefined) {
        const freeAt = lastSent + cooldownDays * 86_400_000;
        if (freeAt > nowMs) {
          return {
            ok: false as const,
            reason: `you emailed ${address} recently — free again on ${new Date(freeAt).toISOString().slice(0, 10)}`,
          };
        }
      }
    }

    const used = countMailboxUsage(mailboxId, day);
    if (used >= limit) {
      return {
        ok: false as const,
        reason:
          mailboxId === "1"
            ? `today's limit of ${limit} emails is used up — send the rest tomorrow (DAILY_SEND_LIMIT in .env)`
            : `today's limit of ${limit} emails for mailbox ${mailboxId} is used up — send the rest tomorrow`,
      };
    }

    const res = db
      .prepare(
        `INSERT INTO send_events (mailbox_id, profile_id, address, job_id, day, status, created_at, purpose)
         VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?)`,
      )
      .run(mailboxId, input.profileId, address, input.jobId ?? null, day, nowIso, purpose);

    return {
      ok: true as const,
      reservation: {
        id: Number(res.lastInsertRowid),
        mailboxId,
        profileId: input.profileId,
        address,
        ...(input.jobId ? { jobId: input.jobId } : {}),
        day,
      },
    };
  });
}

/**
 * Sends one reserved mail and records what happened. Every send path goes through here.
 *
 * Refused by the server: the reservation is released and may be tried again. No answer after the server had the
 * whole letter: it stays reserved, because trying again could deliver it twice.
 */
export async function deliver(
  reservation: SendReservation,
  send: () => Promise<string>,
): Promise<{ messageId: string; sentAt: string }> {
  let messageId: string;
  try {
    messageId = await send();
  } catch (error) {
    const reason = (error as Error).message;
    if ((error as { maybeSent?: boolean }).maybeSent) {
      database().prepare("UPDATE send_events SET error = ? WHERE id = ?").run(reason.slice(0, 500), reservation.id);
    } else {
      releaseReservation(reservation.id, reason);
    }
    throw error;
  }
  const sentAt = new Date().toISOString();
  commitReservation(reservation.id, sentAt);
  return { messageId, sentAt };
}

/**
 * Marks a reserved send as sent, updates the shared `sent_addresses` ledger and writes it on the job, in a
 * single SQLite transaction: the app closing at any moment cannot leave a job that looks unsent.
 */
export function commitReservation(id: number, sentAt = new Date().toISOString()): void {
  const db = database();
  transaction(db, () => {
    const row = db
      .prepare(
        `SELECT address, profile_id, job_id, mailbox_id, COALESCE(purpose, 'application') AS purpose
         FROM send_events WHERE id = ? AND status = 'reserved'`,
      )
      .get(id);
    if (!row) return;
    const address = row.address as string;
    const [profileId, jobId] = [row.profile_id as string, row.job_id as string | null];
    if (jobId && db.prepare("SELECT 1 FROM jobs WHERE id = ?").get(jobId)) {
      const saved = db
        .prepare("SELECT data FROM applications WHERE profile_id = ? AND job_id = ?")
        .get(profileId, jobId);
      const { lastError: _cleared, ...tracking } = (saved ? JSON.parse(saved.data as string) : {}) as Record<string, unknown>;
      if (row.purpose === "application") {
        Object.assign(tracking, { status: "SENT", sentAt, appliedVia: "mail", sentFrom: row.mailbox_id });
      } else if (row.purpose === "followup") {
        tracking.followUpSentAt = sentAt;
      }
      putApplication(db, profileId, jobId, tracking);
    }
    db.prepare("UPDATE send_events SET status = 'sent', sent_at = ? WHERE id = ? AND status = 'reserved'").run(
      sentAt,
      id,
    );
    db.prepare(
      `INSERT INTO sent_addresses VALUES (?,?,1) ON CONFLICT(address) DO UPDATE SET
         last_sent_at = max(last_sent_at, excluded.last_sent_at), count = count + 1`,
    ).run(address, sentAt);
  });
}

/** Releases a reserved send after an error so the failed attempt does not consume the limit. */
export function releaseReservation(id: number, error?: string): void {
  const detail = (error ?? "").slice(0, 500) || null;
  database()
    .prepare("UPDATE send_events SET status = 'failed', error = ? WHERE id = ? AND status = 'reserved'")
    .run(detail, id);
}

const key = (address: string | undefined) => (address ?? "").trim().toLowerCase();
const sameAddress = (job: JobRecord, jobs: JobRecord[]) =>
  jobs.filter((other) => key(other.contactEmail) === key(job.contactEmail));

/** Why a first application must not be sent, ignoring the daily limit. */
export async function applicationBlock(
  job: JobRecord,
  jobs: JobRecord[],
  profileId?: string,
): Promise<string | undefined> {
  if (!job.contactEmail) return undefined;
  const suppressed = suppression.blockReason(job.contactEmail);
  if (suppressed) return suppressed;
  if (job.sentAt) return `you already applied to this job on ${job.sentAt.slice(0, 10)}`;
  const before = sentBefore(profileId ?? DEFAULT_PROFILE_ID, job.id, key(job.contactEmail), "application");
  if (before) return before;
  const bounced = sameAddress(job, jobs).find((other) => other.bouncedAt);
  if (bounced) return `mail to ${job.contactEmail} bounced on ${bounced.bouncedAt!.slice(0, 10)}`;
  const until = await cooldownUntil(jobs, job.contactEmail, profileId);
  if (until) return `you emailed ${job.contactEmail} recently — free again on ${until.slice(0, 10)}`;
  return undefined;
}

/** Why a follow-up must not be sent. A reply about any job from this person counts. */
export function followUpBlock(job: JobRecord, jobs: JobRecord[]): string | undefined {
  const suppressed = suppression.blockReason(job.contactEmail);
  if (suppressed) return suppressed;
  if (job.followUpSentAt) return "a follow-up has already gone out";
  const others = sameAddress(job, jobs);
  if (others.some((o) => o.repliedAt || o.status === "REPLIED")) return `${job.contactEmail} has already replied`;
  if (others.some((o) => o.bouncedAt)) return `mail to ${job.contactEmail} bounced`;
  return undefined;
}

const companyKey = (name: string | undefined) =>
  (name ?? "").toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Openings you have in effect applied to already: the address has had your mail,
 * or you applied to another role at the same company. Returns why, per job id.
 */
export function appliedBefore(jobs: JobRecord[], emailed: string[]): Map<string, string> {
  const addresses = new Set(emailed.map(key));
  const companies = new Set<string>();
  for (const job of jobs) {
    if (!job.sentAt) continue;
    if (job.contactEmail) addresses.add(key(job.contactEmail));
    if (companyKey(job.company)) companies.add(companyKey(job.company));
  }
  const found = new Map<string, string>();
  for (const job of jobs) {
    if (job.sentAt || (job.status !== "NEW" && job.status !== "DRAFTED")) continue;
    if (job.contactEmail && addresses.has(key(job.contactEmail))) found.set(job.id, `you already emailed ${job.contactEmail}`);
    else if (companies.has(companyKey(job.company))) found.set(job.id, `you already applied to ${job.company}`);
  }
  return found;
}
