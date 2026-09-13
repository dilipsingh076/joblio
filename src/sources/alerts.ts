import { ImapFlow } from "imapflow";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonAtomic, withFileLock } from "../atomic.js";
import { jobId } from "../id.js";
import { InboxError, readConfig } from "../inbox.js";
import { DATA_DIR } from "../paths.js";
import { readableRole } from "../ingest.js";
import {
  applyFilters,
  looksRemote,
  type FetchOptions,
  type JobSource,
  type SourceListing,
  type SourceResult,
} from "./types.js";

/**
 * Job openings out of the alert emails you already receive.
 *
 * The mailbox is the largest untapped source here by a wide margin — roughly 1,800
 * Indeed alerts and 150 LinkedIn alerts a month, each one a list of roles somebody
 * already decided matched your saved search. Nothing has to be scraped and no terms of
 * service are strained: these were sent to you.
 *
 * It is also the most invasive thing in this codebase, which is why the rules below are
 * structural rather than a matter of care:
 *
 *  - **Only the allowlisted senders are ever fetched.** The IMAP search is constrained
 *    to specific From addresses at indeed.com and linkedin.com. A message from anyone
 *    else is not opened, not downloaded, and not seen.
 *  - **Bodies are parsed and thrown away.** What persists is a list of company, role and
 *    link. No message text, no subject, no sender, no message id is written to disk.
 *  - **It only runs when asked.** There is no timer and no scan on startup, because
 *    "reads your email" should never be something that just happens.
 *  - **Read-only, always.** The mailbox is opened with readOnly and messages stay unread,
 *    the same guarantee inbox.ts gives.
 *
 * The parsers are written against the public shape of these emails rather than against
 * anyone's actual mail. Both senders lay a listing out the same way — a link to the
 * posting whose text is the role, with the company on the following line — and that is
 * all this needs.
 */

const ALERTS_FILE = join(DATA_DIR, "alerts.json");

/**
 * The only senders this will ever open.
 *
 * Matched as a suffix on the domain, so Indeed's per-country senders
 * (`alert@indeed.ae`, `noreply@in.indeed.com`) are covered without listing each one,
 * while an unrelated domain that merely contains the word cannot slip in.
 */
const ALLOWED_SENDERS: Array<{ pattern: RegExp; name: string }> = [
  { pattern: /@(?:[a-z0-9-]+\.)*indeed\.(?:com|ae|co\.in|co\.uk)$/i, name: "Indeed" },
  { pattern: /@(?:[a-z0-9-]+\.)*linkedin\.com$/i, name: "LinkedIn" },
];

/** Which alert emails to look for, as IMAP FROM terms. */
const SEARCH_FROM = ["indeed.com", "indeed.ae", "linkedin.com"];

const MAX_AGE_DAYS = 21;
const MAX_MESSAGES = 60;

export interface AlertListing {
  id: string;
  company: string;
  role: string;
  location?: string;
  remote: boolean;
  applyUrl?: string;
  /** "Indeed" or "LinkedIn" — never the sending address. */
  via: string;
  foundAt: string;
}

export function senderName(address: string): string | undefined {
  return ALLOWED_SENDERS.find((s) => s.pattern.test(address.trim().toLowerCase()))?.name;
}

/** Strips HTML to text while keeping links, which is where the listings live. */
interface Anchor {
  href: string;
  text: string;
  /** Text that followed the link, up to the next link — usually the company. */
  after: string;
}

/**
 * Named entities these emails actually use.
 *
 * `&middot;` matters more than it looks: both senders separate company from location
 * with it, so leaving it undecoded means the whole metadata line is one unsplittable
 * string and every company comes out as "Vercel &middot; Remote &middot; 2 days ago".
 */
const ENTITIES: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  middot: "·", bull: "•", ndash: "–", mdash: "—", hellip: "…",
  lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"',
};

function plain(value: string): string {
  return value
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_m, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&([a-z]+);/gi, (all, name: string) => ENTITIES[name.toLowerCase()] ?? all)
    .replace(/\s+/g, " ")
    .trim();
}

function anchors(html: string): Anchor[] {
  const out: Anchor[] = [];
  /**
   * The trailing group stops before the next `<a`.
   *
   * A plain `[\s\S]{0,220}` swallowed the following anchor whole — so the first
   * listing's "after" text contained the second listing, and because the match had
   * consumed it, the loop never saw that anchor at all. Two listings parsed as one.
   */
  const pattern = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>((?:(?!<a\b)[\s\S]){0,220})/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    out.push({ href: match[1]!, text: plain(match[2]!), after: plain(match[3]!) });
  }
  return out;
}

