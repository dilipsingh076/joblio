import { ImapFlow, type MessageStructureObject } from "imapflow";
import { isHosted } from "./auth.js";
import { DEFAULT_PROFILE_ID } from "./db.js";
import { withReplyScanSlot } from "./limits.js";
import * as store from "./store.js";
import { companyMailboxStatus } from "./mail.js";
import {
  envImapConfig,
  explainImapError,
  findMailbox,
  imapConfigFor,
  resolveMailboxes,
} from "./mailboxes.js";
import * as outreach from "./outreach/index.js";
import { loadProfile } from "./profile.js";
import { isCompanyProfile, listProfiles, readCompanyData } from "./profiles.js";
import { applyKind } from "./pipeline.js";
import {
  bouncedAddresses,
  isPermanentBounce,
  classifyReply,
  isBounce,
  isOptOutReply,
  newText,
  repliesTo,
} from "./replies.js";
import * as suppression from "./suppression.js";
import type { ReplyKind } from "./types.js";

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
 * PRIVACY. Listing reads envelopes only. The text of a message is read for two
 * cases alone: an answer matched to one of your applications (to sort it) and a
 * bounce notice (to find the dead address). Nothing here sends, deletes, moves or
 * marks anything: every folder is opened read-only.
 */

export interface InboxConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  accountId?: string;
  from?: string;
}

/** Minimal IMAP surface used by scanning so tests can inject a fake client without network access. */
export interface ImapClientLike {
  connect(): Promise<unknown>;
  logout(): Promise<unknown>;
  list(): Promise<Array<{ path: string; specialUse?: string; flags: Set<string> }>>;
  getMailboxLock(path: string, options?: { readOnly?: boolean }): Promise<{ release(): void }>;
  fetch(
    range: { since: Date },
    query: { envelope?: boolean; uid?: boolean },
  ): AsyncIterable<{ uid: number; envelope?: { from?: unknown; to?: unknown; subject?: string; date?: Date } }>;
  fetchOne(
    uid: string,
    query: { bodyStructure?: boolean; headers?: string[]; source?: boolean; envelope?: boolean },
    options?: { uid?: boolean },
  ): Promise<{
    bodyStructure?: MessageStructureObject;
    headers?: Buffer | string;
    source?: Buffer | string;
    envelope?: { from?: unknown; subject?: string; date?: Date };
  } | false>;
  download(
    uid: string,
    part: string,
    options?: { uid?: boolean; maxBytes?: number },
  ): Promise<{ content: AsyncIterable<Buffer | Uint8Array> }>;
}

type ImapFactory = (config: InboxConfig) => ImapClientLike;
let imapFactory: ImapFactory | undefined;

/** Replaces IMAP client creation for tests so no test can ever contact a real mail server. */
export function setImapFactoryForTesting(factory: ImapFactory | undefined): void {
  imapFactory = factory;
}

/**
 * ImapFlow reports a dropped or timed-out connection as an 'error' event, and
 * Node ends the whole process when nobody is listening. The pending command
 * still fails on its own, so callers see the failure where they await it.
 */
export function guardImap<T extends NodeJS.EventEmitter>(client: T): T {
  client.on("error", (error: Error) => console.warn(`mailbox connection lost: ${error.message}`));
  return client;
}

function createImapClient(config: InboxConfig): ImapClientLike {
  if (imapFactory) return imapFactory(config);
  return guardImap(new ImapFlow({
    host: config.host,
    port: config.port,
    secure: true,
    auth: { user: config.user, pass: config.pass },
    logger: false,
    emitLogs: false,
  })) as unknown as ImapClientLike;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): InboxConfig | undefined {
  if (isHosted(env)) return undefined;
  return envImapConfig("1", env);
}

export class InboxError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "InboxError";
    this.status = status;
  }
}

/** Opens a mailbox, or says in plain words which one could not be opened and why. */
async function openMailbox(config: InboxConfig): Promise<ImapClientLike> {
  const client = createImapClient(config);
  try {
    await client.connect();
  } catch (error) {
    // A refused login leaves the connection open, and each one counts against the mailbox's limit.
    await client.logout().catch(() => {});
    throw new InboxError(`Could not read ${config.user}. ${explainImapError(error, config.host, config.pass)}`, 502);
  }
  return client;
}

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
  folder: string;
  text?: string;
  replyKind?: ReplyKind;
}

export interface ScanResult {
  scanned: number;
  since: string;
  replies: InboxMatch[];
  bounces: InboxMatch[];
  /** Jobs whose status this scan changed. */
  updated: string[];
  /** Addresses added to the shared suppression list from opt-out replies. */
  suppressed?: string[];
  /** Mailboxes that could not be read, when at least one other could. */
  failed?: string[];
}

function addressOf(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const list = value as Array<{ address?: string }>;
  return (Array.isArray(list) ? list[0]?.address : undefined)?.toLowerCase() ?? "";
}

