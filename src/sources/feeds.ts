import { classifyRelevance } from "../../shared/relevance.js";
import { extractEmails } from "../email-extract.js";
import { isHiringAddress } from "../hiring-email.js";
import { jobId } from "../id.js";
import {
  applyFilters,
  looksRemote,
  toText,
  type FetchOptions,
  type JobSource,
  type SourceListing,
  type SourceResult,
} from "./types.js";

/**
 * Public job feeds that need no key and no account.
 *
 * Uses each existing public API's category/search/tag parameters to pull
 * software development, AI engineering, cloud/DevOps, IoT, embedded/firmware,
 * robotics software, and UI/UX roles thoroughly and politely — sequential per
 * host with a short pause, deduplicated across queries, and round-robin
 * interleaved so one large feed query cannot crowd out the rest.
 *
 * No new sites and no scraping. Arbeitnow stays out (EU-only sample).
 * None publish a contact address, so everything here applies by link.
 */

export interface FeedSpec {
  key: string;
  name: string;
  /** Polite query URLs on the existing public API (run sequentially per host). */
  urls: string[];
  /** Optional pagination check: when true and first query returns >= 50 rows, continue to next URL. */
  paginateIfFull?: boolean;
  /** Where the array of postings sits in the response. */
  pick: (data: unknown) => Array<Record<string, unknown>>;
  map: (row: Record<string, unknown>) => Omit<SourceListing, "id" | "sourceKey" | "sourceName"> | undefined;
}

const s = (value: unknown): string => (typeof value === "string" ? value : "");

const POLITE_DELAY_MS = 250;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const ID_PARAMS = new Set(["jk", "vjk", "currentjobid", "gh_jid", "jobid", "job_id", "id"]);

function normaliseUrl(url: string | undefined): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "");
    const path = parsed.pathname.replace(/\/+$/, "");
    const identifying = [...parsed.searchParams.entries()]
      .filter(([key]) => ID_PARAMS.has(key.toLowerCase()))
      .map(([key, value]) => `${key.toLowerCase()}=${value}`)
      .sort();
    const query = identifying.length > 0 ? `?${identifying.join("&")}` : "";
    return `${host}${path}${query}`.toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

