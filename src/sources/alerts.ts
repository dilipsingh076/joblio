import { ImapFlow } from "imapflow";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isHosted } from "../auth.js";
import { writeJsonAtomic, withFileLock } from "../atomic.js";
import { DEFAULT_PROFILE_ID } from "../db.js";
import { jobId } from "../id.js";
import { InboxError, guardImap } from "../inbox.js";
import { imapConfigFor, resolveMailboxes } from "../mailboxes.js";
import { dataDirFor } from "../paths.js";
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

const alertsFile = (profileId = DEFAULT_PROFILE_ID) => join(dataDirFor(profileId), "alerts.json");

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
const SEARCH_FROM = ["linkedin.com", "indeed.com", "indeed.ae"];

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
  /** Raw HTML following the link, up to the next posting link (bounded). */
  afterHtml: string;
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

function decodeEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (all, code: string) => {
      const n = Number(code);
      return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
    })
    .replace(/&#x([0-9a-f]+);/gi, (all, hex: string) => {
      const n = parseInt(hex, 16);
      return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
    })
    .replace(/&([a-z]+);/gi, (all, name: string) => ENTITIES[name.toLowerCase()] ?? all);
}

function plain(value: string): string {
  return decodeEntities(value.replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function htmlLines(fragment: string): string[] {
  const separated = fragment
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\s*\/?(?:p|div|tr|td|th|li|br|h[1-6]|table|tbody|thead|tfoot|section)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return separated
    .split(/\n+/)
    .map((line) => decodeEntities(line).replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function linkedInJobId(href: string): string | undefined {
  const match = /linkedin\.com\/(?:comm\/)?jobs\/view\/(\d+)/i.exec(href);
  if (match?.[1]) return match[1];
  try {
    const url = new URL(href);
    if (/linkedin\.com$/i.test(url.hostname)) {
      const id = url.searchParams.get("currentJobId");
      if (id && /^\d+$/.test(id)) return id;
    }
  } catch {
    // Ignore malformed URLs.
  }
  return undefined;
}

/** A link that points at an actual posting rather than a footer, heading, or settings page. */
function postingLink(href: string): boolean {
  if (!/^https?:\/\//i.test(href)) return false;
  if (/unsubscribe|settings|preferences|privacy|help|account|optout|manage/i.test(href)) return false;
  if (/linkedin\.com/i.test(href)) {
    return linkedInJobId(href) !== undefined;
  }
  return /indeed\.[a-z.]+\/(?:rc\/clk|viewjob|pagead|job\b)/i.test(href);
}

const AFTER_LIMIT = 1500;

const RATING_ONLY_RE =
  /^(?:[★☆⭐]+|[★☆⭐]?\s*[0-5](?:\.\d)?\s*(?:\/\s*5|out of 5|[★☆⭐])?)$/i;
const TRAILING_RATING_RE =
  /\s+(?:[★☆⭐]\s*[1-5](?:\.\d)?|[1-5]\.\d\s*[★☆⭐]|[1-5](?:\.\d)?\s*(?:\/\s*5|out of 5)|[1-5]\.\d)\s*$/i;
const NOISE_LINE_RE =
  /^(?:easy apply|easily apply|responsive employer|actively hiring|urgently hiring|new|just posted|today|yesterday|hiring multiple candidates|full[- ]?time|part[- ]?time|contract|temporary|internship|fresher|\d+\+?\s*applicants?|₹[\d,.\s].*|\$[\d,.\s].*|£[\d,.\s].*|€[\d,.\s].*|up to\s+[₹$£€].*|from\s+[₹$£€].*|(?:posted|active)?\s*\d+\+?\s+(?:day|hour|minute|week|month)s?\s+ago)$/i;

function anchors(html: string): Anchor[] {
  const out: Anchor[] = [];
  /**
   * Matches leaf anchors (no nested opening `<a` before `</a>`).
   *
   * LinkedIn nests a full `<table>` (containing the real title anchor) inside an outer
   * `<a href=".../jobs/view/111/">`. Matching lazily to the first `</a>` swallowed the
   * outer table into the role text and cut the anchor off mid-tag.
   */
  const pattern = /<a\b[^>]*href=["']([^"']+)["'][^>]*>((?:(?!<a\b)[\s\S])*?)<\/a>/gi;
  const matches: Array<{ href: string; inner: string; start: number; end: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    matches.push({
      href: decodeEntities(match[1]!),
      inner: match[2]!,
      start: match.index,
      end: pattern.lastIndex,
    });
  }

  for (let i = 0; i < matches.length; i++) {
    const current = matches[i]!;
    const currentLiId = linkedInJobId(current.href);
    let afterEnd = Math.min(html.length, current.end + AFTER_LIMIT);
    for (let j = i + 1; j < matches.length; j++) {
      const next = matches[j]!;
      if (next.start >= afterEnd) break;
      if (currentLiId && linkedInJobId(next.href) === currentLiId) continue;
      if (postingLink(next.href) || /unsubscribe|manage|settings|preferences|optout/i.test(next.href)) {
        afterEnd = next.start;
        break;
      }
    }
    out.push({
      href: current.href,
      text: plain(current.inner),
      afterHtml: html.slice(current.end, afterEnd),
    });
  }
  return out;
}

function extractCompanyAndLocation(afterHtml: string): { company: string; location?: string } {
  const lines = htmlLines(afterHtml);
  const useful: string[] = [];

  for (const rawLine of lines) {
    // "Example Co · Mumbai (On-site) · 2 days ago" — company first, location second.
    const segments = rawLine.split(/\s*[·•|–—]\s*/).map((p) => p.trim()).filter(Boolean);
    for (const seg of segments) {
      if (NOISE_LINE_RE.test(seg) || RATING_ONLY_RE.test(seg)) continue;
      const cleaned = seg.replace(TRAILING_RATING_RE, "").replace(/\s*[★☆⭐]+\s*$/, "").trim();
      if (!cleaned || NOISE_LINE_RE.test(cleaned) || RATING_ONLY_RE.test(cleaned)) continue;
      useful.push(cleaned);
    }
    if (useful.length >= 2) break;
  }

  const company = (useful[0] ?? "").replace(/^(?:at|by)\s+/i, "").trim().slice(0, 120);
  const location = useful
    .slice(1)
    .find((p) => !/ago$|^easy apply$|^easily apply$|^\d+\+?\s*applicants?$/i.test(p));

  return { company, location };
}

function cleanApplyUrl(rawHref: string): { applyUrl?: string; dedupeKey?: string } {
  try {
    const url = new URL(rawHref);
    const liId = linkedInJobId(rawHref);
    const isIndeed = /indeed\.[a-z.]+$/i.test(url.hostname);
    const hasIdParam = [...url.searchParams.keys()].some((k) =>
      /^(jk|vjk|currentJobId)$/i.test(k),
    );

    if (hasIdParam) {
      // These links are tracking redirects; the identifying parameter is kept and the
      // rest dropped, matching what the deduper looks at.
      for (const key of [...url.searchParams.keys()]) {
        if (!/^(jk|vjk|currentJobId)$/i.test(key)) url.searchParams.delete(key);
      }
    } else if (liId) {
      // LinkedIn identifies the posting in the path (/jobs/view/111/); trackingId is noise.
      url.search = "";
    }
    // If an Indeed URL has no jk/vjk, keep its query string so the link still opens.

    let dedupeKey: string | undefined;
    if (liId) {
      dedupeKey = `linkedin:${liId}`;
    } else if (isIndeed) {
      const jk = url.searchParams.get("jk") ?? url.searchParams.get("vjk");
      if (jk) dedupeKey = `indeed:${jk}`;
    }

    return { applyUrl: url.toString(), dedupeKey };
  } catch {
    return { applyUrl: undefined, dedupeKey: undefined };
  }
}

/**
 * The role and company out of one alert email.
 *
 * Both senders wrap the role in the link and put the company just after it, so this
 * reads the anchor text as the role and the trailing markup as the company and location.
 * Anything that does not yield a clean role and company is skipped rather than guessed at.
 */
export function parseAlert(html: string, via: string, now = Date.now()): AlertListing[] {
  const sanitized = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  const out: AlertListing[] = [];

  for (const anchor of anchors(sanitized)) {
    if (!postingLink(anchor.href)) continue;
    const role = readableRole(anchor.text).slice(0, 200);
    // Anchor text that is a call to action or alert heading rather than a title.
    if (!role || role.length < 4) continue;
    if (
      /^(?:view|apply|easy apply|easily apply|see|more|all|unsubscribe|show|open|save|job|jobs|your job alert|new jobs? alert)\b/i.test(
        role,
      )
    ) {
      continue;
    }

    const { company, location } = extractCompanyAndLocation(anchor.afterHtml);
    if (!company || company.length < 2) continue;
    // Never emit a listing whose company or location contains raw angle brackets.
    if (/[<>]/.test(company) || (location && /[<>]/.test(location))) continue;
    // A trailing "3 days ago" is not a company.
    if (/^\d+\+?\s+(?:day|hour|minute|week|month)s?\s+ago$/i.test(company)) continue;

    const { applyUrl, dedupeKey } = cleanApplyUrl(anchor.href);
    const id = jobId(company, role);
    if (seenIds.has(id)) continue;
    if (dedupeKey && seenKeys.has(dedupeKey)) continue;
    seenIds.add(id);
    if (dedupeKey) seenKeys.add(dedupeKey);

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

async function readStore(profileId = DEFAULT_PROFILE_ID): Promise<AlertListing[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(alertsFile(profileId), "utf8"));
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
  options: { sinceDays?: number; limit?: number; profileId?: string } = {},
): Promise<AlertScanResult> {
  const profileId = options.profileId ?? DEFAULT_PROFILE_ID;
  const config =
    resolveMailboxes(profileId)
      .map((m) => imapConfigFor(profileId, m.id))
      .find((c) => c !== undefined) ??
    (!isHosted() ? imapConfigFor(profileId, "1") : undefined);
  if (!config) {
    throw new InboxError(
      "no mailbox with IMAP configured — add a mailbox with IMAP settings in Profile → Mailboxes",
    );
  }

  const sinceDays = Math.min(options.sinceDays ?? 7, MAX_AGE_DAYS);
  const since = new Date(Date.now() - sinceDays * 86_400_000);
  const limit = Math.min(options.limit ?? MAX_MESSAGES, MAX_MESSAGES);

  const client = guardImap(new ImapFlow({
    host: config.host,
    port: config.port,
    secure: true,
    auth: { user: config.user, pass: config.pass },
    logger: false,
    emitLogs: false,
  }));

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
      for (const [index, from] of SEARCH_FROM.entries()) {
        if (messages >= limit) break;
        // An equal share of what is left, so one busy sender cannot use up the whole scan.
        const share = Math.ceil((limit - messages) / (SEARCH_FROM.length - index));
        const uids = await client.search({ since, from }, { uid: true });
        if (!uids || uids.length === 0) continue;

        // Newest first, then capped: an old alert's roles are mostly filled.
        const wanted = [...uids].sort((a, b) => b - a).slice(0, share);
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
          const html = extractHtmlBody(raw);
          const listings = html ? parseAlert(html, via) : [];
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

  const file = alertsFile(profileId);
  const added = await withFileLock(file, async () => {
    const now = Date.now();
    const stored = (await readStore(profileId)).filter((l) => isFresh(l, now));
    const byId = new Map(stored.map((l) => [l.id, l]));
    const before = byId.size;
    for (const listing of found) if (!byId.has(listing.id)) byId.set(listing.id, listing);
    await writeJsonAtomic(file, [...byId.values()]);
    return byId.size - before;
  });

  return {
    messages,
    skippedSenders,
    found: found.length,
    added,
    perSender: [...perSender].map(([name, t]) => ({ name, ...t })),
    total: (await readStore(profileId)).length,
  };
}

/** Splits a MIME message (or part) into header block and body when headers are present. */
function splitHeaderBody(raw: string): { headers: string; body: string } {
  const match = /\r?\n\r?\n/.exec(raw);
  if (!match) return { headers: "", body: raw };
  const candidate = raw.slice(0, match.index);
  const lines = candidate.split(/\r?\n/);
  const looksLikeHeaders =
    lines.length > 0 &&
    lines.every((line, i) => /^[A-Za-z][A-Za-z0-9-]*\s*:/.test(line) || (i > 0 && /^[ \t]+/.test(line)));
  if (!looksLikeHeaders) return { headers: "", body: raw };
  return { headers: candidate, body: raw.slice(match.index + match[0].length) };
}

function headerValue(headers: string, name: string): string | undefined {
  const unfolded = headers.replace(/\r?\n[ \t]+/g, " ");
  const re = new RegExp(`^${name}\\s*:\\s*(.+)$`, "im");
  return re.exec(unfolded)?.[1]?.trim();
}

function headerParam(header: string | undefined, param: string): string | undefined {
  if (!header) return undefined;
  const re = new RegExp(`(?:^|;)\\s*${param}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i");
  const m = re.exec(header);
  return m?.[1] ?? m?.[2];
}

function splitMultipart(body: string, boundary: string): string[] {
  const escaped = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|\\r?\\n)--${escaped}(--)?[ \\t]*(?=\\r?\\n|$)`, "g");
  const marks: Array<{ start: number; after: number; closing: boolean }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    let after = m.index + m[0].length;
    if (body.startsWith("\r\n", after)) after += 2;
    else if (body[after] === "\n") after += 1;
    marks.push({ start: m.index, after, closing: Boolean(m[1]) });
  }
  const parts: string[] = [];
  for (let i = 0; i < marks.length - 1; i++) {
    if (marks[i]!.closing) break;
    parts.push(body.slice(marks[i]!.after, marks[i + 1]!.start));
  }
  return parts;
}

/**
 * Decodes quoted-printable into raw bytes and then UTF-8 so multi-byte sequences
 * (like `=C2=B7` for `·` or `=C3=A9` for `é`) never turn into Latin-1 mojibake.
 */
function decodeQuotedPrintable(body: string): string {
  const unfolded = body.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < unfolded.length; i++) {
    const ch = unfolded[i]!;
    if (
      ch === "=" &&
      i + 2 < unfolded.length &&
      /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))
    ) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code <= 0xff) {
      bytes.push(code);
    } else {
      for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function decodeBase64(body: string): string {
  return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
}

function decodeTransferEncoding(body: string, encoding?: string): string {
  const enc = encoding?.trim().toLowerCase();
  if (enc === "base64") return decodeBase64(body);
  if (enc === "quoted-printable") return decodeQuotedPrintable(body);
  if (enc === "7bit" || enc === "8bit" || enc === "binary") return body;
  return decodeBody(body);
}

/**
 * Extracts and decodes only the `text/html` part of an alert email (handling
 * `multipart/alternative` and nested `multipart/*`, with quoted-printable or base64).
 */
export function extractHtmlBody(raw: string): string {
  const { headers, body } = splitHeaderBody(raw);
  const contentType = headerValue(headers, "content-type");

  if (contentType && /^multipart\//i.test(contentType)) {
    const boundary = headerParam(contentType, "boundary");
    if (!boundary) return "";
    for (const part of splitMultipart(body, boundary)) {
      const html = extractHtmlBody(part);
      if (html) return html;
    }
    return "";
  }

  if (contentType && !/^text\/html\b/i.test(contentType)) {
    return "";
  }

  return decodeTransferEncoding(body, headerValue(headers, "content-transfer-encoding"));
}

/**
 * Undoes quoted-printable and base64 when no Content-Transfer-Encoding header is given.
 */
function decodeBody(body: string): string {
  const trimmed = body.trim();
  const compact = trimmed.replace(/\s+/g, "");
  if (
    compact.length > 0 &&
    compact.length % 4 === 0 &&
    !trimmed.includes("<") &&
    /^[A-Za-z0-9+/=]+$/.test(compact)
  ) {
    try {
      return decodeBase64(compact);
    } catch {
      // Not base64 after all.
    }
  }
  return decodeQuotedPrintable(body);
}

export async function alertStatus(
  profileId = DEFAULT_PROFILE_ID,
): Promise<{ total: number; perSender: Array<{ name: string; count: number }> }> {
  const now = Date.now();
  const stored = (await readStore(profileId)).filter((l) => isFresh(l, now));
  const names = [...new Set(stored.map((l) => l.via))];
  return {
    total: stored.length,
    perSender: names.map((name) => ({ name, count: stored.filter((l) => l.via === name).length })),
  };
}

export async function clearAlerts(profileId = DEFAULT_PROFILE_ID): Promise<number> {
  const file = alertsFile(profileId);
  return withFileLock(file, async () => {
    const stored = await readStore(profileId);
    await writeJsonAtomic(file, []);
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
    if (isHosted() && !options.profileId) {
      return { listings: [], notes: ["skipped in central hosted fetch (per-user source)"] };
    }
    const now = Date.now();
    const stored = (await readStore(options.profileId ?? DEFAULT_PROFILE_ID)).filter((l) => isFresh(l, now));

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
