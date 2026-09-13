// Combining diacritical marks, built from escapes so the source stays ASCII.
const COMBINING_MARKS = new RegExp("[\\u0300-\\u036f]", "g");

function slugPart(value: string): string {
  return value
    .normalize("NFKD")
    .replace(COMBINING_MARKS, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Stable id for a job. Ids key out/<id>/, the on-disk draft cache, and dedupe
 * on re-ingest, so this must stay deterministic for a given company+role.
 */
export function jobId(company: string, role: string): string {
  const parts = [slugPart(company), slugPart(role)].filter(Boolean);
  const id = parts.join("-").slice(0, 80).replace(/-+$/g, "");
  return id || "untitled";
}

/** Disambiguates when two different openings slug to the same id. */
export function uniqueJobId(company: string, role: string, taken: Set<string>): string {
  const base = jobId(company, role);
  if (!taken.has(base)) return base;
  for (let n = 2; n < 100; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}
