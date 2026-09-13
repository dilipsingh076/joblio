import { ImapFlow } from "imapflow";
import * as store from "./store.js";
import type { JobRecord } from "./types.js";

/**
 * Reading the mailbox to find out what happened to the applications.
 *
 * The app used to stop at the send. 42 applications had gone out and the tracker
 * recorded zero replies, because nothing ever set that — the only way to know was
 * to read the inbox by hand, every day, matching senders against a list of 40
 * addresses. That is the job this module does.
 *
 * Two things come back from a scan:
 *
 *   - **replies**, matched on the sender's address against the addresses applied
 *     to, so a job moves to REPLIED on its own;
 *   - **bounces**, which are the more valuable half. A dead address looks exactly
 *     like silence, so without this you keep waiting on an inbox that never
 *     received anything, and the queue behind that address stays blocked.
 *
 * PRIVACY. Scanning reads envelopes only — From, To, Subject, Date, and the
 * threading headers. No message body is ever fetched here. A body is fetched only
 * by fetchMessageBody(), for one message, when the user explicitly asks to draft a
 * reply to it. Nothing in this module sends, deletes, moves or marks anything: the
 * connection is opened read-only.
 */

export interface InboxConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): InboxConfig | undefined {
  // The same credential as sending. A Gmail app password works for IMAP too, so
  // there is nothing new to set up.
  const user = env.IMAP_USER?.trim() || env.SMTP_USER?.trim();
  const pass = env.IMAP_PASS?.trim() || env.SMTP_PASS?.trim();
  if (!user || !pass) return undefined;
  const host = env.IMAP_HOST?.trim() || guessHost(env.SMTP_HOST?.trim() ?? "", user);
  if (!host) return undefined;
  return { host, port: Number(env.IMAP_PORT ?? 993), user, pass };
}

/** Most providers use the same name with smtp swapped for imap. */
function guessHost(smtpHost: string, user: string): string {
  if (smtpHost.includes("gmail")) return "imap.gmail.com";
  if (/@gmail\.com$/i.test(user)) return "imap.gmail.com";
  if (smtpHost.startsWith("smtp.")) return `imap.${smtpHost.slice("smtp.".length)}`;
  return "";
}

export class InboxError extends Error {}

/** A message that matters to one of the applications. */
export interface InboxMatch {
  /** The job the message relates to. */
  jobId: string;
  role: string;
  /** The address that was applied to. */
  address: string;
  kind: "reply" | "bounce";
  subject: string;
  from: string;
  date: string;
  /** IMAP UID, so a body can be fetched later if the user asks for one. */
  uid: number;
}

export interface ScanResult {
  scanned: number;
  since: string;
  replies: InboxMatch[];
  bounces: InboxMatch[];
  /** Jobs whose status this scan changed. */
  updated: string[];
}

/**
 * Senders that mean delivery failed rather than a human replying. Checked before
 * the address match, because a bounce arrives from the mail system, not from the
 * recruiter — the recruiter's address appears inside the subject or body instead.
 */
const BOUNCE_SENDERS =
  /^(?:mailer-daemon|postmaster|mail delivery (?:subsystem|system)|no-?reply)@|@.*\.(?:mailer-daemon)/i;

const BOUNCE_SUBJECTS =
  /(?:delivery status notification|undelivered mail|delivery has failed|address not found|mail delivery failed|returned mail|failure notice)/i;

/** An automatic acknowledgement is not a reply worth acting on. */
const AUTOMATED_SUBJECTS =
  /(?:out of office|auto(?:matic)? reply|autoreply|vacation|thank you for (?:your )?(?:applying|application)|application received|we have received your)/i;

/** The envelope fields the classifier needs — nothing else is ever read. */
export interface MessageHead {
  from: string;
  subject: string;
  /** ISO date. */
  date: string;
  /** The To/failed-recipient text, where a bounce names the dead address. */
  to?: string;
}

/**
 * Decides what a message means for the applications, from its envelope alone.
 *
 * Pulled out of the scan loop so it can be tested without a mailbox: a real reply
 * cannot be conjured on demand, and the interesting cases — an auto-acknowledgement,
 * a bounce naming the address in its subject, mail that predates the application —
 * are exactly the ones that would otherwise go unverified until they mattered.
 */
export function classify(
  head: MessageHead,
  applied: Map<string, JobRecord>,
): { kind: "reply" | "bounce"; job: JobRecord; address: string } | undefined {
  const from = head.from.toLowerCase();
  const subject = head.subject ?? "";

  if (BOUNCE_SENDERS.test(from) || BOUNCE_SUBJECTS.test(subject)) {
    const haystack = `${subject} ${head.to ?? ""}`.toLowerCase();
    for (const [address, job] of applied) {
      if (haystack.includes(address)) return { kind: "bounce", job, address };
    }
    return undefined;
  }

  const job = applied.get(from);
  if (!job) return undefined;
  if (AUTOMATED_SUBJECTS.test(subject)) return undefined;
  // Mail that arrived before the application cannot be a reply to it.
  if (job.sentAt && Date.parse(head.date) < Date.parse(job.sentAt)) return undefined;
  return { kind: "reply", job, address: from };
}

