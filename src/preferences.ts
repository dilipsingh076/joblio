import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonAtomic } from "./atomic.js";
import { DEFAULT_PROFILE_ID } from "./db.js";
import { profileDirFor } from "./paths.js";
import { loadProfile } from "./profile.js";
import type { MatchPreferences } from "../shared/match.js";

/**
 * Where and how the person will work: the country they live in, whether remote is fine, and
 * whether they would relocate. Matching uses it to stop ranking "On site in NYC" and "Remote, US
 * only" at the top for someone in India.
 *
 * Stored in profile/preferences.json (scoped per user/profile in hosted mode). Until the person
 * sets it, the country is guessed from their own details (location, then phone country code), and
 * the guess is marked as one.
 */

const prefsFile = (profileId = DEFAULT_PROFILE_ID) => join(profileDirFor(profileId), "preferences.json");

export interface Preferences extends MatchPreferences {
  /** False until the person has confirmed these, so the UI can ask. */
  confirmed?: boolean;
  /** Daily fetch time, HH:MM in local time. */
  fetchAt?: string;
}

const COUNTRY_HINTS: Array<[string, RegExp]> = [
  ["India", /\b(india|maharashtra|karnataka|delhi|mumbai|thane|pune|bangalore|bengaluru|hyderabad|chennai|kolkata|gujarat|noida|gurgaon|gurugram)\b|^\+91/i],
  ["UAE", /\b(uae|dubai|abu dhabi|sharjah)\b|^\+971/i],
  ["United States", /\b(usa|united states|california|new york|texas)\b|^\+1\b/i],
  ["United Kingdom", /\b(uk|united kingdom|england|london)\b|^\+44/i],
  ["Canada", /\b(canada|toronto|vancouver)\b/i],
  ["Singapore", /\bsingapore\b|^\+65/i],
  ["Australia", /\b(australia|sydney|melbourne)\b|^\+61/i],
];

function guessCountry(...hints: Array<string | undefined>): string | undefined {
  for (const hint of hints) {
    if (!hint) continue;
    for (const [country, pattern] of COUNTRY_HINTS) if (pattern.test(hint.trim())) return country;
  }
  return undefined;
}

export async function loadPreferences(profileId = DEFAULT_PROFILE_ID): Promise<Preferences> {
  const stored = await readFile(prefsFile(profileId), "utf8")
    .then((raw) => JSON.parse(raw) as Preferences)
    .catch(() => undefined);
  if (stored?.country) return { remote: true, relocate: false, fetchAt: "09:00", ...stored };

  const profile = await loadProfile(profileId).catch(() => undefined);
  const country = guessCountry(profile?.sender.location, profile?.sender.phone);
  const city = profile?.sender.location?.split(/[,\s]+/)[0];
  return {
    country,
    cities: city ? [city] : [],
    remote: true,
    relocate: false,
    fetchAt: "09:00",
    confirmed: false,
    ...stored,
  };
}

export async function savePreferences(
  patch: Partial<Preferences>,
  profileId = DEFAULT_PROFILE_ID,
): Promise<Preferences> {
  const current = await loadPreferences(profileId);
  const next: Preferences = {
    ...current,
    ...(typeof patch.country === "string" ? { country: patch.country.trim() || undefined } : {}),
    ...(Array.isArray(patch.cities) ? { cities: patch.cities.map(String).map((c) => c.trim()).filter(Boolean) } : {}),
    ...(typeof patch.remote === "boolean" ? { remote: patch.remote } : {}),
    ...(typeof patch.relocate === "boolean" ? { relocate: patch.relocate } : {}),
    ...(typeof patch.sponsorship === "boolean" ? { sponsorship: patch.sponsorship } : {}),
    ...(Array.isArray(patch.languages) ? { languages: patch.languages.map(String).map((l) => l.trim()).filter(Boolean) } : {}),
    ...(typeof patch.fetchAt === "string" && /^\d{2}:\d{2}$/.test(patch.fetchAt) ? { fetchAt: patch.fetchAt } : {}),
    confirmed: true,
  };
  await writeJsonAtomic(prefsFile(profileId), next);
  return next;
}
