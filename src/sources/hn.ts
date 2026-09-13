import { jobId } from "../id.js";
import { looksLikeRole, readableRole } from "../ingest.js";
import { findPhone } from "../phone.js";
import type { JobRecord } from "../types.js";

/**
 * Openings from Hacker News's monthly "Who is hiring" thread.
 *
 * Chosen over the job boards for one measured reason: it is the only free, global,
 * keyless source that carries a contact **email address**, which is the thing this
 * app needs. Everything else — Indeed, RemoteOK, Remotive, Himalayas, Greenhouse —
 * gives an apply link, so nothing can be sent automatically.
 *
 * Yield varies by thread, so both were measured. The occasional "Who is hiring
 * right now?" thread: 480 posts, 149 with an address (31%), 248 remote (52%). The
 * regular monthly thread is smaller — 183 posts, 108 parsed, 25 with an address,
 * 62 remote. Either way the addresses belong to hiring managers rather than a
 * careers@ inbox, which is what makes them worth sending to.
 *
 * It also happens to fit a candidate applying from India: half these roles are
 * remote, so no visa and no relocation.
 *
 * The Algolia API in front of HN needs no key and no account. One request finds the
 * thread, one more fetches every comment in it.
 */

const ALGOLIA = "https://hn.algolia.com/api/v1";

export class SourceError extends Error {}

export interface HnOpening extends Partial<JobRecord> {
  /** True when the post says the role can be done remotely. */
  remote: boolean;
  /** The post's own text, trimmed — shown in the preview so nothing is hidden. */
  excerpt: string;
  /** Link to the comment, so a listing can always be traced back. */
  hnUrl: string;
}

export interface HnThread {
  id: string;
  title: string;
  comments: number;
  createdAt: string;
}

async function getJson(url: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { "user-agent": "jopapplier (personal job tracker)" },
      signal: AbortSignal.timeout(25_000),
    });
  } catch (error) {
    throw new SourceError(`could not reach Hacker News: ${(error as Error).message}`);
  }
  if (!response.ok) throw new SourceError(`Hacker News returned HTTP ${response.status}`);
  return response.json();
}

/** A thread older than this is history, not a job source. */
const MAX_THREAD_AGE_DAYS = 45;

/**
 * The newest hiring thread.
 *
 * There are two shapes — the monthly "Who is hiring? (August 2026)" and the
 * occasional "Who is hiring right now?" — so this takes whichever genuine thread
 * is newest rather than assuming the title.
 */
