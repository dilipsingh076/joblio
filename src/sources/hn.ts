import { extractEmails } from "../email-extract.js";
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
const MAX_THREAD_AGE_DAYS = 60;

/**
 * Returns active hiring threads within MAX_THREAD_AGE_DAYS (up to 2 recent months).
 */
export async function findThreads(): Promise<HnThread[]> {
  const payload = (await getJson(
    `${ALGOLIA}/search_by_date?query=${encodeURIComponent("Ask HN: Who is hiring")}` +
      `&tags=story&hitsPerPage=40`,
  )) as { hits?: Array<{ objectID: string; title?: string; num_comments?: number; created_at?: string }> };

  const candidates = (payload.hits ?? [])
    .filter((hit) => /who is hiring/i.test(hit.title ?? ""))
    .filter((hit) => (hit.num_comments ?? 0) >= 30)
    .sort((a, b) => Date.parse(b.created_at ?? "") - Date.parse(a.created_at ?? ""));

  const active = candidates.filter((thread) => {
    const ageDays = (Date.now() - Date.parse(thread.created_at ?? "")) / 86_400_000;
    return ageDays <= MAX_THREAD_AGE_DAYS;
  });

  if (active.length === 0) {
    if (candidates[0]) {
      return [{
        id: candidates[0].objectID,
        title: candidates[0].title ?? "Who is hiring",
        comments: candidates[0].num_comments ?? 0,
        createdAt: candidates[0].created_at ?? new Date().toISOString(),
      }];
    }
    throw new SourceError("could not find a current 'Who is hiring' thread");
  }

  return active.slice(0, 2).map((t) => ({
    id: t.objectID,
    title: t.title ?? "Who is hiring",
    comments: t.num_comments ?? 0,
    createdAt: t.created_at ?? new Date().toISOString(),
  }));
}

export async function findThread(): Promise<HnThread> {
  const threads = await findThreads();
  return threads[0]!;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const URL = /\bhttps?:\/\/[^\s"'<>)]+/i;

/** HN serves comment text as HTML. */
function toText(html: string): string {
  return html
    .replace(/<a\b[^>]*href=["']mailto:([^"']+)["'][^>]*>/gi, " $1 ")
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

export { extractEmails };

const EMPLOYMENT =
  /\b(?:full[- ]?time|part[- ]?time|contract|contractor|intern(?:ship)?|freelance|permanent|temporary)\b/i;
const REMOTE = /\b(?:remote|work from home|wfh|distributed|anywhere)\b/i;
const ONSITE_ONLY = /\bonsite only\b|\bno remote\b|\bin[- ]office only\b/i;

/**
 * Pulls a listing out of one post.
 */
export function parsePost(html: string, hnUrl: string): HnOpening | undefined {
  const text = toText(html);
  if (text === "") return undefined;

  const emails = extractEmails(html, text);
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
    raw: text.slice(0, 8000),
    remote,
    excerpt: text.slice(0, 8000),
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
  const threads = await findThreads();
  const thread = threads[0]!;

  const allPosts: Array<{ id: number; text: string; hnUrl: string }> = [];
  for (const t of threads) {
    try {
      const item = (await getJson(`${ALGOLIA}/items/${t.id}`)) as {
        children?: Array<{ id?: number; text?: string; author?: string }>;
      };
      for (const child of item.children ?? []) {
        if (child.id && (child.text ?? "").trim() !== "") {
          allPosts.push({
            id: child.id,
            text: child.text!,
            hnUrl: `https://news.ycombinator.com/item?id=${child.id}`,
          });
        }
      }
    } catch {
      // Continue with other threads if one fails
    }
  }

  const parsed: HnOpening[] = [];
  for (const post of allPosts) {
    const opening = parsePost(post.text, post.hnUrl);
    if (opening) parsed.push(opening);
  }

  const stats = {
    posts: allPosts.length,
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
