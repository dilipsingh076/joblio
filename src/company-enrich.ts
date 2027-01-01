import { isHosted } from "./auth.js";
import { lookupCompany, type CompanyLookup, type PageFetcher } from "./company-lookup.js";
import { listProfiles } from "./profiles.js";
import * as store from "./store.js";
import type { JobRecord } from "./types.js";

/**
 * Finds each company's own website, careers page, contact page and hiring email for jobs that
 * have no contact email, so we can apply on the company's main site as well as on the job board.
 *
 * One lookup per company (many jobs share one). The links are saved on every job of that company
 * and a found email fills the contact email when none is set. A company with nothing found is
 * marked with `companyLookupAt` and not retried for RETRY_DAYS. Turn off with COMPANY_LOOKUP=0.
 */

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const PROFILES = ["me", "coretechmx-solutions"];
const APPLIED = new Set(["SENT", "REPLIED", "REJECTED"]);
const RETRY_DAYS = 14;

export const fetchPage: PageFetcher = async (url) => {
  try {
    const response = await fetch(url, {
      headers: { "user-agent": UA, accept: "text/html,*/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(12_000),
    });
    const type = response.headers.get("content-type") ?? "";
    if (!/html|text/i.test(type)) return { status: response.status, body: "", finalUrl: response.url };
    return { status: response.status, body: (await response.text()).slice(0, 400_000), finalUrl: response.url };
  } catch {
    return undefined;
  }
};

export interface EnrichOptions {
  concurrency?: number;
  limit?: number;
  save?: boolean;
  fetchPage?: PageFetcher;
}

export interface EnrichResult {
  jobsWithoutEmail: number;
  companies: Array<{ company: string; jobs: string[]; found?: CompanyLookup }>;
  saved: number;
}

let running = false;

export function companyLookupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.COMPANY_LOOKUP !== "0";
}

export async function enrichCompanies(options: EnrichOptions = {}): Promise<EnrichResult> {
  const { concurrency = 4, limit = Infinity, save = true, fetchPage: fetcher = fetchPage } = options;
  const result: EnrichResult = { jobsWithoutEmail: 0, companies: [], saved: 0 };
  if (running) return result;
  running = true;
  try {
    const targetProfiles = isHosted() ? listProfiles().map((p) => p.id) : PROFILES;
    const jobs = new Map<string, { job: JobRecord; profiles: string[] }>();
    for (const profile of targetProfiles) {
      const loaded = await store.load(profile, { shared: true }).catch(() => [] as JobRecord[]); // a profile that does not exist yet
      for (const job of loaded) {
        const entry = jobs.get(job.id) ?? { job, profiles: [] };
        entry.profiles.push(profile);
        jobs.set(job.id, entry);
      }
    }
    const cutoff = Date.now() - RETRY_DAYS * 24 * 60 * 60_000;
    const todo = [...jobs.values()].filter(({ job }) => {
      if (APPLIED.has(job.status) || job.contactEmail?.trim() || job.companyUrl) return false;
      const tried = job.companyLookupAt ? Date.parse(job.companyLookupAt) : 0;
      return !(tried > cutoff);
    });
    result.jobsWithoutEmail = todo.length;

    const byCompany = new Map<string, typeof todo>();
    for (const entry of todo) {
      // One person's private post must not feed a result saved on other people's jobs.
      const key = `${entry.job.ownerProfileId ?? ""}|${entry.job.company.trim().toLowerCase()}`;
      byCompany.set(key, [...(byCompany.get(key) ?? []), entry]);
    }
    const groups = [...byCompany.values()].slice(0, limit);

    let next = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next < groups.length) {
          const group = groups[next++]!;
          const sample = group[0]!.job;
          const raw = group.map((g) => g.job.raw ?? "").join("\n").slice(0, 20_000);
          let found: CompanyLookup | undefined;
          try {
            found = await lookupCompany({ company: sample.company, applyUrl: sample.applyUrl, raw, notes: sample.notes }, fetcher);
          } catch {
            found = undefined;
          }
          result.companies.push({ company: sample.company, jobs: group.map((g) => g.job.id), ...(found ? { found } : {}) });
          if (!save) continue;
          for (const entry of group) {
            const patch: Partial<JobRecord> = { companyLookupAt: new Date().toISOString() };
            if (found) {
              patch.companyUrl = found.website;
              if (found.careersUrl) patch.careersUrl = found.careersUrl;
              if (found.contactUrl) patch.companyContactUrl = found.contactUrl;
              if (found.emails[0]) {
                patch.contactEmail = found.emails[0];
                patch.contactEmailSource = "company-site";
              }
            }
            for (const profile of entry.profiles) {
              try {
                await store.update(entry.job.id, patch, profile);
              } catch {
                // The job was removed while we were looking: nothing to save.
              }
            }
            result.saved++;
          }
        }
      }),
    );
    return result;
  } finally {
    running = false;
  }
}

/** Fire-and-forget after new jobs are saved. Never throws and never blocks the caller. */
export function enrichInBackground(): void {
  if (!companyLookupEnabled()) return;
  void enrichCompanies()
    .then((r) => {
      const found = r.companies.filter((c) => c.found).length;
      if (r.companies.length > 0) console.log(`[company-lookup] ${found}/${r.companies.length} companies found a website`);
    })
    .catch((error) => console.warn(`[company-lookup] failed: ${(error as Error).message}`));
}