/** Mailbox ids (raw and canonical) claimed by company profiles, so `me` never scans a company mailbox. */
async function claimedCompanyMailboxIds(env: NodeJS.ProcessEnv = process.env): Promise<Set<string>> {
  const claimed = new Set<string>();
  for (const profile of listProfiles()) {
    if (profile.type !== "company") continue;
    try {
      const { company } = await readCompanyData(profile.id);
      const id = company.mailboxId?.trim();
      if (!id) continue;
      if (/^[2-5]$/.test(id)) claimed.add(id);
      const resolved = findMailbox(profile.id, id, env);
      if (resolved) claimed.add(resolved.id);
    } catch {
      // Skip unreadable company profiles when building `me`'s exclusion set.
    }
  }
  return claimed;
}

/** Builds IMAP config strictly for a dedicated company mailbox (`2`–`5` or `db:<id>`). Never falls back. */
export function companyMailboxInboxConfig(
  mailboxId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  profileId: string = DEFAULT_PROFILE_ID,
): { config?: InboxConfig; problem?: string } {
  const status = companyMailboxStatus(mailboxId, env, profileId);
  if (!status.ok || !status.id || !status.from) {
    return { problem: status.problem ?? "Company mailbox is not configured." };
  }
  const config = imapConfigFor(profileId, status.id, env);
  if (!config) {
    return {
      problem: "IMAP is not configured for this mailbox. Add IMAP settings in Profile → Mailboxes.",
    };
  }
  return { config: { ...config, from: config.from || status.from } };
}

/** Each mailbox belonging to `profileId`. Company profiles only ever read their own mailbox. */
async function mailboxesForProfile(
  profileId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ boxes: InboxConfig[]; ownAddresses: Set<string>; senderName: string; isCompany: boolean }> {
  if (profileId !== DEFAULT_PROFILE_ID && isCompanyProfile(profileId)) {
    const { company } = await readCompanyData(profileId);
    const { config, problem } = companyMailboxInboxConfig(company.mailboxId, env, profileId);
    if (!config) {
      throw new InboxError(problem ?? "Company mailbox is not configured for inbox scanning.");
    }
    const ownAddresses = new Set(
      [config.from, config.user, company.senderEmail]
        .filter((v): v is string => Boolean(v?.trim()))
        .map((v) => v.trim().toLowerCase()),
    );
    return {
      boxes: [config],
      ownAddresses,
      senderName: company.name || "",
      isCompany: true,
    };
  }

  const resolved = resolveMailboxes(profileId, env);
  const claimed = isHosted(env) ? new Set<string>() : await claimedCompanyMailboxIds(env);
  const eligible = resolved.filter((m) => {
    if (claimed.has(m.id)) return false;
    if (m.legacyIds?.some((lid) => claimed.has(lid))) return false;
    return m.source === "db" || !m.problem;
  });

  const boxes: InboxConfig[] = [];
  for (const m of eligible) {
    const cfg = imapConfigFor(profileId, m.id, env);
    if (cfg) boxes.push(cfg);
  }
  if (!isHosted(env) && boxes.length === 0) {
    const legacyImap = readConfig(env);
    if (legacyImap && !claimed.has("1")) boxes.push(legacyImap);
  }

  const ownAddresses = new Set(
    [
      ...boxes.flatMap((b) => [b.from, b.user]),
      ...eligible.map((m) => m.from),
    ]
      .filter((v): v is string => Boolean(v?.trim()))
      .map((v) => v.trim().toLowerCase()),
  );
  const senderName = (await loadProfile(profileId)).sender.name;
  return { boxes, ownAddresses, senderName, isCompany: false };
}

const lastByProfile = new Map<string, { at: string; error?: string }>();
export const lastScan = (profileId = DEFAULT_PROFILE_ID) => lastByProfile.get(profileId);
const runningByProfile = new Map<string, Promise<ScanResult>>();

/**
 * Finds replies and bounces since the first email went out.
 *
 * Scoped strictly to `profileId`: company profiles read only their own mailbox
 * with that mailbox's own credentials, and never touch `me`'s records or outreach.
 * Opt-out replies ("stop", "unsubscribe") are added to the shared suppression list.
 */