export async function findThread(): Promise<HnThread> {
  // search_by_date, not search. The relevance-ordered endpoint returned the
  // August *2020* thread as its top hit, and sorting those hits by date could
  // only pick the newest of a stale set — six-year-old listings, with addresses
  // that would mostly bounce.
  const payload = (await getJson(
    `${ALGOLIA}/search_by_date?query=${encodeURIComponent("Ask HN: Who is hiring")}` +
      `&tags=story&hitsPerPage=40`,
  )) as { hits?: Array<{ objectID: string; title?: string; num_comments?: number; created_at?: string }> };

  const candidates = (payload.hits ?? [])
    .filter((hit) => /who is hiring/i.test(hit.title ?? ""))
    // A thread with a handful of comments is someone asking about the thread, not
    // the thread itself.
    .filter((hit) => (hit.num_comments ?? 0) >= 30)
    .sort((a, b) => Date.parse(b.created_at ?? "") - Date.parse(a.created_at ?? ""));

  const thread = candidates[0];
  if (!thread) throw new SourceError("could not find a current 'Who is hiring' thread");

  const ageDays = (Date.now() - Date.parse(thread.created_at ?? "")) / 86_400_000;
  if (ageDays > MAX_THREAD_AGE_DAYS) {
    throw new SourceError(
      `the newest hiring thread found is ${Math.round(ageDays)} days old ` +
        `("${thread.title}") — importing that would add listings that have long closed`,
    );
  }

  return {
    id: thread.objectID,
    title: thread.title ?? "Who is hiring",
    comments: thread.num_comments ?? 0,
    createdAt: thread.created_at ?? new Date().toISOString(),
  };
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const URL = /\bhttps?:\/\/[^\s"'<>)]+/i;

/** HN serves comment text as HTML. */
function toText(html: string): string {
  return html
    .replace(/<\s*p\s*>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x2F;/g, "/")
    .replace(/&#x27;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_m, code: string) => String.fromCodePoint(Number(code)))
    .replace(/[ \t]+/g, " ")
    .trim();
}

const EMPLOYMENT =
  /\b(?:full[- ]?time|part[- ]?time|contract|contractor|intern(?:ship)?|freelance|permanent|temporary)\b/i;
const REMOTE = /\b(?:remote|work from home|wfh|distributed|anywhere)\b/i;
const ONSITE_ONLY = /\bonsite only\b|\bno remote\b|\bin[- ]office only\b/i;

/**
 * Pulls a listing out of one post.
 *
 * The convention is a pipe-delimited first line, but the order within it is not
 * fixed — real posts include "ngrok | San Francisco | ONSITE | Full-time | url"
 * and "Sequoia Capital | Full Time | Platform Engineer | url". So the company is
 * taken as the first field and the rest are classified by what they look like,
 * rather than by position.
 */
export function parsePost(html: string, hnUrl: string): HnOpening | undefined {
  const text = toText(html);
  if (text === "") return undefined;

  const emails = [...text.matchAll(EMAIL)].map((m) => m[0]);
  const firstLine = text.split("\n").find((line) => line.trim() !== "")?.trim() ?? "";
  const fields = firstLine.split(/\s*[|·•]\s*/).map((f) => f.trim()).filter(Boolean);
  if (fields.length === 0) return undefined;

  const company = fields[0]!
    .replace(/\s*\(.*?\)\s*$/, "")
    // "Snout https://snout.co" — posters often put the link straight after the name.
    .replace(URL, "")
    .replace(EMAIL, "")
    .replace(/[|,;:–-]\s*$/, "")
    .trim();
  // A first field that is a whole sentence is prose, not a listing.
  if (company.length > 60 || company.split(/\s+/).length > 7) return undefined;

  const rest = fields.slice(1);
  const rawRole = rest.find((f) => looksLikeRole(f) && !EMPLOYMENT.test(f));
  // Titles on this thread are written by hand and occasionally as a joke; see
  // readableRole. Repaired before the id is derived, so the id is readable too.
  const role = rawRole === undefined ? undefined : readableRole(rawRole);
  const location = rest.find(
    (f) =>
      f !== rawRole &&
      !EMPLOYMENT.test(f) &&
      !URL.test(f) &&
      !EMAIL.test(f) &&
      (/,/.test(f) || REMOTE.test(f) || /^[A-Z]/.test(f)) &&
      f.split(/\s+/).length <= 6,
  );

  const remote = REMOTE.test(text) && !ONSITE_ONLY.test(text);
  const url = text.match(URL)?.[0]?.replace(/[.,);]+$/, "");
  const phone = findPhone(text);

  // Without a role there is nothing to apply for; without a company there is
  // nothing to address.
  if (!role || !company) return undefined;

  const notes = [
    rest.find((f) => EMPLOYMENT.test(f)),
    remote ? "remote" : undefined,
    emails.length > 1 ? `also: ${emails.slice(1, 3).join(", ")}` : undefined,
  ]
    .filter(Boolean)
    .join("; ");

  return {
    id: jobId(company, role),
    company,
    role,
    contactEmail: emails[0],
    contactPhone: phone?.e164,
    applyUrl: url,
    location: location ?? (remote ? "Remote" : undefined),
    notes: notes || undefined,
    source: "hn-who-is-hiring",
    status: "NEW",
    addedAt: new Date().toISOString(),
    raw: firstLine.slice(0, 300),
    remote,
    excerpt: text.slice(0, 400),
    hnUrl,
  };
}

export interface FetchResult {
  thread: HnThread;
  /** Every top-level post that parsed into a listing. */
  openings: HnOpening[];
  /** Counts for the preview, so the filtering is visible rather than implied. */
  stats: { posts: number; parsed: number; withEmail: number; remote: number };
}

export interface FetchOptions {
  /** Only listings with a contact address — the ones this app can actually send to. */
  emailOnly?: boolean;
  /** Only roles that can be done remotely. */
  remoteOnly?: boolean;
  /** Case-insensitive term the role or post must contain. */
  match?: string;
}

export async function fetchOpenings(options: FetchOptions = {}): Promise<FetchResult> {
  const thread = await findThread();
  const item = (await getJson(`${ALGOLIA}/items/${thread.id}`)) as {
    children?: Array<{ id?: number; text?: string; author?: string }>;
  };

  const posts = (item.children ?? []).filter((child) => (child.text ?? "").trim() !== "");
  const parsed: HnOpening[] = [];
  for (const post of posts) {
    const opening = parsePost(post.text!, `https://news.ycombinator.com/item?id=${post.id}`);
    if (opening) parsed.push(opening);
  }

  const stats = {
    posts: posts.length,
    parsed: parsed.length,
    withEmail: parsed.filter((o) => o.contactEmail).length,
    remote: parsed.filter((o) => o.remote).length,
  };

  const term = options.match?.trim().toLowerCase();
  const openings = parsed
    .filter((o) => (options.emailOnly === false ? true : Boolean(o.contactEmail)))
    .filter((o) => (options.remoteOnly ? o.remote : true))
    .filter((o) => !term || `${o.role} ${o.company} ${o.excerpt}`.toLowerCase().includes(term))
    // One listing per company: a post advertising six roles is one conversation.
    .filter((o, index, list) => list.findIndex((x) => x.id === o.id) === index);

  return { thread, openings, stats };
}