export const FEED_SPECS: FeedSpec[] = [
  {
    key: "remoteok",
    name: "RemoteOK",
    urls: [
      "https://remoteok.com/api",
      "https://remoteok.com/api?tag=dev",
      "https://remoteok.com/api?tag=ai",
      "https://remoteok.com/api?tag=embedded",
      "https://remoteok.com/api?tag=iot",
      "https://remoteok.com/api?tag=devops",
    ],
    // The first element is a legal notice rather than a job.
    pick: (d) => (Array.isArray(d) ? (d as Array<Record<string, unknown>>).slice(1) : []),
    map: (row) => {
      const role = s(row.position) || s(row.title);
      const company = s(row.company);
      if (!role || !company) return undefined;
      const rawDescription = s(row.description);
      const excerpt = toText(rawDescription);
      return {
        company,
        role,
        location: s(row.location) || "Remote",
        remote: true,
        contactEmail: extractEmails(rawDescription, excerpt)[0],
        applyUrl: s(row.url) || s(row.apply_url) || undefined,
        sourceUrl: s(row.url),
        excerpt,
        postedAt: s(row.date) || undefined,
      };
    },
  },
  {
    key: "remotive",
    name: "Remotive",
    urls: [
      "https://remotive.com/api/remote-jobs?category=software-dev&limit=100",
      "https://remotive.com/api/remote-jobs?category=devops&limit=50",
      "https://remotive.com/api/remote-jobs?category=design&limit=50",
      "https://remotive.com/api/remote-jobs?search=ai%20engineer&limit=50",
      "https://remotive.com/api/remote-jobs?search=embedded&limit=50",
      "https://remotive.com/api/remote-jobs?search=iot&limit=50",
    ],
    pick: (d) => ((d as { jobs?: Array<Record<string, unknown>> }).jobs ?? []),
    map: (row) => {
      const role = s(row.title);
      const company = s(row.company_name);
      if (!role || !company) return undefined;
      const rawDescription = s(row.description);
      const excerpt = toText(rawDescription);
      return {
        company,
        role,
        location: s(row.candidate_required_location) || "Remote",
        remote: true,
        contactEmail: extractEmails(rawDescription, excerpt)[0],
        applyUrl: s(row.url) || undefined,
        sourceUrl: s(row.url),
        excerpt,
        postedAt: s(row.publication_date) || undefined,
      };
    },
  },
  {
    key: "himalayas",
    name: "Himalayas",
    urls: [
      "https://himalayas.app/jobs/api?limit=100",
      "https://himalayas.app/jobs/api?limit=100&offset=100",
    ],
    paginateIfFull: true,
    pick: (d) => ((d as { jobs?: Array<Record<string, unknown>> }).jobs ?? []),
    map: (row) => {
      const role = s(row.title);
      const company = s(row.companyName);
      if (!role || !company) return undefined;
      const where = Array.isArray(row.locationRestrictions)
        ? (row.locationRestrictions as string[]).slice(0, 2).join(", ")
        : "";
      const rawDescription = s(row.description) || s(row.excerpt);
      const excerpt = toText(rawDescription);
      return {
        company,
        role,
        location: where || "Remote",
        remote: true,
        // Full descriptions also name accommodation and support desks; those never take applications.
        contactEmail: extractEmails(rawDescription, excerpt).find(isHiringAddress),
        applyUrl: s(row.applicationLink) || s(row.guid) || undefined,
        sourceUrl: s(row.guid) || s(row.applicationLink),
        excerpt,
        postedAt: typeof row.pubDate === "number" ? new Date(row.pubDate * 1000).toISOString() : undefined,
      };
    },
  },
  {
    key: "jobicy",
    name: "Jobicy",
    urls: [
      "https://jobicy.com/api/v2/remote-jobs?count=100&industry=dev",
      "https://jobicy.com/api/v2/remote-jobs?count=100&industry=engineering",
      "https://jobicy.com/api/v2/remote-jobs?count=50&tag=ai",
      "https://jobicy.com/api/v2/remote-jobs?count=50&tag=embedded",
      "https://jobicy.com/api/v2/remote-jobs?count=50&tag=firmware",
      "https://jobicy.com/api/v2/remote-jobs?count=50&tag=iot",
      "https://jobicy.com/api/v2/remote-jobs?count=50&tag=devops",
      "https://jobicy.com/api/v2/remote-jobs?count=50&tag=ui",
    ],
    pick: (d) => ((d as { jobs?: Array<Record<string, unknown>> }).jobs ?? []),
    map: (row) => {
      const role = s(row.jobTitle);
      const company = s(row.companyName);
      if (!role || !company) return undefined;
      const rawDescription = s(row.jobDescription) || s(row.jobExcerpt);
      const excerpt = toText(rawDescription);
      return {
        company,
        role,
        location: s(row.jobGeo) || "Remote",
        remote: looksRemote(s(row.jobGeo), s(row.jobTitle)) || true,
        // Full descriptions also name accommodation and support desks; those never take applications.
        contactEmail: extractEmails(rawDescription, excerpt).find(isHiringAddress),
        applyUrl: s(row.url) || undefined,
        sourceUrl: s(row.url),
        excerpt,
        postedAt: s(row.pubDate) || undefined,
      };
    },
  },
];

export interface FeedFetchDeps {
  fetchImpl?: typeof fetch;
  delayMs?: number;
  specs?: FeedSpec[];
}

/**
 * Interleaves query buckets round-robin and deduplicates by id and normalized applyUrl,
 * preferring the version with a richer excerpt.
 */