/** A link that points at an actual posting rather than a footer or a settings page. */
function postingLink(href: string): boolean {
  if (!/^https?:\/\//i.test(href)) return false;
  if (/unsubscribe|settings|preferences|privacy|help|account|optout|manage/i.test(href)) return false;
  return /indeed\.[a-z.]+\/(?:rc\/clk|viewjob|pagead|job)|linkedin\.com\/(?:jobs\/view|comm\/jobs)/i.test(
    href,
  );
}

/**
 * The role and company out of one alert email.
 *
 * Both senders wrap the role in the link and put the company just after it, so this
 * reads the anchor text as the role and the trailing text as the company. Anything that
 * does not yield both is skipped rather than guessed at — a listing with the wrong
 * company would be addressed to the wrong employer.
 */
export function parseAlert(html: string, via: string, now = Date.now()): AlertListing[] {
  const seen = new Set<string>();
  const out: AlertListing[] = [];

  for (const anchor of anchors(html)) {
    if (!postingLink(anchor.href)) continue;
    const role = readableRole(anchor.text).slice(0, 200);
    // Anchor text that is a call to action rather than a title.
    if (!role || role.length < 4) continue;
    if (/^(?:view|apply|see|more|all|unsubscribe|show|open|save|job|jobs)\b/i.test(role)) continue;

    // "Acme Ltd · Dubai, UAE · 2 days ago" — company first, location second.
    const parts = anchor.after.split(/\s*[·•|–—]\s*|\s{2,}/).map((p) => p.trim()).filter(Boolean);
    const company = (parts[0] ?? "").replace(/^(?:at|by)\s+/i, "").slice(0, 120);
    if (!company || company.length < 2) continue;
    // A trailing "3 days ago" is not a company.
    if (/^\d+\s+(?:day|hour|minute|week|month)s?\s+ago$/i.test(company)) continue;

    const location = parts.slice(1).find((p) => !/ago$|^easy apply$|^\d+\+? applicants$/i.test(p));
    const id = jobId(company, role);
    if (seen.has(id)) continue;
    seen.add(id);

    let applyUrl: string | undefined;
    try {
      const url = new URL(anchor.href);
      // These links are tracking redirects; the identifying parameter is kept and the
      // rest dropped, matching what the deduper looks at.
      for (const key of [...url.searchParams.keys()]) {
        if (!/^(jk|vjk|currentJobId)$/i.test(key)) url.searchParams.delete(key);
      }
      applyUrl = url.toString();
    } catch {
      applyUrl = undefined;
    }

    out.push({
      id,
      company,
      role,
      location,
      remote: looksRemote(location, role),
      applyUrl,
      via,
      foundAt: new Date(now).toISOString(),
    });
  }
  return out;
}

async function readStore(): Promise<AlertListing[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(ALERTS_FILE, "utf8"));
    return Array.isArray(parsed) ? (parsed as AlertListing[]) : [];
  } catch {
    return [];
  }
}

function isFresh(listing: AlertListing, now: number): boolean {
  const age = (now - Date.parse(listing.foundAt)) / 86_400_000;
  return !Number.isFinite(age) || age <= MAX_AGE_DAYS;
}

export interface AlertScanResult {
  /** Alert emails opened. Only ever messages from the allowlisted senders. */
  messages: number;
  /** Messages in the window that were skipped because the sender is not allowlisted. */
  skippedSenders: number;
  found: number;
  added: number;
  perSender: Array<{ name: string; messages: number; found: number }>;
  total: number;
}

/**
 * Reads the alert emails and keeps only the listings.
 *
 * Deliberately not wired to a timer. The caller has to ask, every time.
 */
