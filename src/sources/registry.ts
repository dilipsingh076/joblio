import { isHosted } from "../auth.js";
import { classifyRelevance, type RelevanceResult } from "../../shared/relevance.js";
import { adzunaSource } from "./adzuna.js";
import { alertsSource } from "./alerts.js";
import { atsSource } from "./ats.js";
import { feedsSource } from "./feeds.js";
import { hnSource } from "./hnsource.js";
import { importedSource } from "./imported.js";
import { linkedinSource } from "./linkedin.js";
import { assessAll } from "../fit.js";
import type { FetchOptions, JobSource, SourceListing } from "./types.js";

/**
 * Every job source, behind one call.
 *
 * Four connectors fetched independently gave four lists with the same roles in
 * them, four different caps, and no way to say where a row came from. This merges
 * them, collapses the duplicates, ranks what is left against the CV, and keeps the
 * provenance on every row.
 */

export const SOURCES: JobSource[] = [
  hnSource,
  atsSource,
  feedsSource,
  importedSource,
  alertsSource,
  // Needs a connected LinkedIn account; inert, with a note, until then.
  linkedinSource,
  // Last because it is the only one needing setup; an unconfigured source returns
  // nothing and a note rather than an error, so its position costs nothing.
  adzunaSource,
];

export function sourceByKey(key: string): JobSource | undefined {
  return SOURCES.find((source) => source.key === key);
}

export interface RankedListing extends SourceListing {
  /** 0-100. How much of the role lines up with the CV. */
  score: number;
  /** The CV words behind the score, so a ranking can be argued with. */
  matched: string[];
  /** True when nothing in the CV supports this role at all, or the role is clearly off-field. */
  unrelated: boolean;
  /** Deterministic service/industry classification for the listing. */
  relevance?: RelevanceResult;
  /** Every source that carried this same listing. */
  seenIn: string[];
}

export interface MergedResult {
  listings: RankedListing[];
  notes: string[];
  perSource: Array<{ key: string; label: string; found: number; kept: number; error?: string }>;
  duplicates: number;
  /** Count of merged listings marked clearly off-field by the deterministic classifier. */
  skippedOffField: number;
}

/**
 * The parameters that identify *which* posting a URL points at.
 *
 * Everything else in a query string is analytics, and dropping it is what stops the
 * same job arriving twice from two sources. But some boards put the identity in the
 * query rather than the path, and on those, dropping it merges the entire board into
 * one row: every Indeed posting lives at /viewjob and is told apart only by `jk`, so
 * a 25-result page deduped down to a single job.
 */
const ID_PARAMS = new Set([
  "jk", // Indeed
  "vjk", // Indeed, the pane's currently-open job
  "currentjobid", // LinkedIn search with a job open
  "gh_jid", // Greenhouse
  "jobid",
  "job_id",
  "id",
]);

/** Two URLs pointing at the same posting should not read as two openings. */
function normaliseUrl(url: string | undefined): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "");
    const path = parsed.pathname.replace(/\/+$/, "");
    // Sorted, so the same two parameters in a different order still match.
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

const STOP = new Set([
  "the", "and", "for", "with", "you", "our", "are", "will", "have", "this", "that", "from",
  "your", "們", "who", "all", "can", "not", "but", "his", "her", "its", "job", "role", "work",
  "team", "years", "year", "senior", "junior", "lead", "staff", "principal", "remote", "hybrid",
  "full", "time", "part", "contract", "new", "join", "help", "build", "using", "across",
]);

function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z][a-z0-9+#.]{2,}/g) ?? []).filter((w) => !STOP.has(w));
}

/**
 * Scores a listing against the CV.
 *
 * Deliberately simple and explainable: the words shared between the role title and
 * the CV, weighted above words shared with the body of the listing. A ranking
 * nobody can interrogate is worse than no ranking, so the matched words come back
 * with the score.
 *
 * The title matters far more than the description — a "Senior Account Executive"
 * posting at a software company is full of engineering words that say nothing about
 * whether the job suits an engineer.
 */