function mergeQueryBuckets(buckets: SourceListing[][]): SourceListing[] {
  const byId = new Map<string, SourceListing>();
  const byUrl = new Map<string, string>();
  const ordered: SourceListing[] = [];
  const maxLen = buckets.reduce((max, bucket) => Math.max(max, bucket.length), 0);

  for (let idx = 0; idx < maxLen; idx++) {
    for (const bucket of buckets) {
      const item = bucket[idx];
      if (!item) continue;
      const urlKey = normaliseUrl(item.applyUrl);
      const existingId = byId.has(item.id) ? item.id : urlKey ? byUrl.get(urlKey) : undefined;
      if (existingId) {
        const existing = byId.get(existingId);
        if (existing && item.excerpt.length > existing.excerpt.length) {
          existing.excerpt = item.excerpt;
        }
        continue;
      }
      byId.set(item.id, item);
      if (urlKey) byUrl.set(urlKey, item.id);
      ordered.push(item);
    }
  }

  return ordered;
}

async function fetchSpec(
  spec: FeedSpec,
  fetchImpl: typeof fetch,
  delayMs: number,
): Promise<{ listings: SourceListing[]; errors: string[]; queriesRun: number }> {
  const buckets: SourceListing[][] = [];
  const errors: string[] = [];
  let queriesRun = 0;

  for (let i = 0; i < spec.urls.length; i++) {
    const url = spec.urls[i]!;
    if (i > 0 && delayMs > 0) await sleep(delayMs);
    queriesRun++;
    try {
      const response = await fetchImpl(url, {
        headers: { "user-agent": "jopapplier (personal job tracker)", accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        errors.push(`HTTP ${response.status} (${url})`);
        continue;
      }
      const rows = spec.pick(await response.json());
      const bucket: SourceListing[] = [];
      for (const row of rows) {
        const mapped = spec.map(row);
        if (!mapped) continue;
        bucket.push({
          ...mapped,
          id: jobId(mapped.company, mapped.role),
          sourceKey: `feed:${spec.key}`,
          sourceName: spec.name,
        });
      }
      buckets.push(bucket);
      if (spec.paginateIfFull && i === 0 && rows.length < 50) {
        break;
      }
    } catch (error) {
      errors.push(`${(error as Error).message} (${url})`);
    }
  }

  return { listings: mergeQueryBuckets(buckets), errors, queriesRun };
}

/** Fetches all configured public feeds with injectable fetch/delay for offline tests. */
export async function fetchFeeds(
  options: FetchOptions = {},
  deps: FeedFetchDeps = {},
): Promise<SourceResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const delayMs = deps.delayMs ?? POLITE_DELAY_MS;
  const specs = deps.specs ?? FEED_SPECS;

  const results = await Promise.all(
    specs.map(async (spec) => ({ spec, ...(await fetchSpec(spec, fetchImpl, delayMs)) })),
  );
  const notes: string[] = [];
  const cap = options.limit ?? 500;
  // A share each, for the same reason the company boards get one: without it the
  // first feed in the list spends the whole budget.
  const perFeed = Math.max(15, Math.floor(cap / Math.max(1, specs.length)));

  const listings: SourceListing[] = [];
  for (const result of results) {
    if (result.listings.length === 0 && result.errors.length > 0) {
      notes.push(`${result.spec.name}: ${result.errors[0]}`);
      continue;
    }
    if (result.errors.length > 0) {
      notes.push(`${result.spec.name}: ${result.errors.length} of ${result.queriesRun} queries failed`);
    }
    const filtered = applyFilters(result.listings, { ...options, limit: undefined });
    if (filtered.length === 0) {
      notes.push(`${result.spec.name}: nothing matched`);
      continue;
    }
    // Keep relevant roles ahead of off-field roles so the per-feed cap is never
    // spent on off-field postings (which are skipped at save time and counted).
    const prioritized = [...filtered].sort(
      (a, b) => Number(classifyRelevance(b).relevant) - Number(classifyRelevance(a).relevant),
    );
    listings.push(...prioritized.slice(0, perFeed));
  }
  return { listings, notes };
}

export const feedsSource: JobSource = {
  key: "feeds",
  label: "Remote job feeds",
  description:
    "RemoteOK, Remotive, Himalayas and Jobicy — public feeds, no key, remote roles worldwide. " +
    "Queries software, AI, embedded, IoT, DevOps and UI/UX categories politely and deduplicates.",
  carriesEmail: false,
  freshDays: 21,

  fetch(options: FetchOptions): Promise<SourceResult> {
    return fetchFeeds(options);
  },
};
