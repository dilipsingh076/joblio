/**
 * The tracker's door to the claim rules, which now live in shared/ so the web app enforces
 * exactly the same ones. See shared/README.md for why one implementation rather than two.
 */
export * from "../shared/claims.js";
export * from "../shared/cv-claims.js";

import { findExperienceMismatch, findUnsupportedClaim } from "../shared/claims.js";
import { findCvClaim } from "../shared/cv-claims.js";
import type { CvRecord } from "../shared/cv-data.js";

/** The first thing `text` says that neither the CV nor the standing answers support. */
export function findProfileClaim(
  text: string,
  profile: { cv: string; answers: string },
  record: CvRecord,
  job?: { company?: string; role?: string },
): string | undefined {
  return (
    findUnsupportedClaim(profile.answers, text) ??
    findExperienceMismatch(profile.cv, text) ??
    findCvClaim(text, { ...record, answers: profile.answers }, job)
  );
}