export function rank(listings: SourceListing[], cv: string): RankedListing[] {
  const cvWords = new Set(words(cv));
  if (cvWords.size === 0) {
    return listings.map((l) => ({ ...l, score: 0, matched: [], unrelated: false, seenIn: [l.sourceName] }));
  }

  /**
   * How much a shared word is worth, learned from the listings themselves.
   *
   * Raw overlap ranked "Amoi Group — Management" at 81 and put Business
   * Development roles above engineering ones, because "management", "development"
   * and "business" appear in this CV and in half the postings. A word common
   * across the whole set says nothing; a rare one says a great deal. Deriving the
   * weight from frequency means no hand-kept list of important words to go stale.
   */
  const docFreq = new Map<string, number>();
  for (const listing of listings) {
    for (const word of new Set(words(`${listing.role} ${listing.excerpt}`))) {
      docFreq.set(word, (docFreq.get(word) ?? 0) + 1);
    }
  }
  const total = Math.max(1, listings.length);
  const weight = (word: string) => {
    const seen = docFreq.get(word) ?? 1;
    // 1 for a word unique to one listing, tending to 0 for one in all of them.
    return Math.log(total / seen) / Math.log(total);
  };

  return listings
    .map((listing) => {
      const titleWords = [...new Set(words(listing.role))];
      const bodyWords = [...new Set(words(listing.excerpt))].slice(0, 150);
      const titleHits = titleWords.filter((w) => cvWords.has(w));
      const bodyHits = bodyWords.filter((w) => cvWords.has(w));

      const titleValue = titleHits.reduce((sum, w) => sum + weight(w), 0);
      const bodyValue = bodyHits.reduce((sum, w) => sum + weight(w), 0);

      // Against the title's own length, so a long title is not penalised for the
      // words that did not match — but with a floor, because "Management" is one
      // word and matching it should not read as a perfect fit.
      const titleDenominator = Math.max(3, titleWords.length);
      const titleShare = titleValue / titleDenominator;

      const score = Math.round(
        Math.min(100, titleShare * 100 + Math.min(bodyValue, 6) * 4 + (listing.remote ? 4 : 0)),
      );

      // Sorted by what it contributed, so the reason for a ranking reads first.
      const matched = [...new Set([...titleHits, ...bodyHits])]
        .sort((a, b) => weight(b) - weight(a))
        .slice(0, 8);

      return {
        ...listing,
        score,
        matched,
        // Nothing distinctive matched anywhere. `fetchSources` overrides this with fit.ts's
        // verdict when it has the CV — see the note there; that is the authority on field membership.
        unrelated: titleHits.length === 0 && bodyValue < 1.5,
        seenIn: [listing.sourceName],
      };
    })
    .sort((a, b) => b.score - a.score);
}

/**
 * Fetches the chosen sources, merges them and ranks the result.
 *
 * A source that fails is reported and skipped: one board being down should not cost
 * the whole search.
 */
