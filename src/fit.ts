import { DEFAULT_PROFILE_ID } from "./db.js";
import { cvRecord } from "./cvdata.js";
import { loadProfile } from "./profile.js";
import { loadSnippets } from "./snippets.js";
import type { JobRecord } from "./types.js";
import { assessFit as assess, rankByFit, type Fit } from "../shared/fit.js";
import { matchCvFrom } from "../shared/cv-data.js";
import { matchJob, type LocationVerdict } from "../shared/match.js";
import { loadPreferences } from "./preferences.js";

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
async function cvText(cvOverride: string | undefined, profileId = DEFAULT_PROFILE_ID): Promise<string> {
  if (cvOverride !== undefined) return cvOverride;
  const profile = await loadProfile(profileId);
  return `${(await cvRecord(profileId)).text} ${profile.answers}`;
}

export async function assessFit(
  job: JobRecord,
  cvOverride?: string,
  profileId = DEFAULT_PROFILE_ID,
): Promise<Fit> {
  return assess(job, await cvText(cvOverride, profileId), await loadSnippets());
}

/** Batch version — loads the profile and snippets once. */
export async function assessAll(
  jobs: JobRecord[],
  cvOverride?: string,
  profileId = DEFAULT_PROFILE_ID,
): Promise<Map<string, Fit>> {
  const cv = await cvText(cvOverride, profileId);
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
/**
 * What the UI and autopilot read for each job.
 *
 * `score` is a real 0–99 percentage from shared/match.ts (skills the listing asks for that the CV
 * has, role fit, location), with the reasons behind it. `raw` keeps the old word-overlap number,
 * which still orders the fetch registry.
 */
export type RankedFit = Fit & {
  score: number;
  raw: number;
  matched: string[];
  missing: string[];
  reasons: string[];
  location: LocationVerdict;
  blockers: string[];
  /** The post names no skill: show that, not the placeholder score. */
  skillsUnknown: boolean;
};

export async function rankAll(
  jobs: JobRecord[],
  cvOverride?: string,
  profileId = DEFAULT_PROFILE_ID,
): Promise<Map<string, RankedFit>> {
  const cv = await cvText(cvOverride, profileId);
  const snippets = await loadSnippets();
  const prefs = await loadPreferences(profileId);
  const ranked = rankByFit(jobs, cv, snippets);
  // Skills and years come from the CV record, so a correction in Profile changes the score.
  const matchCv = cvOverride === undefined ? matchCvFrom(await cvRecord(profileId)) : cvOverride;

  const result = new Map<string, RankedFit>();
  for (const entry of ranked) {
    const match = matchJob(entry.item, matchCv, prefs);
    result.set(entry.item.id, {
      ...entry.fit,
      // A role the old check already called out of field cannot score high on skills alone.
      likelyMismatch: entry.fit.likelyMismatch || !match.inField,
      score: entry.fit.likelyMismatch ? Math.min(match.percent, 30) : match.percent,
      raw: entry.score,
      matched: match.matched,
      missing: match.missing,
      reasons: match.reasons,
      location: match.location,
      blockers: match.blockers,
      skillsUnknown: match.skillsUnknown && match.inField,
    });
  }
  return result;
}
