import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonAtomic } from "./atomic.js";
import { DATA_DIR } from "./paths.js";
import * as hn from "./sources/hn.js";

/**
 * The shared list of openings everyone sees.
 *
 * The personal tracker in data/jobs.json belongs to one person: it records what
 * *they* applied to, when, and what came back. This is a different thing — a public
 * list of what is currently advertised, identical for every visitor, with no
 * per-person state in it at all.
 *
 * Keeping them apart is the whole design. The public server reads this file and
 * nothing else, so a visitor cannot reach anyone's tracker, CV, mailbox or SMTP
 * credentials even if a route were written carelessly.
 *
 * Refreshed on a timer rather than per request: the sources are free but they are
 * somebody else's servers, and 200 visitors should cost them one fetch, not 200.
 */

const FEED_FILE = join(DATA_DIR, "feed.json");

/** How long a cached feed is served before a refresh is attempted. */
const REFRESH_AFTER_MS = 6 * 60 * 60 * 1000;

/** An opening older than this is dropped: hiring threads go stale monthly. */
const MAX_AGE_DAYS = 45;

export interface FeedJob {
  id: string;
  company: string;
  role: string;
  location?: string;
  remote: boolean;
  /** Present only when the listing published one. */
  contactEmail?: string;
  applyUrl?: string;
  /** Where it came from, shown so a visitor can check the original. */
  sourceUrl: string;
  sourceName: string;
  /** The listing's own words, for the visitor to read before applying. */
  excerpt: string;
  firstSeen: string;
}

export interface Feed {
  jobs: FeedJob[];
  fetchedAt: string;
  source: string;
}

let memory: Feed | undefined;

async function readCache(): Promise<Feed | undefined> {
  try {
    const parsed = JSON.parse(await readFile(FEED_FILE, "utf8")) as Feed;
    return Array.isArray(parsed.jobs) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function fresh(feed: Feed | undefined): feed is Feed {
  if (!feed) return false;
  return Date.now() - Date.parse(feed.fetchedAt) < REFRESH_AFTER_MS;
}

function notStale(job: FeedJob): boolean {
  return Date.now() - Date.parse(job.firstSeen) < MAX_AGE_DAYS * 86_400_000;
}

/**
 * The current feed, refreshing only when the cache has aged out.
 *
 * A refresh that fails serves the cache instead of an error: a stale list is far
 * more useful to a visitor than an empty page, and the upstream being briefly down
 * is not something they can do anything about.
 */
export async function getFeed(options: { force?: boolean } = {}): Promise<Feed> {
  if (!options.force) {
    if (fresh(memory)) return memory;
    const cached = await readCache();
    if (fresh(cached)) {
      memory = cached;
      return cached;
    }
  }

  try {
    const refreshed = await refresh();
    memory = refreshed;
    return refreshed;
  } catch (error) {
    const fallback = memory ?? (await readCache());
    if (fallback) {
      console.warn(`feed refresh failed (${(error as Error).message}); serving the cached list`);
      return fallback;
    }
    throw error;
  }
}

async function refresh(): Promise<Feed> {
  // emailOnly false: a listing with only a link is still worth showing. The
  // visitor's own mail client handles the ones with an address, and the rest link
  // out — either way nothing is sent from here.
  const result = await hn.fetchOpenings({ emailOnly: false });
  const now = new Date().toISOString();

  const previous = new Map((memory?.jobs ?? (await readCache())?.jobs ?? []).map((j) => [j.id, j]));

  const jobs: FeedJob[] = result.openings
    .filter((o) => o.company && o.role)
    .map((o) => ({
      id: o.id!,
      company: o.company!,
      role: o.role!,
      location: o.location,
      remote: o.remote,
      contactEmail: o.contactEmail,
      applyUrl: o.applyUrl,
      sourceUrl: o.hnUrl,
      sourceName: "Hacker News — Who is hiring",
      excerpt: o.excerpt,
      // Keep the date we first saw it, so ageing works across refreshes.
      firstSeen: previous.get(o.id!)?.firstSeen ?? now,
    }))
    .filter(notStale);

  const feed: Feed = { jobs, fetchedAt: now, source: result.thread.title };
  await writeJsonAtomic(FEED_FILE, feed);
  return feed;
}

export interface FeedQuery {
  /** Free text across role, company and the listing's own words. */
  q?: string;
  remoteOnly?: boolean;
  /** Only listings a visitor can email directly. */
  emailOnly?: boolean;
  limit?: number;
}

export function search(feed: Feed, query: FeedQuery): FeedJob[] {
  const term = query.q?.trim().toLowerCase();
  return feed.jobs
    .filter((job) => (query.remoteOnly ? job.remote : true))
    .filter((job) => (query.emailOnly ? Boolean(job.contactEmail) : true))
    .filter((job) =>
      !term || `${job.role} ${job.company} ${job.location ?? ""} ${job.excerpt}`.toLowerCase().includes(term),
    )
    .slice(0, Math.min(query.limit ?? 200, 500));
}

export function find(feed: Feed, id: string): FeedJob | undefined {
  return feed.jobs.find((job) => job.id === id);
}