export async function fetchSources(
  keys: string[],
  options: FetchOptions & { cv?: string; freshOnly?: boolean; sources?: JobSource[] } = {},
): Promise<MergedResult> {
  const pool = options.sources ?? SOURCES;
  const asked =
    keys.length > 0
      ? pool.filter((s) => keys.includes(s.key))
      : pool.filter((s) => {
          if (s.key === "linkedin") {
            return !isHosted() && process.env.LINKEDIN_AUTOFETCH?.trim() === "1";
          }
          if (isHosted() && !options.profileId && (s.key === "imported" || s.key === "alerts")) {
            return false;
          }
          return true;
        });
  const notes: string[] = [];
  /**
   * LinkedIn is searched only when asked for by name (`--source linkedin`, or ticked in the UI).
   * "Every source" also means the timer that runs every few hours, and searching LinkedIn as the
   * user on a timer, unseen, is exactly the pattern that gets accounts restricted.
   */
  if (keys.length === 0 && !asked.some((s) => s.key === "linkedin")) {
    notes.push("linkedin: skipped unless asked for (--source linkedin), or set LINKEDIN_AUTOFETCH=1");
  }

  /**
   * A mailbox is never opened without being asked for.
   *
   * Skipped rather than refused: one guarded source must not fail a fetch across five unguarded
   * ones. The note says what was left out and why, so the omission is visible rather than silent.
   */
  const chosen = asked.filter((source) => {
    if (isHosted() && source.key === "linkedin") {
      notes.push("LinkedIn is disabled in hosted mode.");
      return false;
    }
    if (!source.readsMailbox || options.consent === true) return true;
    notes.push(
      `${source.label} was skipped: it opens your mailbox, which needs explicit consent.`,
    );
    return false;
  });
  const perSource: MergedResult["perSource"] = [];

  const results = await Promise.all(
    chosen.map(async (source) => {
      try {
        const result = await source.fetch(options);
        return { source, listings: result.listings, notes: result.notes };
      } catch (error) {
        return { source, listings: [], notes: [], error: (error as Error).message };
      }
    }),
  );

  const byId = new Map<string, RankedListing>();
  const byUrl = new Map<string, string>();
  let duplicates = 0;

  for (const result of results) {
    if (result.error) {
      perSource.push({
        key: result.source.key, label: result.source.label, found: 0, kept: 0, error: result.error,
      });
      notes.push(`${result.source.label}: ${result.error}`);
      continue;
    }
    for (const note of result.notes) notes.push(`${result.source.label}: ${note}`);

    let kept = 0;
    for (const listing of result.listings) {
      // A role closed weeks ago is not an opening. Each source says how long its
      // listings stay worth showing.
      if (options.freshOnly && listing.postedAt) {
        const age = (Date.now() - Date.parse(listing.postedAt)) / 86_400_000;
        if (Number.isFinite(age) && age > result.source.freshDays) continue;
      }

      const urlKey = normaliseUrl(listing.applyUrl);
      const existingId = byId.has(listing.id) ? listing.id : urlKey ? byUrl.get(urlKey) : undefined;
      if (existingId) {
        // Same opening, different source. Record where else it was seen rather than
        // showing it twice — three rows for one job means three applications.
        const existing = byId.get(existingId)!;
        if (!existing.seenIn.includes(listing.sourceName)) existing.seenIn.push(listing.sourceName);
        // Prefer a version that carries an address: it is the only kind that can be
        // emailed rather than applied to by hand.
        if (!existing.contactEmail && listing.contactEmail) existing.contactEmail = listing.contactEmail;
        if (!existing.excerpt && listing.excerpt) existing.excerpt = listing.excerpt;
        duplicates++;
        continue;
      }

      const ranked: RankedListing = {
        ...listing, score: 0, matched: [], unrelated: false, seenIn: [listing.sourceName],
      };
      byId.set(listing.id, ranked);
      if (urlKey) byUrl.set(urlKey, listing.id);
      kept++;
    }
    perSource.push({
      key: result.source.key, label: result.source.label, found: result.listings.length, kept,
    });
  }

  const merged = [...byId.values()];
  const relevanceById = new Map<string, RelevanceResult>();
  let skippedOffField = 0;
  for (const listing of merged) {
    const relevance = classifyRelevance(listing);
    relevanceById.set(listing.id, relevance);
    if (!relevance.relevant) skippedOffField++;
  }

  const ranked = options.cv ? rank(merged, options.cv) : merged;
  // Ranking loses seenIn/relevance if it rebuilds the objects, so carry them across.
  const seen = new Map(merged.map((l) => [l.id, l.seenIn]));
  for (const listing of ranked) {
    listing.seenIn = seen.get(listing.id) ?? listing.seenIn;
    const relevance = relevanceById.get(listing.id);
    if (relevance) {
      listing.relevance = relevance;
      if (!relevance.relevant) listing.unrelated = true;
    }
  }

  if (options.cv) {
    /**
     * Whether a role is in the candidate's field is a different question from how
     * much vocabulary it shares with their CV, and word overlap cannot tell them
     * apart: it ranked "Data Labeling Specialists" and "Amazon Store Manager" above
     * a DevOps role. fit.ts already answers the first question and was tuned against
     * 28 real cases, so it decides in or out and the score only orders what is in.
     */
    const fits = await assessAll(
      // The role title only. fit.ts matches a snippet domain across role *and*
      // notes, so handing it a 400-character description let any posting that
      // mentioned "react" or "data" claim a technical domain — "Data Labeling
      // Specialists" and "Amazon Store Manager" both cleared the check that way.
      ranked.map((l) => ({
        id: l.id, company: l.company, role: l.role, status: "NEW" as const,
        addedAt: new Date().toISOString(),
      })),
      options.cv,
    );
    for (const listing of ranked) {
      const offField = listing.relevance?.relevant === false;
      listing.unrelated = offField || (fits.get(listing.id)?.likelyMismatch ?? listing.unrelated);
    }
    // In-field first, then by score. An out-of-field role is still listed — it is
    // not this tool's place to hide a job — but it is never at the top.
    ranked.sort((a, b) => Number(a.unrelated) - Number(b.unrelated) || b.score - a.score);
  } else {
    ranked.sort((a, b) => Number(a.unrelated) - Number(b.unrelated));
  }

  if (skippedOffField > 0) {
    notes.push(`Skipped ${skippedOffField} clearly off-field listing(s)`);
  }

  return { listings: ranked, notes, perSource, duplicates, skippedOffField };
}

/** Splits merged listings into savable ones (never clearly off-field) and skipped count. */
export function partitionRelevantListings(
  listings: RankedListing[],
  options: { includeCvMismatch?: boolean } = {},
): { savable: RankedListing[]; skippedOffField: number } {
  let skippedOffField = 0;
  const savable: RankedListing[] = [];
  for (const listing of listings) {
    const offField = listing.relevance
      ? !listing.relevance.relevant
      : !classifyRelevance(listing).relevant;
    if (offField) {
      skippedOffField++;
      continue;
    }
    if (!options.includeCvMismatch && listing.unrelated) {
      continue;
    }
    savable.push(listing);
  }
  return { savable, skippedOffField };
}
