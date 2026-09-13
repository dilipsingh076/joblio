import { loadProfile } from "./profile.js";
import { loadSnippets } from "./snippets.js";
import type { JobRecord } from "./types.js";
import { assessFit as assess, rankByFit, type Fit } from "../shared/fit.js";

/**
 * The tracker's door to the in-field gate, which now lives in shared/fit.ts.
 *
 * What stays here is the only Node-specific part: finding out whose CV to judge against and
 * loading the snippet list off disk. The judgement itself is shared, because the web app has
 * to hold back the same roles this does — and 13 applications to housekeeping, nursing and
 * data-entry roles from a React CV is what happens when that judgement is wrong in one place.
 */

export type { Fit };
export { cvVocabulary, rankByFit, scoreAgainstCv } from "../shared/fit.js";

/**
 * Whose CV to judge against.
 *
 * The CV can be supplied rather than loaded: the job-source registry ranks listings against
 * whichever CV it was handed, and the public board would otherwise judge a visitor's fit
 * against the owner's profile.
 */
async function cvText(cvOverride: string | undefined): Promise<string> {
  if (cvOverride !== undefined) return cvOverride;
  const profile = await loadProfile();
  return `${profile.cv} ${profile.answers}`;
}

export async function assessFit(job: JobRecord, cvOverride?: string): Promise<Fit> {
  return assess(job, await cvText(cvOverride), await loadSnippets());
}

/** Batch version — loads the profile and snippets once. */
export async function assessAll(
  jobs: JobRecord[],
  cvOverride?: string,
): Promise<Map<string, Fit>> {
  const cv = await cvText(cvOverride);
  const snippets = await loadSnippets();

  const result = new Map<string, Fit>();
  for (const job of jobs) result.set(job.id, assess(job, cv, snippets));
  return result;
}

/**
 * Every job scored and ordered against the CV, best first.
 *
 * `assessAll` answers "may this be applied to" — a gate built to keep nursing and warehouse roles
 * out of an engineering search, which it does. On a feed that is already engineering-only it has
 * almost nothing to reject: 104 of 207 openings here share no word with the CV and every one of them
 * passes, because the gate clears any title containing "engineer".
 *
 * Ranking is the question that is actually left: not "is this a job I could do" but "is this my kind
 * of work". The scorer weights a CV word by how rare it is in that CV, so "terraform" counts and
 * "developer" barely does — which is what separates a React role from an Android one when both are
 * titled "Senior Engineer".
 */
export async function rankAll(
  jobs: JobRecord[],
  cvOverride?: string,
): Promise<Map<string, Fit & { score: number; matched: string[] }>> {
  const cv = await cvText(cvOverride);
  const snippets = await loadSnippets();
  const ranked = rankByFit(jobs, cv, snippets);

  const result = new Map<string, Fit & { score: number; matched: string[] }>();
  for (const entry of ranked) {
    result.set(entry.item.id, { ...entry.fit, score: entry.score, matched: entry.matched });
  }
  return result;
}
