import { extractEmails } from "../email-extract.js";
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
 * Adzuna — the one aggregator here that needs a key, and the only reason it is worth
 * the exception.
 *
 * Everything else in this registry is keyless on purpose: a source you have to sign up
 * for is a source that stops working the day the account lapses. Adzuna earns its place
 * because it indexes the general market across 20 countries including the UAE and
 * India, which is exactly the gap the other sources leave — the remote feeds are
 * remote-only, the ATS boards are per-employer, and Hacker News is one thread a month.
 *
 * The key is free, has no card attached, and the free tier is generous. Without one this
 * source reports itself as needing setup and is skipped rather than failing the fetch,
 * so nothing breaks by leaving it unconfigured.
 *
 * Adzuna publishes no contact addresses, so everything here applies by link.
 */

/** Where to search. Adzuna is country-scoped, so this has to be chosen. */
const COUNTRY = (process.env.ADZUNA_COUNTRY ?? "gb").toLowerCase();

const APP_ID = () => process.env.ADZUNA_APP_ID?.trim();
const APP_KEY = () => process.env.ADZUNA_APP_KEY?.trim();

export function adzunaConfigured(): boolean {
  return Boolean(APP_ID() && APP_KEY());
}

/**
 * Countries Adzuna covers, for the setup note. Listed because the country code is the
 * one setting people get wrong — searching "gb" for UAE roles returns nothing and looks
 * like a broken key.
 */
export const ADZUNA_COUNTRIES = [
  "gb", "us", "at", "au", "be", "br", "ca", "ch", "de", "es",
  "fr", "in", "it", "mx", "nl", "nz", "pl", "sg", "za", "ae",
];

interface AdzunaResult {
  id?: number | string;
  title?: string;
  description?: string;
  created?: string;
  redirect_url?: string;
  company?: { display_name?: string };
  location?: { display_name?: string };
  contract_time?: string;
}

export const adzunaSource: JobSource = {
  key: "adzuna",
  label: "Adzuna (needs a free key)",
  description:
    "The general job market across 20 countries including UAE and India — the gap the other " +
    "sources leave. Needs one free API key with no card: sign up at developer.adzuna.com, then " +
    "put ADZUNA_APP_ID and ADZUNA_APP_KEY in .env. Applies by link.",
  carriesEmail: false,
  needsKey: true,
  freshDays: 30,

  async fetch(options: FetchOptions): Promise<SourceResult> {
    const id = APP_ID();
    const key = APP_KEY();
    if (!id || !key) {
      // Not an error: an unconfigured source should be inert, not noisy. The registry
      // reports the note and carries on with the keyless sources.
      return {
        listings: [],
        notes: [
          "no key yet — get one free at developer.adzuna.com (no card), then add " +
            "ADZUNA_APP_ID and ADZUNA_APP_KEY to .env. Set ADZUNA_COUNTRY too: it defaults " +
            `to "gb", and searching the wrong country returns nothing and looks like a bad key.`,
        ],
      };
    }

    if (!ADZUNA_COUNTRIES.includes(COUNTRY)) {
      return {
        listings: [],
        notes: [
          `ADZUNA_COUNTRY is "${COUNTRY}", which Adzuna does not cover. ` +
            `Pick one of: ${ADZUNA_COUNTRIES.join(", ")}.`,
        ],
      };
    }

    const url = new URL(`https://api.adzuna.com/v1/api/jobs/${COUNTRY}/search/1`);
    url.searchParams.set("app_id", id);
    url.searchParams.set("app_key", key);
    url.searchParams.set("results_per_page", String(Math.min(options.limit ?? 50, 50)));
    url.searchParams.set("content-type", "application/json");
    if (options.match) url.searchParams.set("what", options.match);
    // Adzuna has no remote flag; the term is the only lever, and looksRemote below
    // still decides per listing.
    else if (options.remoteOnly) url.searchParams.set("what", "remote");

    const response = await fetch(url, {
      headers: { accept: "application/json", "user-agent": "jopapplier (personal job tracker)" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      // 401 here means the key is wrong, which is worth saying plainly rather than
      // reporting a bare status code.
      throw new Error(
        response.status === 401
          ? "Adzuna rejected the key — check ADZUNA_APP_ID and ADZUNA_APP_KEY in .env"
          : `HTTP ${response.status}`,
      );
    }

    const data = (await response.json()) as { results?: AdzunaResult[]; count?: number };
    const rows = data.results ?? [];

    const listings: SourceListing[] = [];
    for (const row of rows) {
      const role = (row.title ?? "").replace(/<[^>]+>/g, "").trim();
      const company = (row.company?.display_name ?? "").trim();
      if (!role || !company) continue;
      const where = row.location?.display_name;
      const excerpt = toText(row.description ?? "");
      listings.push({
        id: jobId(company, role),
        company,
        role,
        location: where,
        remote: looksRemote(where, role, excerpt),
        contactEmail: extractEmails(row.description ?? "", excerpt)[0],
        applyUrl: row.redirect_url,
        sourceKey: "adzuna",
        sourceName: "Adzuna",
        sourceUrl: row.redirect_url ?? "https://www.adzuna.com/",
        excerpt,
        postedAt: row.created,
      });
    }

    const notes = [`${COUNTRY.toUpperCase()} — ${rows.length} of about ${data.count ?? "?"} matches`];
    return { listings: applyFilters(listings, options), notes };
  },
};
