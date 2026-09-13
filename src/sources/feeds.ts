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
 * All four were checked before being wired in: RemoteOK returned 100 postings a
 * call, Remotive 31, Himalayas and Jobicy both answered. They are remote-first,
 * which for anyone applying across borders is the useful half of the market —
 * a remote role asks no visa question.
 *
 * Arbeitnow was tested and left out: it answered, but returned Berlin and München,
 * so it is a German board rather than a global one.
 *
 * None publish a contact address, so everything here applies by link.
 */

interface FeedSpec {
  key: string;
  name: string;
  url: string;
  /** Where the array of postings sits in the response. */
  pick: (data: unknown) => Array<Record<string, unknown>>;
  map: (row: Record<string, unknown>) => Omit<SourceListing, "id" | "sourceKey" | "sourceName"> | undefined;
}

const s = (value: unknown): string => (typeof value === "string" ? value : "");

const SPECS: FeedSpec[] = [
  {
    key: "remoteok",
    name: "RemoteOK",
    url: "https://remoteok.com/api",
    // The first element is a legal notice rather than a job.
    pick: (d) => (Array.isArray(d) ? (d as Array<Record<string, unknown>>).slice(1) : []),
    map: (row) => {
      const role = s(row.position) || s(row.title);
      const company = s(row.company);
      if (!role || !company) return undefined;
      return {
        company,
        role,
        location: s(row.location) || "Remote",
        remote: true,
        applyUrl: s(row.url) || s(row.apply_url) || undefined,
        sourceUrl: s(row.url),
        excerpt: toText(s(row.description)),
        postedAt: s(row.date) || undefined,
      };
    },
  },
  {
    key: "remotive",
    name: "Remotive",
    url: "https://remotive.com/api/remote-jobs?limit=100",
    pick: (d) => ((d as { jobs?: Array<Record<string, unknown>> }).jobs ?? []),
    map: (row) => {
      const role = s(row.title);
      const company = s(row.company_name);
      if (!role || !company) return undefined;
      return {
        company,
        role,
        location: s(row.candidate_required_location) || "Remote",
        remote: true,
        applyUrl: s(row.url) || undefined,
        sourceUrl: s(row.url),
        excerpt: toText(s(row.description)),
        postedAt: s(row.publication_date) || undefined,
      };
    },
  },
  {
    key: "himalayas",
    name: "Himalayas",
    url: "https://himalayas.app/jobs/api?limit=100",
    pick: (d) => ((d as { jobs?: Array<Record<string, unknown>> }).jobs ?? []),
    map: (row) => {
      const role = s(row.title);
      const company = s(row.companyName);
      if (!role || !company) return undefined;
      const where = Array.isArray(row.locationRestrictions)
        ? (row.locationRestrictions as string[]).slice(0, 2).join(", ")
        : "";
      return {
        company,
        role,
        location: where || "Remote",
        remote: true,
        applyUrl: s(row.applicationLink) || s(row.guid) || undefined,
        sourceUrl: s(row.guid) || s(row.applicationLink),
        excerpt: toText(s(row.excerpt) || s(row.description)),
        postedAt: typeof row.pubDate === "number" ? new Date(row.pubDate * 1000).toISOString() : undefined,
      };
    },
  },
  {
    key: "jobicy",
    name: "Jobicy",
    url: "https://jobicy.com/api/v2/remote-jobs?count=100",
    pick: (d) => ((d as { jobs?: Array<Record<string, unknown>> }).jobs ?? []),
    map: (row) => {
      const role = s(row.jobTitle);
      const company = s(row.companyName);
      if (!role || !company) return undefined;
      return {
        company,
        role,
        location: s(row.jobGeo) || "Remote",
        remote: looksRemote(s(row.jobGeo), s(row.jobTitle)) || true,
        applyUrl: s(row.url) || undefined,
        sourceUrl: s(row.url),
        excerpt: toText(s(row.jobExcerpt) || s(row.jobDescription)),
        postedAt: s(row.pubDate) || undefined,
      };
    },
  },
];

async function fetchSpec(spec: FeedSpec): Promise<{ listings: SourceListing[]; error?: string }> {
  try {
    const response = await fetch(spec.url, {
      headers: { "user-agent": "jopapplier (personal job tracker)", accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return { listings: [], error: `HTTP ${response.status}` };
    const rows = spec.pick(await response.json());
    const listings: SourceListing[] = [];
    for (const row of rows) {
      const mapped = spec.map(row);
      if (!mapped) continue;
      listings.push({
        ...mapped,
        id: jobId(mapped.company, mapped.role),
        sourceKey: `feed:${spec.key}`,
        sourceName: spec.name,
      });
    }
    return { listings };
  } catch (error) {
    return { listings: [], error: (error as Error).message };
  }
}

export const feedsSource: JobSource = {
  key: "feeds",
  label: "Remote job feeds",
  description:
    "RemoteOK, Remotive, Himalayas and Jobicy — public feeds, no key, remote roles worldwide. " +
    "A remote role asks no visa question, which is why these are worth more than they look.",
  carriesEmail: false,
  freshDays: 21,

  async fetch(options: FetchOptions): Promise<SourceResult> {
    const results = await Promise.all(SPECS.map(async (spec) => ({ spec, ...(await fetchSpec(spec)) })));
    const notes: string[] = [];
    const cap = options.limit ?? 500;
    // A share each, for the same reason the company boards get one: without it the
    // first feed in the list spends the whole budget.
    const perFeed = Math.max(15, Math.floor(cap / SPECS.length));

    const listings: SourceListing[] = [];
    for (const result of results) {
      if (result.error) {
        notes.push(`${result.spec.name}: ${result.error}`);
        continue;
      }
      const kept = applyFilters(result.listings, { ...options, limit: undefined });
      if (kept.length === 0) {
        notes.push(`${result.spec.name}: nothing matched`);
        continue;
      }
      listings.push(...kept.slice(0, perFeed));
    }
    return { listings, notes };
  },
};