function addressOf(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const list = value as Array<{ address?: string }>;
  return (Array.isArray(list) ? list[0]?.address : undefined)?.toLowerCase() ?? "";
}

/**
 * Looks through recent mail and reports what relates to the applications.
 *
 * `sinceDays` bounds the search so a long-lived mailbox is not walked end to end;
 * the default covers a fortnight, which is longer than any application here has
 * been waiting.
 */
export async function scan(
  options: { sinceDays?: number; apply?: boolean } = {},
): Promise<ScanResult> {
  const config = readConfig();
  if (!config) {
    throw new InboxError(
      "no mailbox credentials — set SMTP_USER and SMTP_PASS in .env (the same app password works for IMAP)",
    );
  }

  const jobs = await store.load();
  const applied = new Map<string, JobRecord>();
  for (const job of jobs) {
    if (!job.sentAt || !job.contactEmail) continue;
    applied.set(job.contactEmail.trim().toLowerCase(), job);
  }
  if (applied.size === 0) {
    return { scanned: 0, since: new Date().toISOString(), replies: [], bounces: [], updated: [] };
  }

  const sinceDays = options.sinceDays ?? 14;
  const since = new Date(Date.now() - sinceDays * 86_400_000);
  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: true,
    auth: { user: config.user, pass: config.pass },
    logger: false,
    // Nothing here writes to the mailbox.
    emitLogs: false,
  });

  const replies: InboxMatch[] = [];
  const bounces: InboxMatch[] = [];
  let scanned = 0;

  try {
    await client.connect();
  } catch (error) {
    const message = (error as Error).message;
    throw new InboxError(
      /auth|credential|login/i.test(message)
        ? `the mailbox refused the login — for Gmail this needs an app password, the same one SMTP uses (${message})`
        : `could not reach ${config.host}:${config.port} — ${message}`,
    );
  }

  try {
    // Read-only: the mailbox is never modified, and messages stay unread.
    const lock = await client.getMailboxLock("INBOX", { readOnly: true });
    try {
      for await (const message of client.fetch({ since }, { envelope: true, uid: true })) {
        scanned++;
        const envelope = message.envelope;
        if (!envelope) continue;
        const from = addressOf(envelope.from);
        const subject = envelope.subject ?? "";
        const date = (envelope.date ?? new Date()).toISOString();
        const hit = classify(
          { from, subject, date, to: JSON.stringify(envelope.to ?? "") },
          applied,
        );
        if (!hit) continue;
        const match: InboxMatch = {
          jobId: hit.job.id, role: hit.job.role, address: hit.address,
          kind: hit.kind, subject, from, date, uid: message.uid,
        };
        (hit.kind === "bounce" ? bounces : replies).push(match);
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }

  const updated: string[] = [];
  if (options.apply !== false) {
    for (const reply of replies) {
      const job = jobs.find((j) => j.id === reply.jobId);
      if (!job || job.status === "REPLIED") continue;
      await store.update(job.id, { status: "REPLIED", repliedAt: reply.date });
      updated.push(job.id);
    }
    for (const bounce of bounces) {
      const job = jobs.find((j) => j.id === bounce.jobId);
      if (!job || job.bouncedAt) continue;
      await store.update(job.id, {
        bouncedAt: bounce.date,
        lastError: `mail to ${bounce.address} bounced — the address may be dead`,
      });
      updated.push(job.id);
    }
  }

  return { scanned, since: since.toISOString(), replies, bounces, updated };
}

/**
 * The body of one message, fetched only when the user asks to draft a reply to it.
 *
 * Deliberately separate from scan(): scanning never reads a body, and this reads
 * exactly the one the user pointed at.
 */
export async function fetchMessageBody(uid: number): Promise<{ subject: string; text: string }> {
  const config = readConfig();
  if (!config) throw new InboxError("no mailbox credentials configured");

  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: true,
    auth: { user: config.user, pass: config.pass },
    logger: false,
    emitLogs: false,
  });
  await client.connect();
  try {
    const lock = await client.getMailboxLock("INBOX", { readOnly: true });
    try {
      const message = await client.fetchOne(String(uid), { envelope: true, source: true }, { uid: true });
      if (!message || !message.source) throw new InboxError("that message is no longer in the inbox");
      // Plain text only, and only the part before any quoted history.
      const raw = message.source.toString("utf8");
      const body = raw.slice(raw.search(/\r?\n\r?\n/) + 2);
      const text = body
        .split(/\r?\n/)
        .filter((line) => !line.startsWith(">"))
        .join("\n")
        .replace(/\r/g, "")
        .replace(/\n{3,}/g, "\n\n")
        .slice(0, 4000)
        .trim();
      return { subject: message.envelope?.subject ?? "", text };
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
}

/** Whether a scan is possible at all, for the health endpoint. */
export function available(env: NodeJS.ProcessEnv = process.env): boolean {
  return readConfig(env) !== undefined;
}
