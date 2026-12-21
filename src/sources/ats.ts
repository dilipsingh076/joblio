import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { classifyRelevance } from "../../shared/relevance.js";
import { extractEmails } from "../email-extract.js";
import { jobId } from "../id.js";
import { ROOT } from "../paths.js";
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
 * Job boards straight from employers' applicant tracking systems.
 *
 * These are the feeds companies publish so aggregators can index them, which
 * makes them the one category that is unambiguously fair game: no key, no
 * scraping, no terms to breach, and the data is first-hand rather than a
 * third-party copy. Measured while building this: Greenhouse returned 171
 * postings for one company, Ashby 24, SmartRecruiters 2.
 *
 * The trade is that each board is per-employer, so this reads a list of companies
 * you care about rather than searching the world. That is also its strength — a
 * curated list of thirty employers beats a thousand aggregator hits you will
 * never read.
 *
 * None of them publish a contact address. Everything here applies by link.
 */

export interface Employer {
  /** Which ATS the company uses. */
  ats: "greenhouse" | "lever" | "ashby" | "smartrecruiters" | "workable";
  /** The company's slug on that ATS, from its careers page URL. */
  slug: string;
  /** Display name, when the slug is not presentable. */
  name?: string;
}

const EMPLOYERS_FILE = join(ROOT, "config", "employers.json");

/**
 * A starting list, replaceable by config/employers.json.
 *
 * Deliberately small and technology-focused: the point is a list you have chosen,
 * not a directory. Every slug here is the one in that company's own careers URL.
 */
const DEFAULT_EMPLOYERS: Employer[] = [
  { ats: "greenhouse", slug: "figma" },
  { ats: "greenhouse", slug: "stripe" },
  { ats: "greenhouse", slug: "databricks" },
  { ats: "greenhouse", slug: "gitlab" },
  { ats: "greenhouse", slug: "airbnb" },
  { ats: "ashby", slug: "linear" },
  { ats: "ashby", slug: "posthog" },
  // Every slug below was confirmed to answer with open roles. A wrong slug fails
  // quietly as one skipped employer, so the built-in list would have hidden two
  // whole adapters: `lever/netflix` 404s (Netflix left Lever) and no Workable
  // company was listed at all, so neither parser had ever run on real data.
  { ats: "lever", slug: "matchgroup", name: "Match Group" },
  { ats: "smartrecruiters", slug: "Visa" },
  { ats: "workable", slug: "blueground", name: "Blueground" },
];

export async function loadEmployers(): Promise<{ employers: Employer[]; fromFile: boolean }> {
  try {
    const parsed = JSON.parse(await readFile(EMPLOYERS_FILE, "utf8")) as Employer[];
    if (Array.isArray(parsed) && parsed.length > 0) return { employers: parsed, fromFile: true };
  } catch {
    // No file, or an unreadable one: the built-in list is the fallback.
  }
  return { employers: DEFAULT_EMPLOYERS, fromFile: false };
}