export function scan(
  options: { sinceDays?: number; apply?: boolean; profileId?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<ScanResult> {
  const profileId = options.profileId ?? DEFAULT_PROFILE_ID;
  const existing = runningByProfile.get(profileId);
  if (existing) return existing;
  const task = runScan({ ...options, profileId })
    .then(
      (result) => {
        if (options.apply !== false) {
          const error = result.failed?.join(" ");
          lastByProfile.set(profileId, { at: new Date().toISOString(), ...(error ? { error } : {}) });
        }
        return result;
      },
      (error: Error) => {
        lastByProfile.set(profileId, { at: new Date().toISOString(), error: error.message });
        throw error;
      },
    )
    .finally(() => runningByProfile.delete(profileId));
  runningByProfile.set(profileId, task);
  return task;
}

/**
 * Before chasing someone: look again, unless we just did. Every mailbox must have been read: the answer may be
 * in the one that could not be.
 */
export async function ensureFresh(maxAgeMs = 5 * 60_000, profileId = DEFAULT_PROFILE_ID): Promise<void> {
  const last = lastByProfile.get(profileId);
  if (last && !last.error && Date.now() - Date.parse(last.at) < maxAgeMs) return;
  const { failed } = await scan({ profileId });
  if (failed?.length) throw new InboxError(failed.join(" "), 502);
}

/**
 * Where an answer can be. Gmail's "All Mail" holds everything, archived and
 * labelled, but not Spam; other servers get every folder that is not outgoing.
 */
async function foldersToRead(client: ImapClientLike, listed?: Awaited<ReturnType<ImapClientLike["list"]>>): Promise<string[]> {
  const boxes = listed ?? (await client.list());
  const find = (use: string) => boxes.find((b) => b.specialUse === use)?.path;
  const all = find("\\All");
  if (all) return [all, find("\\Junk")].filter((p): p is string => Boolean(p));
  return boxes
    .filter((b) => !b.flags.has("\\Noselect") && !["\\Sent", "\\Drafts", "\\Trash"].includes(b.specialUse ?? ""))
    .map((b) => b.path);
}

/** Tags are about to be stripped, which would lose where each link goes. */
export function keepLinks(html: string): string {
  return html.replace(/<a\b[^>]*?href\s*=\s*["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, url: string, inner: string) => {
    const label = inner.replace(/<[^>]+>/g, "").trim();
    const href = url.replace(/&amp;/g, "&");
    return !label || label.replace(/&amp;/g, "&") === href ? href : `${label} (${href})`;
  });
}

/** The readable text of one message, decoded by the server library, quotes removed. */
async function readText(
  client: ImapClientLike,
  uid: number,
  maxChars = 4000,
): Promise<{ text: string; automatic: boolean }> {
  const message = await client.fetchOne(
    String(uid),
    { bodyStructure: true, headers: ["auto-submitted", "x-autoreply", "precedence"] },
    { uid: true },
  );
  if (!message || !message.bodyStructure) return { text: "", automatic: false };
  const headers = message.headers?.toString("utf8") ?? "";
  const automatic = /auto-submitted:\s*auto-|x-autoreply:|precedence:\s*auto_reply/i.test(headers);

  const parts: MessageStructureObject[] = [];
  const walk = (node: MessageStructureObject) => (node.childNodes ? node.childNodes.forEach(walk) : parts.push(node));
  walk(message.bodyStructure);
  const plain = parts.find((p) => p.type === "text/plain");
  const html = parts.find((p) => p.type === "text/html");
  const part = plain ?? html;
  if (!part) return { text: "", automatic };

  const download = async (node: MessageStructureObject) => {
    const { content } = await client.download(String(uid), node.part ?? "1", { uid: true, maxBytes: 100_000 });
    const chunks: Buffer[] = [];
    for await (const chunk of content) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  };
  let body = await download(part);
  // A plain part often says "click here" and leaves the address in the HTML one.
  let links: string[] = [];
  if (plain && html && /\b(?:click|here|link|schedule|apply|form|book)\b/i.test(body) && !/https?:\/\//i.test(body)) {
    const source = (await download(html)).replace(/<blockquote[\s\S]*?<\/blockquote>/gi, "");
    links = [...new Set([...source.matchAll(/<a\b[^>]*?href\s*=\s*["'](https?:\/\/[^"']+)["']/gi)].map((m) => m[1]!.replace(/&amp;/g, "&")))].slice(0, 8);
  }
  if (part.type === "text/html") {
    body = keepLinks(body.replace(/<(style|script|blockquote)[\s\S]*?<\/\1>/gi, ""))
      .replace(/<(?:br|\/p|\/div)[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&#39;|&rsquo;/g, "'")
      .replace(/&amp;/g, "&");
  }
  const text = newText(body).slice(0, maxChars);
  return { text: links.length ? `${text}\n\nLinks:\n${links.join("\n")}` : text, automatic };
}

async function runScan(options: {
  sinceDays?: number;
  apply?: boolean;
  profileId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ScanResult> {
  const { profileId } = options;
  const env = options.env ?? process.env;
  const { boxes, ownAddresses: own, senderName, isCompany } = await mailboxesForProfile(profileId, env);
  if (boxes.length === 0) {
    throw new InboxError(
      "no mailbox with IMAP configured — add a mailbox with IMAP settings in Profile → Mailboxes",
    );
  }

  const jobs = await store.load(profileId);
  const sent = jobs.filter((job) => job.sentAt && job.contactEmail);
  const contacts = isCompany ? [] : await outreach.sentContacts(profileId);
  const dates = [...sent.map((j) => j.sentAt!), ...contacts.map((c) => c.sentAt!)].map(Date.parse);
  if (dates.length === 0) {
    return { scanned: 0, since: new Date().toISOString(), replies: [], bounces: [], updated: [], suppressed: [] };
  }
  // Back to the first send, but never more than a year.
  const since = options.sinceDays
    ? new Date(Date.now() - options.sinceDays * 86_400_000)
    : new Date(Math.max(Math.min(...dates) - 86_400_000, Date.now() - 365 * 86_400_000));
  const addresses = [...new Set([...sent.map((j) => j.contactEmail!), ...contacts.map((c) => c.email)]
    .map((a) => a.trim().toLowerCase()))];

  const replies: InboxMatch[] = [];
  const bounces: InboxMatch[] = [];
  const contactReplies = new Set<string>();
  const contactBounces = new Set<string>();
  /** Addresses that are dead for good, with the date of the notice. */
  const deadAddresses = new Map<string, string>();
  const optOutAddresses = new Set<string>();
  const optOutJobDates = new Map<string, string>();
  let scanned = 0;

  const readMailbox = async (config: InboxConfig) => {
    const client = await openMailbox(config);
    try {
      for (const folder of await foldersToRead(client)) {
        const lock = await client.getMailboxLock(folder, { readOnly: true });
        try {
          const notices: Array<{ uid: number; from: string; subject: string; date: string }> = [];
          const found: InboxMatch[] = [];
          const foundContacts: Array<{ uid: number; from: string; subject: string }> = [];
          for await (const message of client.fetch({ since }, { envelope: true, uid: true })) {
            scanned++;
            const envelope = message.envelope;
            if (!envelope) continue;
            const head = {
              from: addressOf(envelope.from),
              subject: envelope.subject ?? "",
              date: (envelope.date ?? new Date()).toISOString(),
            };
            if (own.has(head.from)) continue;
            if (isBounce(head)) {
              notices.push({ uid: message.uid, ...head });
              continue;
            }
            for (const job of repliesTo(head, sent, senderName)) {
              found.push({ jobId: job.id, role: job.role, address: job.contactEmail!.toLowerCase(), kind: "reply", ...head, uid: message.uid, folder });
            }
            if (!isCompany && contacts.some((c) => c.email === head.from && Date.parse(head.date) >= Date.parse(c.sentAt!))) {
              contactReplies.add(head.from);
              foundContacts.push({ uid: message.uid, from: head.from, subject: head.subject });
            }
          }
          // Fetched after the loop: IMAP cannot run a second command while listing.
          const read = new Map<number, { text: string; automatic: boolean }>();
          for (const match of found) {
            const body = read.get(match.uid) ?? (await readText(client, match.uid));
            read.set(match.uid, body);
            replies.push({ ...match, text: body.text, replyKind: classifyReply(match.subject, body.text, body.automatic) });
            if (isOptOutReply(match.subject, body.text)) {
              optOutAddresses.add(match.address);
              if (match.from && match.from !== match.address) optOutAddresses.add(match.from);
              const existingOptOut = optOutJobDates.get(match.jobId);
              if (!existingOptOut || Date.parse(match.date) > Date.parse(existingOptOut)) {
                optOutJobDates.set(match.jobId, match.date);
              }
            }
          }
          for (const contactMatch of foundContacts) {
            const body = read.get(contactMatch.uid) ?? (await readText(client, contactMatch.uid));
            read.set(contactMatch.uid, body);
            if (isOptOutReply(contactMatch.subject, body.text)) {
              optOutAddresses.add(contactMatch.from);
            }
          }
          for (const { uid, ...head } of notices) {
            const message = await client.fetchOne(String(uid), { source: true }, { uid: true });
            if (!message || !message.source) continue;
            const source = message.source.toString("utf8");
            const permanent = isPermanentBounce(source);
            for (const address of bouncedAddresses(source, addresses)) {
              if (permanent) deadAddresses.set(address, head.date);
              if (!isCompany) contactBounces.add(address);
              for (const job of sent.filter((j) => j.contactEmail!.trim().toLowerCase() === address)) {
                bounces.push({ jobId: job.id, role: job.role, address, kind: "bounce", ...head, uid, folder });
              }
            }
          }
        } finally {
          lock.release();
        }
      }
    } finally {
      await client.logout().catch(() => {});
    }
  };

  // One mailbox that cannot be read must not hide the answers in the others.
  const failed: string[] = [];
  for (const config of boxes) {
    try {
      await readMailbox(config);
    } catch (error) {
      failed.push(
        error instanceof InboxError
          ? error.message
          : `Could not finish reading ${config.user}. ${explainImapError(error, config.host, config.pass)}`,
      );
    }
  }
  if (failed.length === boxes.length) throw new InboxError(failed.join(" "), 502);

  // One row per job: a thread of five answers is still one reply. The newest
  // message a person wrote counts; an acknowledgement only if there is nothing else.
  const onePerJob = (matches: InboxMatch[]) => {
    const weight = (m: InboxMatch) => (m.replyKind === "automatic" ? 0 : 1);
    const sorted = [...matches].sort((a, b) => weight(a) - weight(b) || Date.parse(a.date) - Date.parse(b.date));
    return [...new Map(sorted.map((m) => [m.jobId, m])).values()];
  };

  const updated: string[] = [];
  const suppressed: string[] = [];
  if (options.apply !== false) {
    // Shared suppression list: any opt-out reply blocks BOTH `me` and all company profiles.
    for (const address of optOutAddresses) {
      try {
        const res = suppression.add({
          address,
          reason: "Opt-out reply detected",
          source: "opt-out-reply",
          profileId,
        });
        if (res.added) suppressed.push(res.entry.address);
      } catch {
        // Ignore malformed sender address; valid lead address is still added.
      }
    }
    for (const [address, date] of deadAddresses) suppression.addBounced(address, date, profileId);
    const optOutUpdated = new Set<string>();
    for (const reply of onePerJob(replies)) {
      const job = jobs.find((j) => j.id === reply.jobId);
      if (!job) continue;
      const pointer = {
        replyUid: reply.uid,
        replyFolder: reply.folder,
        replySubject: reply.subject,
        replyFrom: reply.from,
      };
      const optOutDate = optOutJobDates.get(reply.jobId);
      const seen = {
        replyAt: reply.date,
        replyText: reply.text?.slice(0, 700),
        ...pointer,
        ...(optOutDate && !job.optedOutAt ? { optedOutAt: optOutDate } : {}),
      };
      // Nothing new, or you have already said what it is (still backfill missing pointer / opt-out).
      if (job.replyKind && job.replyAt && Date.parse(reply.date) <= Date.parse(job.replyAt)) {
        const sameReply = Date.parse(reply.date) === Date.parse(job.replyAt);
        const patch: Partial<typeof job> = {};
        if (sameReply && !job.replyUid) Object.assign(patch, pointer);
        if (optOutDate && !job.optedOutAt) {
          patch.optedOutAt = optOutDate;
          optOutUpdated.add(job.id);
        }
        if (Object.keys(patch).length > 0) {
          await store.update(job.id, patch, profileId);
          updated.push(job.id);
        }
        continue;
      }
      // A later acknowledgement does not undo an answer from a person (still record opt-out if detected).
      if (reply.replyKind === "automatic" && job.replyKind && job.replyKind !== "automatic") {
        if (optOutDate && !job.optedOutAt) {
          await store.update(job.id, { optedOutAt: optOutDate }, profileId);
          optOutUpdated.add(job.id);
          updated.push(job.id);
        }
        continue;
      }
      const kind = job.replyKindByUser && job.replyKind ? job.replyKind : reply.replyKind!;
      const change = applyKind({ ...job, ...seen }, kind);
      // A stage you chose, or a rejection you recorded, stays.
      if (job.status === "REJECTED" && kind !== "automatic") Object.assign(change, { status: "REJECTED", stage: "rejected" });
      if (job.stage === "offer") Object.assign(change, { stage: "offer", status: "REPLIED" });
      await store.update(job.id, { ...seen, ...change }, profileId);
      if (optOutDate && !job.optedOutAt) optOutUpdated.add(job.id);
      updated.push(job.id);
    }
    for (const [jobId, date] of optOutJobDates) {
      if (optOutUpdated.has(jobId)) continue;
      const job = jobs.find((j) => j.id === jobId);
      if (!job || job.optedOutAt) continue;
      await store.update(job.id, { optedOutAt: date }, profileId);
      if (!updated.includes(job.id)) updated.push(job.id);
    }
    for (const bounce of bounces) {
      const job = jobs.find((j) => j.id === bounce.jobId);
      if (!job || updated.includes(job.id)) continue;
      if (job.bouncedAt) {
        if (!job.bounceUid) {
          await store.update(job.id, { bounceUid: bounce.uid, bounceFolder: bounce.folder }, profileId);
          updated.push(job.id);
        }
        continue;
      }
      await store.update(job.id, {
        bouncedAt: bounce.date,
        bounceUid: bounce.uid,
        bounceFolder: bounce.folder,
        lastError: `mail to ${bounce.address} bounced — the address may be dead`,
      }, profileId);
      updated.push(job.id);
    }
    if (!isCompany) await outreach.markAnswered([...contactReplies], [...contactBounces], profileId);
  }

  return {
    scanned,
    since: since.toISOString(),
    replies: onePerJob(replies),
    bounces: onePerJob(bounces),
    updated,
    suppressed,
    ...(failed.length > 0 ? { failed } : {}),
  };
}

export interface ThreadMessage {
  id: string;
  direction: "out" | "in";
  from: string;
  to: string;
  date: string;
  subject: string;
  text: string;
  automatic: boolean;
}

const THREAD_LIMIT = 30;

/** Fetches both sides of a conversation read-only by recipient address(es), oldest first. */
async function fetchThreadByAddresses(
  theirs: Set<string>,
  since: Date,
  boxes: InboxConfig[],
  ownAddresses: Set<string>,
): Promise<ThreadMessage[]> {
  const query = { since, or: [...theirs].flatMap((a) => [{ from: a }, { to: a }]) };
  const found = new Map<string, ThreadMessage>();
  for (const config of boxes) {
    const client = await openMailbox(config);
    try {
      const all = await client.list();
      const folders = await foldersToRead(client, all);
      // Gmail's "All Mail" already holds what we sent; other servers keep it apart.
      const sentBox = all.some((b) => b.specialUse === "\\All") ? undefined : all.find((b) => b.specialUse === "\\Sent")?.path;
      for (const folder of sentBox ? [...folders, sentBox] : folders) {
        const lock = await client.getMailboxLock(folder, { readOnly: true });
        try {
          const heads: Array<Omit<ThreadMessage, "text" | "automatic"> & { uid: number }> = [];
          for await (const message of client.fetch(query, { envelope: true, uid: true })) {
            const envelope = message.envelope;
            if (!envelope) continue;
            const from = addressOf(envelope.from);
            const to = addressOf(envelope.to);
            const out = ownAddresses.has(from);
            if (!(out ? theirs.has(to) : theirs.has(from))) continue;
            const date = (envelope.date ?? new Date()).toISOString();
            const subject = envelope.subject ?? "";
            heads.push({ id: `${from}|${date}|${subject}`, direction: out ? "out" : "in", from, to, date, subject, uid: message.uid });
          }
          for (const { uid, ...head } of heads.slice(-THREAD_LIMIT)) {
            if (found.has(head.id)) continue;
            const body = await readText(client, uid);
            found.set(head.id, { ...head, ...body });
          }
        } finally {
          lock.release();
        }
      }
    } finally {
      await client.logout().catch(() => {});
    }
  }
  return [...found.values()].sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
}

/** Both sides of the conversation about one application, oldest first. Read-only. */
export async function fetchThread(
  jobId: string,
  profileId = DEFAULT_PROFILE_ID,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ messages: ThreadMessage[] }> {
  const { boxes, ownAddresses } = await mailboxesForProfile(profileId, env);
  const job = await store.get(jobId, profileId);
  if (!job) throw new InboxError("Job not found in this profile.", 404);
  if (!job.sentAt || !job.contactEmail) return { messages: [] };
  const theirs = new Set(
    [job.contactEmail, job.replyFrom].filter((v): v is string => Boolean(v)).map((v) => v.trim().toLowerCase()),
  );
  // A day of slack: an older conversation with the same address is not about this application.
  const since = new Date(Date.parse(job.sentAt) - 86_400_000);
  const messages = await fetchThreadByAddresses(theirs, since, boxes, ownAddresses);
  return { messages: messages.slice(-THREAD_LIMIT) };
}

/**
 * Our sent outreach message plus any replies fetched read-only by address.
 * Personal profile only.
 */
export async function fetchOutreachThread(
  email: string,
  profileId = DEFAULT_PROFILE_ID,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ messages: ThreadMessage[] }> {
  if (profileId !== DEFAULT_PROFILE_ID || isCompanyProfile(profileId)) {
    throw new InboxError("Outreach threads are only available for the personal profile.", 403);
  }
  const normalized = email.trim().toLowerCase();
  if (!normalized) throw new InboxError("An outreach contact email is required.", 400);

  const sent = await outreach.sentMessageFor(normalized, profileId);
  if (!sent || !sent.contact.sentAt) {
    throw new InboxError("Sent outreach contact not found.", 404);
  }

  const { boxes, ownAddresses } = await mailboxesForProfile(profileId, env);
  const outreachBubble: ThreadMessage = {
    id: `outreach|${normalized}|${sent.contact.sentAt}`,
    direction: "out",
    from: boxes[0]?.from || boxes[0]?.user || "",
    to: sent.contact.email,
    date: sent.contact.sentAt,
    subject: sent.subject,
    text: sent.body,
    automatic: false,
  };

  if (boxes.length === 0) {
    return { messages: [outreachBubble] };
  }

  const sentMs = Date.parse(sent.contact.sentAt);
  const since = new Date(sentMs - 86_400_000);
  const imapMessages = await fetchThreadByAddresses(new Set([normalized]), since, boxes, ownAddresses);
  const normSubj = (s: string) => s.trim().toLowerCase().replace(/^re:\s*/i, "");
  const hasSameSent = imapMessages.some(
    (m) =>
      m.direction === "out" &&
      normSubj(m.subject) === normSubj(sent.subject) &&
      Math.abs(Date.parse(m.date) - sentMs) <= 3_600_000,
  );
  const combined = hasSameSent ? imapMessages : [outreachBubble, ...imapMessages];
  combined.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  return { messages: combined.slice(-THREAD_LIMIT) };
}

/** Handles POST /api/inbox/thread for either a job conversation or a sent outreach contact. */
export async function resolveThreadRequest(
  body: { jobId?: unknown; outreachEmail?: unknown },
  profileId = DEFAULT_PROFILE_ID,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ messages: ThreadMessage[] }> {
  const outreachEmail = typeof body.outreachEmail === "string" ? body.outreachEmail.trim() : "";
  if (outreachEmail) {
    return fetchOutreachThread(outreachEmail, profileId, env);
  }
  const jobId = typeof body.jobId === "string" ? body.jobId.trim() : "";
  return fetchThread(jobId, profileId, env);
}

export interface FetchMessageOptions {
  jobId?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * The text of one message, for reading or drafting an answer to it.
 *
 * For company profiles, this is strictly scoped to:
 *   1. that company's own dedicated mailbox (2–5), never the personal mailbox;
 *   2. a sent job belonging to that profile;
 *   3. an allowed inbox folder (never Sent/Drafts/Trash); and
 *   4. a message whose IMAP envelope/bounce matches that job.
 */
export async function fetchMessageBody(
  uid: number,
  folder: string | undefined = undefined,
  profileId = DEFAULT_PROFILE_ID,
  options: FetchMessageOptions = {},
): Promise<{ subject: string; text: string; from?: string; date?: string }> {
  const env = options.env ?? process.env;
  const { boxes, ownAddresses, senderName, isCompany } = await mailboxesForProfile(profileId, env);
  const config = boxes[0];
  if (!config) throw new InboxError("no mailbox credentials configured");

  if (!isCompany) {
    const targetFolder = folder ?? "INBOX";
    const client = await openMailbox(config);
    try {
      const lock = await client.getMailboxLock(targetFolder, { readOnly: true });
      try {
        const message = await client.fetchOne(String(uid), { envelope: true }, { uid: true });
        if (!message) throw new InboxError("that message is no longer there", 404);
        return {
          subject: message.envelope?.subject ?? "",
          text: (await readText(client, uid, 20_000)).text,
        };
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => {});
    }
  }

  let sentCandidates: Awaited<ReturnType<typeof store.load>>;
  let defaultFolder: string | undefined;
  if (options.jobId) {
    const job = await store.get(options.jobId, profileId);
    if (!job) throw new InboxError("Job not found in this profile.", 404);
    if (!job.sentAt || !job.contactEmail) {
      throw new InboxError("This job has not been emailed from this profile.", 403);
    }
    const hasStoredPointer = job.replyUid !== undefined || job.bounceUid !== undefined;
    if (hasStoredPointer) {
      const matchesReply =
        job.replyUid === uid && (!folder || !job.replyFolder || job.replyFolder === folder);
      const matchesBounce =
        job.bounceUid === uid && (!folder || !job.bounceFolder || job.bounceFolder === folder);
      if (!matchesReply && !matchesBounce) {
        throw new InboxError("This message does not belong to that job in this profile.", 403);
      }
      defaultFolder = matchesReply ? job.replyFolder : job.bounceFolder;
    }
    sentCandidates = [job];
  } else {
    const allJobs = await store.load(profileId);
    sentCandidates = allJobs.filter((job) => {
      if (!job.sentAt || !job.contactEmail) return false;
      const matchesReply =
        job.replyUid === uid && (!folder || !job.replyFolder || job.replyFolder === folder);
      const matchesBounce =
        job.bounceUid === uid && (!folder || !job.bounceFolder || job.bounceFolder === folder);
      return matchesReply || matchesBounce;
    });
    if (sentCandidates.length === 0) {
      throw new InboxError("This message is not linked to a sent job in this profile.", 403);
    }
    const first = sentCandidates[0]!;
    defaultFolder = first.replyUid === uid ? first.replyFolder : first.bounceFolder;
  }

  const targetFolder = folder ?? defaultFolder ?? "INBOX";
  const client = await openMailbox(config);
  try {
    const allowedFolders = await foldersToRead(client);
    if (!allowedFolders.includes(targetFolder)) {
      throw new InboxError("Folder is not permitted for company mailbox reading.", 403);
    }
    const lock = await client.getMailboxLock(targetFolder, { readOnly: true });
    try {
      const message = await client.fetchOne(String(uid), { envelope: true }, { uid: true });
      if (!message || !message.envelope) {
        throw new InboxError("that message is no longer there", 404);
      }
      const head = {
        from: addressOf(message.envelope.from),
        subject: message.envelope.subject ?? "",
        date: (message.envelope.date ?? new Date()).toISOString(),
      };
      if (ownAddresses.has(head.from)) {
        throw new InboxError("Cannot read own outgoing messages here.", 403);
      }

      if (repliesTo(head, sentCandidates, senderName).length > 0) {
        const body = await readText(client, uid, 20_000);
        return { subject: head.subject, text: body.text, from: head.from, date: head.date };
      }

      if (isBounce(head)) {
        const raw = await client.fetchOne(String(uid), { source: true }, { uid: true });
        const sourceText = raw && raw.source ? raw.source.toString("utf8") : "";
        const candidateAddresses = [
          ...new Set(sentCandidates.map((j) => j.contactEmail!.trim().toLowerCase())),
        ];
        if (sourceText && bouncedAddresses(sourceText, candidateAddresses).length > 0) {
          const parsed = await readText(client, uid, 20_000);
          return {
            subject: head.subject,
            text: parsed.text || newText(sourceText).slice(0, 20_000),
            from: head.from,
            date: head.date,
          };
        }
      }

      throw new InboxError("This message does not match any sent job in this profile.", 403);
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
}

/** Whether a scan is possible at all, for the health endpoint. */
export function available(
  env: NodeJS.ProcessEnv = process.env,
  profileId: string = DEFAULT_PROFILE_ID,
): boolean {
  if (resolveMailboxes(profileId, env).some((m) => imapConfigFor(profileId, m.id, env) !== undefined)) {
    return true;
  }
  return !isHosted(env) && readConfig(env) !== undefined;
}

/** Whether a company's dedicated mailbox can be scanned over IMAP. */
export function companyInboxAvailable(
  mailboxId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  profileId: string = DEFAULT_PROFILE_ID,
): boolean {
  return companyMailboxInboxConfig(mailboxId, env, profileId).config !== undefined;
}

/**
 * Scans configured mailboxes for each profile. Read-only; one failure never stops the others.
 * In hosted mode, only per-profile DB mailboxes with IMAP are ever scanned (never `.env`).
 */
export async function scanConfiguredProfiles(
  options: { env?: NodeJS.ProcessEnv; onError?: (profileId: string, error: Error) => void } = {},
): Promise<{ checked: string[]; failed: Array<{ profileId: string; error: string }> }> {
  const env = options.env ?? process.env;
  const targets: string[] = [];
  const checked: string[] = [];
  const failed: Array<{ profileId: string; error: string }> = [];

  if (isHosted(env)) {
    for (const profile of listProfiles()) {
      try {
        if (profile.type === "company") {
          const { company } = await readCompanyData(profile.id);
          if (companyInboxAvailable(company.mailboxId, env, profile.id)) {
            targets.push(profile.id);
          }
        } else if (available(env, profile.id)) {
          targets.push(profile.id);
        }
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        failed.push({ profileId: profile.id, error: err.message });
        options.onError?.(profile.id, err);
      }
    }
  } else {
    const claimed = await claimedCompanyMailboxIds(env);
    const hasPersonalImap = resolveMailboxes(DEFAULT_PROFILE_ID, env).some((m) => {
      if (claimed.has(m.id)) return false;
      if (m.legacyIds?.some((lid) => claimed.has(lid))) return false;
      if (m.source === "env" && m.problem) return false;
      return imapConfigFor(DEFAULT_PROFILE_ID, m.id, env) !== undefined;
    });
    if (readConfig(env) || hasPersonalImap) {
      targets.push(DEFAULT_PROFILE_ID);
    }

    for (const profile of listProfiles()) {
      if (profile.id === DEFAULT_PROFILE_ID) continue;
      try {
        if (profile.type === "company") {
          const { company } = await readCompanyData(profile.id);
          if (companyInboxAvailable(company.mailboxId, env, profile.id)) {
            targets.push(profile.id);
          }
        } else if (
          resolveMailboxes(profile.id, env).some(
            (m) => m.source === "db" && imapConfigFor(profile.id, m.id, env) !== undefined,
          )
        ) {
          targets.push(profile.id);
        }
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        failed.push({ profileId: profile.id, error: err.message });
        options.onError?.(profile.id, err);
      }
    }
  }

  const scanOne = async (profileId: string) => {
    const report = (err: Error) => {
      failed.push({ profileId, error: err.message });
      options.onError?.(profileId, err);
    };
    try {
      const result = await scan({ profileId, env });
      checked.push(profileId);
      for (const message of result.failed ?? []) report(new InboxError(message, 502));
    } catch (error) {
      report(error instanceof Error ? error : new Error(String(error)));
    }
  };
  if (isHosted(env)) {
    await Promise.all(targets.map((profileId) => withReplyScanSlot(() => scanOne(profileId))));
  } else {
    for (const profileId of targets) await scanOne(profileId);
  }

  return { checked, failed };
}