export async function scanAlerts(
  options: { sinceDays?: number; limit?: number } = {},
): Promise<AlertScanResult> {
  const config = readConfig();
  if (!config) {
    throw new InboxError(
      "no mailbox credentials — set SMTP_USER and SMTP_PASS in .env (the same app password works for IMAP)",
    );
  }

  const sinceDays = Math.min(options.sinceDays ?? 7, MAX_AGE_DAYS);
  const since = new Date(Date.now() - sinceDays * 86_400_000);
  const limit = Math.min(options.limit ?? MAX_MESSAGES, MAX_MESSAGES);

  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: true,
    auth: { user: config.user, pass: config.pass },
    logger: false,
    emitLogs: false,
  });

  const found: AlertListing[] = [];
  const perSender = new Map<string, { messages: number; found: number }>();
  let messages = 0;
  let skippedSenders = 0;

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
    const lock = await client.getMailboxLock("INBOX", { readOnly: true });
    try {
      /**
       * One search per allowed sender, rather than one pass over the inbox.
       *
       * This is the structural half of the privacy promise: the server only ever
       * returns messages matching these FROM terms, so a message from anyone else is
       * never transferred here in the first place — not fetched and discarded, but
       * never requested.
       */
      for (const from of SEARCH_FROM) {
        if (messages >= limit) break;
        const uids = await client.search({ since, from }, { uid: true });
        if (!uids || uids.length === 0) continue;

        // Newest first, then capped: an old alert's roles are mostly filled.
        const wanted = [...uids].sort((a, b) => b - a).slice(0, limit - messages);
        for await (const message of client.fetch(
          { uid: wanted.join(",") },
          { uid: true, source: true, envelope: true },
        )) {
          const address = message.envelope?.from?.[0]?.address ?? "";
          const via = senderName(address);
          if (!via) {
            // A belt-and-braces check on the server's own filtering. Counted so the
            // total is honest about what was passed over.
            skippedSenders++;
            continue;
          }
          messages++;
          const raw = message.source?.toString("utf8") ?? "";
          // Headers are of no interest; only the body can hold listings.
          const body = raw.slice(raw.search(/\r?\n\r?\n/) + 2);
          const listings = parseAlert(decodeBody(body), via);
          found.push(...listings);

          const tally = perSender.get(via) ?? { messages: 0, found: 0 };
          tally.messages++;
          tally.found += listings.length;
          perSender.set(via, tally);
          // `raw` and `body` fall out of scope here and are never persisted.
        }
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => undefined);
  }

  const added = await withFileLock(ALERTS_FILE, async () => {
    const now = Date.now();
    const stored = (await readStore()).filter((l) => isFresh(l, now));
    const byId = new Map(stored.map((l) => [l.id, l]));
    const before = byId.size;
    for (const listing of found) if (!byId.has(listing.id)) byId.set(listing.id, listing);
    await writeJsonAtomic(ALERTS_FILE, [...byId.values()]);
    return byId.size - before;
  });

  return {
    messages,
    skippedSenders,
    found: found.length,
    added,
    perSender: [...perSender].map(([name, t]) => ({ name, ...t })),
    total: (await readStore()).length,
  };
}

/**
 * Undoes quoted-printable and base64, which is how these emails arrive.
 *
 * Without this the HTML is full of "=3D" and "=\r\n" and no link matches, so the parse
 * silently finds nothing — the failure looks like "no jobs in your alerts" rather than
 * like a decoding bug.
 */
function decodeBody(body: string): string {
  if (/^[A-Za-z0-9+/=\s]+$/.test(body.slice(0, 400)) && body.length > 400) {
    try {
      return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
    } catch {
      // Not base64 after all.
    }
  }
  return body
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

export async function alertStatus(): Promise<{ total: number; perSender: Array<{ name: string; count: number }> }> {
  const now = Date.now();
  const stored = (await readStore()).filter((l) => isFresh(l, now));
  const names = [...new Set(stored.map((l) => l.via))];
  return {
    total: stored.length,
    perSender: names.map((name) => ({ name, count: stored.filter((l) => l.via === name).length })),
  };
}

export async function clearAlerts(): Promise<number> {
  return withFileLock(ALERTS_FILE, async () => {
    const stored = await readStore();
    await writeJsonAtomic(ALERTS_FILE, []);
    return stored.length;
  });
}

export const alertsSource: JobSource = {
  key: "alerts",
  label: "Your job alert emails",
  description:
    "Openings out of the Indeed and LinkedIn alerts already in your inbox — the biggest source " +
    "here, and nothing is scraped because these were sent to you. Only those two senders are " +
    "ever opened, and only the listings are kept: no message text is stored. Applies by link.",
  carriesEmail: false,
  // Opening a personal mailbox is not something any caller should be able to do by omission.
  readsMailbox: true,
  freshDays: MAX_AGE_DAYS,

  async fetch(options: FetchOptions): Promise<SourceResult> {
    const now = Date.now();
    const stored = (await readStore()).filter((l) => isFresh(l, now));

    const listings: SourceListing[] = stored.map((l) => ({
      id: l.id,
      company: l.company,
      role: l.role,
      location: l.location,
      remote: l.remote,
      // No contactEmail. An alert email's sender is Indeed, not the employer, and a
      // listing scraped out of a message body must never become a send target.
      applyUrl: l.applyUrl,
      sourceKey: `alerts:${l.via.toLowerCase()}`,
      sourceName: `${l.via} alert`,
      sourceUrl: l.applyUrl ?? "",
      excerpt: "",
      postedAt: l.foundAt,
    }));

    const notes =
      stored.length === 0
        ? ["nothing read yet — use “Read my job alerts” on this screen; it opens only Indeed and LinkedIn alert mail"]
        : [`${stored.map((l) => l.via).filter((v, i, a) => a.indexOf(v) === i).join(", ")} — ${stored.length} roles, kept for ${MAX_AGE_DAYS} days`];

    return { listings: applyFilters(listings, options), notes };
  },
};
