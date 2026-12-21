import { jobId } from "../id.js";
import { searchJobs } from "../linkedin/client.js";
import { status } from "../linkedin/session.js";
import { applyFilters, looksRemote, type FetchOptions, type JobSource, type SourceResult } from "./types.js";

/**
 * LinkedIn jobs, through your own connected account (npm run cli -- linkedin connect).
 *
 * Inert until connected, and until there is something to search for: LINKEDIN_JOB_KEYWORDS (or a
 * --match term) and optionally LINKEDIN_JOB_LOCATION. Each run is one search against the daily
 * LinkedIn search budget in src/linkedin/guard.ts, shared with people search, so the 4-hourly
 * autofetch cannot use it all up unnoticed.
 *
 * LinkedIn publishes no recruiter address on a listing, so everything here applies by link, or by
 * finding the recruiter: npm run cli -- linkedin people --company "<company>".
 */
export const linkedinSource: JobSource = {
  key: "linkedin",
  label: "LinkedIn (your connected account)",
  description:
    "Job search on LinkedIn as your signed-in account sees it. Needs `npm run cli -- linkedin connect` " +
    "and LINKEDIN_JOB_KEYWORDS in .env. Applies by link; find the recruiter with `linkedin people`.",
  carriesEmail: false,
  needsKey: true,
  freshDays: 14,

  async fetch(options: FetchOptions): Promise<SourceResult> {
    const state = await status();
    if (!state.connected) {
      return {
        listings: [],
        notes: [
          state.expired
            ? "LinkedIn ended the session; connect again with: npm run cli -- linkedin connect"
            : "not connected — run: npm run cli -- linkedin connect",
        ],
      };
    }
    const keywords = options.match?.trim() || process.env.LINKEDIN_JOB_KEYWORDS?.trim();
    if (!keywords) {
      return { listings: [], notes: ["set LINKEDIN_JOB_KEYWORDS in .env (for example: react developer) to search LinkedIn jobs"] };
    }

    const { jobs, notes } = await searchJobs({
      keywords,
      location: process.env.LINKEDIN_JOB_LOCATION?.trim() || undefined,
      remote: options.remoteOnly,
      limit: Math.min(options.limit ?? 25, 50),
    });

    const listings = jobs
      .filter((job) => job.company)
      .map((job) => ({
        id: jobId(job.company, job.title),
        company: job.company,
        role: job.title,
        location: job.location,
        remote: looksRemote(job.title, job.location),
        applyUrl: job.url,
        sourceKey: "linkedin",
        sourceName: "LinkedIn",
        sourceUrl: job.url,
        // Cards carry no description; the title and place are what the fit check gets.
        excerpt: [job.title, job.company, job.location].filter(Boolean).join(" · "),
        postedAt: job.postedAt,
      }));
    return { listings: applyFilters(listings, options), notes };
  },
};