async function getJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { "user-agent": "jopapplier (personal job tracker)", accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

const name = (employer: Employer): string =>
  employer.name ?? employer.slug.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

/**
 * Each ATS exposes the same information behind a different shape, so each gets a
 * small adapter and nothing else in the codebase needs to know the difference.
 */
const ADAPTERS: Record<
  Employer["ats"],
  { url: (slug: string) => string; parse: (data: unknown, employer: Employer) => SourceListing[] }
> = {
  greenhouse: {
    url: (slug) => `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`,
    parse: (data, employer) => {
      const jobs = (data as { jobs?: Array<Record<string, unknown>> }).jobs ?? [];
      return jobs.map((job) => {
        const role = String(job.title ?? "");
        const location = (job.location as { name?: string })?.name;
        const rawContent = String(job.content ?? "");
        const content = toText(rawContent);
        return listing(employer, role, location, content, String(job.absolute_url ?? ""),
          typeof job.updated_at === "string" ? job.updated_at : undefined, rawContent);
      });
    },
  },
  lever: {
    url: (slug) => `https://api.lever.co/v0/postings/${slug}?mode=json`,
    parse: (data, employer) => {
      const jobs = (data as Array<Record<string, unknown>>) ?? [];
      return jobs.map((job) => {
        const categories = job.categories as { location?: string } | undefined;
        const rawContent = String(job.descriptionPlain ?? job.description ?? "");
        return listing(employer, String(job.text ?? ""), categories?.location,
          toText(rawContent),
          String(job.hostedUrl ?? ""),
          typeof job.createdAt === "number" ? new Date(job.createdAt).toISOString() : undefined,
          rawContent);
      });
    },
  },
  ashby: {
    url: (slug) => `https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=false`,
    parse: (data, employer) => {
      const jobs = (data as { jobs?: Array<Record<string, unknown>> }).jobs ?? [];
      return jobs.map((job) => {
        const rawContent = String(job.descriptionPlain ?? job.descriptionHtml ?? "");
        return listing(employer, String(job.title ?? ""), String(job.location ?? "") || undefined,
          toText(rawContent),
          String(job.jobUrl ?? job.applyUrl ?? ""),
          typeof job.publishedAt === "string" ? job.publishedAt : undefined,
          rawContent);
      });
    },
  },
  smartrecruiters: {
    url: (slug) => `https://api.smartrecruiters.com/v1/companies/${slug}/postings?limit=100`,
    parse: (data, employer) => {
      const jobs = (data as { content?: Array<Record<string, unknown>> }).content ?? [];
      return jobs.map((job) => {
        const loc = job.location as { city?: string; country?: string } | undefined;
        const where = [loc?.city, loc?.country].filter(Boolean).join(", ");
        return listing(employer, String(job.name ?? ""), where || undefined, "",
          `https://jobs.smartrecruiters.com/${employer.slug}/${String(job.id ?? "")}`,
          typeof job.releasedDate === "string" ? job.releasedDate : undefined);
      });
    },
  },
  workable: {
    url: (slug) => `https://apply.workable.com/api/v1/widget/accounts/${slug}?details=true`,
    parse: (data, employer) => {
      const jobs = (data as { jobs?: Array<Record<string, unknown>> }).jobs ?? [];
      return jobs.map((job) => {
        const rawContent = String(job.description ?? "");
        return listing(employer, String(job.title ?? ""),
          [job.city, job.country].filter(Boolean).join(", ") || undefined,
          toText(rawContent), String(job.url ?? job.shortlink ?? ""),
          typeof job.published_on === "string" ? job.published_on : undefined,
          rawContent);
      });
    },
  },
};

function listing(
  employer: Employer,
  role: string,
  location: string | undefined,
  excerpt: string,
  url: string,
  postedAt?: string,
  rawHtml = "",
): SourceListing {
  const company = name(employer);
  return {
    id: jobId(company, role),
    company,
    role,
    location,
    remote: looksRemote(location, role, excerpt),
    contactEmail: extractEmails(rawHtml, excerpt)[0],
    applyUrl: url || undefined,
    sourceKey: `ats:${employer.ats}`,
    sourceName: `${company} (${employer.ats})`,
    sourceUrl: url || ADAPTERS[employer.ats].url(employer.slug),
    excerpt,
    postedAt,
  };
}

export const atsSource: JobSource = {
  key: "ats",
  label: "Company job boards",
  description:
    "Straight from employers' own applicant tracking systems — Greenhouse, Lever, Ashby, " +
    "SmartRecruiters, Workable. No key, first-hand descriptions. Edit config/employers.json " +
    "to choose the companies.",
  carriesEmail: false,
  freshDays: 30,

  async fetch(options: FetchOptions): Promise<SourceResult> {
    const { employers, fromFile } = await loadEmployers();
    const notes: string[] = [];
    if (!fromFile) {
      notes.push(
        `using the built-in list of ${employers.length} companies — put your own in config/employers.json`,
      );
    }

    // One request per employer, run together: they are different hosts, so there
    // is nothing to be gained by waiting between them.
    const results = await Promise.all(
      employers.map(async (employer) => {
        const adapter = ADAPTERS[employer.ats];
        try {
          const data = await getJson(adapter.url(employer.slug));
          const listings = adapter.parse(data, employer).filter((l) => l.role && l.company);
          return { employer, listings };
        } catch (error) {
          return { employer, listings: [], error: (error as Error).message };
        }
      }),
    );

    // A share each, not first-come-first-served. Concatenating and then capping
    // let two large boards fill the entire budget — Stripe's 229 and Figma's 171
    // hit a 400 cap exactly, and the other seven employers vanished without so
    // much as a note to say so.
    const cap = options.limit ?? 500;
    const perEmployer = Math.max(15, Math.floor(cap / Math.max(1, results.length)));

    const listings: SourceListing[] = [];
    let trimmed = 0;
    for (const result of results) {
      if (result.error) {
        // A wrong slug or a company that has moved ATS is the common case, and it
        // must not take the whole fetch down with it.
        notes.push(`${name(result.employer)} (${result.employer.ats}): ${result.error}`);
        continue;
      }
      if (result.listings.length === 0) {
        notes.push(`${name(result.employer)}: no open roles`);
        continue;
      }
      // Filter before trimming, and keep relevant roles ahead of off-field ones so
      // an employer's share is not spent on roles that will be skipped at save time.
      const kept = applyFilters(result.listings, { ...options, limit: undefined }).sort(
        (a, b) => Number(classifyRelevance(b).relevant) - Number(classifyRelevance(a).relevant),
      );
      if (kept.length > perEmployer) trimmed += kept.length - perEmployer;
      listings.push(...kept.slice(0, perEmployer));
    }
    if (trimmed > 0) {
      notes.push(
        `${trimmed} further roles held back so every company gets a share — raise the limit or ` +
          `narrow the search to see them`,
      );
    }

    return { listings, notes };
  },
};
