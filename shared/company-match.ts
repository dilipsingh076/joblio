import { skillsIn } from "./match.js";

/**
 * Matching for a company profile (selling software services, not applying as a candidate).
 *
 * Uses ONLY the company's own `company.json` (services, tech, projects) and `facts.md`.
 * Candidate rules — CV, visa sponsorship, on-site location, relocation, languages,
 * seniority, and engineering-title gates — do not apply.
 *
 * Returns `undefined` when the company profile has no services/tech/projects/facts yet,
 * or when the lead has no tech or service terms to compare, so the UI shows no score
 * rather than a made-up one.
 */

export interface CompanyMatchInput {
  services?: string[];
  tech?: string[];
  projects?: Array<{ name?: string; description?: string; tech?: string }>;
}

export interface CompanyLeadInput {
  role?: string;
  company?: string;
  notes?: string;
  raw?: string;
}

export interface CompanyMatch {
  score: number;
  percent: number;
  matched: string[];
  missing: string[];
  serviceMatches: string[];
  reasons: string[];
  likelyMismatch: false;
  overlap: string[];
  domain: string;
  blockers: string[];
}

const SERVICE_STOP_WORDS = new Set([
  "and",
  "for",
  "the",
  "with",
  "from",
  "into",
  "over",
  "that",
  "this",
  "your",
  "our",
  "end",
  "full",
  "team",
  "work",
  "using",
  "based",
  "help",
  "build",
  "make",
  "custom",
  "services",
  "service",
  "solutions",
  "solution",
  "development",
  "engineering",
  "software",
  "systems",
  "system",
  "project",
  "projects",
  "app",
  "apps",
  "application",
  "applications",
]);

function significantWords(text: string): string[] {
  return [...new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9+#.]+/)
      .filter((w) => w.length >= 3 && !SERVICE_STOP_WORDS.has(w)),
  )];
}

/** Extracts bullet or comma-separated service entries from a `Services` section in facts.md. */
function servicesFromFacts(facts: string): string[] {
  if (!facts.trim()) return [];
  const out: string[] = [];
  const lines = facts.split(/\r?\n/);
  let inServices = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^#{1,6}\s+/.test(line)) {
      inServices = /\b(?:services?|offerings?|capabilities)\b/i.test(line);
      continue;
    }
    if (/^(?:services?|offerings?|capabilities)\s*:/i.test(line)) {
      const rest = line.replace(/^[^:]+:/, "").trim();
      if (rest) out.push(...rest.split(/[,;]/).map((s) => s.trim()).filter(Boolean));
      inServices = true;
      continue;
    }
    if (inServices && line) {
      if (/^[-*•]\s+/.test(line)) {
        out.push(line.replace(/^[-*•]\s+/, "").trim());
      } else if (/^[A-Za-z][^:]{1,60}:$/.test(line)) {
        inServices = false;
      } else {
        out.push(line);
      }
    }
  }
  return out;
}

function uniqueStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function hasCompanySignals(company: CompanyMatchInput, facts: string): boolean {
  if (facts.trim()) return true;
  if ((company.services ?? []).some((s) => s.trim())) return true;
  if ((company.tech ?? []).some((t) => t.trim())) return true;
  if (
    (company.projects ?? []).some(
      (p) => (p.name ?? "").trim() || (p.description ?? "").trim() || (p.tech ?? "").trim(),
    )
  ) {
    return true;
  }
  return false;
}

/** Matches a declared service phrase against lead text without falling back to stop words. */
function serviceMatchesText(service: string, leadLower: string, leadWords: Set<string>): boolean {
  const phrase = service.toLowerCase().trim();
  if (!phrase) return false;
  if (phrase.length >= 4 && leadLower.includes(phrase)) return true;

  const words = significantWords(service);
  if (words.length === 0) return false;
  if (words.length === 1) return leadWords.has(words[0]!);
  const hits = words.filter((w) => leadWords.has(w)).length;
  return hits >= Math.ceil(words.length / 2);
}

/**
 * Matches one lead/contract/project against the company's own profile (`company.json` + `facts.md`).
 * Returns `undefined` when no honest score can be computed.
 */
export function matchCompanyLead(
  lead: CompanyLeadInput,
  company: CompanyMatchInput,
  facts: string,
): CompanyMatch | undefined {
  if (!hasCompanySignals(company, facts)) return undefined;

  const leadText = [lead.role, lead.notes, lead.raw].filter(Boolean).join("\n").trim();
  if (!leadText) return undefined;

  const projectText = (company.projects ?? [])
    .map((p) => [p.name, p.tech, p.description].filter(Boolean).join(" "))
    .join("\n");
  const services = uniqueStrings([...(company.services ?? []), ...servicesFromFacts(facts)]);
  const companyText = [
    (company.tech ?? []).join(", "),
    services.join(", "),
    projectText,
    facts,
  ]
    .filter(Boolean)
    .join("\n");

  const companySkills = skillsIn(companyText);
  const leadSkills = skillsIn(leadText);

  const matched = [...leadSkills].filter((skill) => companySkills.has(skill));
  const missing = [...leadSkills].filter((skill) => !companySkills.has(skill));

  const leadLower = leadText.toLowerCase();
  const leadWords = new Set(leadLower.split(/[^a-z0-9+#.]+/).filter(Boolean));
  const serviceMatches = services.filter((service) => serviceMatchesText(service, leadLower, leadWords));

  // If the lead mentions neither any recognized tech skill nor any declared service, show no score.
  if (leadSkills.size === 0 && serviceMatches.length === 0) return undefined;

  let score: number;
  if (leadSkills.size > 0 && serviceMatches.length > 0) {
    const techRatio = matched.length / leadSkills.size;
    score = Math.round(Math.min(99, techRatio * 75 + Math.min(25, serviceMatches.length * 15)));
  } else if (leadSkills.size > 0) {
    score = Math.round(Math.min(99, (matched.length / leadSkills.size) * 90));
  } else {
    score = Math.round(Math.min(90, 45 + serviceMatches.length * 15));
  }

  const reasons: string[] = [];
  if (matched.length > 0) reasons.push(`Matches tech: ${matched.slice(0, 6).join(", ")}`);
  if (serviceMatches.length > 0) reasons.push(`Matches services: ${serviceMatches.slice(0, 4).join(", ")}`);
  if (missing.length > 0) reasons.push(`Not listed in company profile: ${missing.slice(0, 5).join(", ")}`);

  const overlap = uniqueStrings([...matched, ...serviceMatches]);
  return {
    score: Math.max(0, Math.min(99, score)),
    percent: Math.max(0, Math.min(99, score)),
    matched,
    missing,
    serviceMatches,
    reasons,
    likelyMismatch: false,
    overlap,
    domain: "company",
    blockers: [],
  };
}
