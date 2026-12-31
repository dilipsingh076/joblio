import { readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { writeFileAtomic, writeJsonAtomic } from "./atomic.js";
import { DEFAULT_PROFILE_ID, database, transaction } from "./db.js";
import { profileDirFor } from "./paths.js";

export type ProfileType = "person" | "company";

export interface ProfileRecord {
  id: string;
  type: ProfileType;
  name: string;
  createdAt: string;
}

export interface CompanyProject {
  name: string;
  description: string;
  tech?: string;
  url?: string;
}

export interface CompanyConfig {
  name: string;
  website: string;
  linkedin?: string;
  /** @deprecated Unused — company mail sends strictly as the company, never a person. */
  senderName?: string;
  senderEmail: string;
  mailboxId: string;
  address: string;
  services: string[];
  industries: string[];
  tech: string[];
  teamSize: string;
  projects: CompanyProject[];
  targetCountries: string[];
}

export const EMPTY_COMPANY_CONFIG: CompanyConfig = {
  name: "",
  website: "",
  senderEmail: "",
  mailboxId: "",
  address: "",
  services: [],
  industries: [],
  tech: [],
  teamSize: "",
  projects: [],
  targetCountries: [],
};

export const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export class ProfileError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "ProfileError";
    this.status = status;
  }
}

export function isValidProfileId(id: string): boolean {
  return PROFILE_ID_RE.test(id);
}

export function assertValidProfileId(id: string): string {
  if (!isValidProfileId(id)) {
    throw new ProfileError(
      `Invalid profile id ${JSON.stringify(id)} — use 1-48 lowercase letters, digits, hyphens, or underscores starting with a letter or digit`,
      400,
    );
  }
  return id;
}

function toProfileRecord(row: Record<string, unknown>): ProfileRecord {
  return {
    id: row.id as string,
    type: row.type as ProfileType,
    name: row.name as string,
    createdAt: row.created_at as string,
  };
}

/** Validates format and confirms the profile exists in SQLite. */
export function assertProfileInDb(db: DatabaseSync, id: string): ProfileRecord {
  const valid = assertValidProfileId(id);
  const row = db
    .prepare("SELECT id, type, name, created_at FROM profiles WHERE id = ?")
    .get(valid);
  if (!row) {
    throw new ProfileError(`Unknown profile id "${valid}"`, 404);
  }
  return toProfileRecord(row);
}

export function assertProfileExists(id: string): ProfileRecord {
  return assertProfileInDb(database(), id);
}

/**
 * Resolves an optional `?profile=` query value.
 * Omitted or empty defaults to `"me"`; any supplied id is validated against the DB.
 */
export function resolveProfileId(raw: string | null | undefined): string {
  if (raw === undefined || raw === null || raw.trim() === "") {
    return DEFAULT_PROFILE_ID;
  }
  return assertProfileExists(raw.trim()).id;
}

export function listProfiles(ownerUserId?: string): ProfileRecord[] {
  if (ownerUserId !== undefined) {
    return database()
      .prepare(
        `SELECT id, type, name, created_at
         FROM profiles
         WHERE owner_user_id = ?
         ORDER BY created_at, id`,
      )
      .all(ownerUserId)
      .map(toProfileRecord);
  }
  return database()
    .prepare(
      `SELECT id, type, name, created_at
       FROM profiles
       ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, created_at, id`,
    )
    .all(DEFAULT_PROFILE_ID)
    .map(toProfileRecord);
}

export function getProfileOwner(id: string): string | null | undefined {
  if (!isValidProfileId(id)) return undefined;
  const row = database()
    .prepare("SELECT owner_user_id FROM profiles WHERE id = ?")
    .get(id);
  if (!row) return undefined;
  return (row.owner_user_id as string | null) ?? null;
}

export function firstProfileForOwner(ownerUserId: string): ProfileRecord | undefined {
  const row = database()
    .prepare(
      `SELECT id, type, name, created_at
       FROM profiles
       WHERE owner_user_id = ?
       ORDER BY CASE WHEN type = 'person' THEN 0 ELSE 1 END, created_at, id
       LIMIT 1`,
    )
    .get(ownerUserId);
  return row ? toProfileRecord(row) : undefined;
}

export function createPersonProfile(input: {
  id: string;
  name: string;
  ownerUserId?: string | null;
}): ProfileRecord {
  const name = cleanString(input.name, 160);
  if (!name) {
    throw new ProfileError("Profile name is required", 400);
  }
  const id = assertValidProfileId(input.id.trim());
  if (id === DEFAULT_PROFILE_ID) {
    throw new ProfileError(`Profile id "${DEFAULT_PROFILE_ID}" is reserved`, 400);
  }
  const db = database();
  if (db.prepare("SELECT 1 FROM profiles WHERE id = ?").get(id)) {
    throw new ProfileError(`Profile "${id}" already exists`, 409);
  }
  const createdAt = new Date().toISOString();
  const ownerUserId = input.ownerUserId ?? null;
  db.prepare(
    "INSERT INTO profiles (id, type, name, created_at, owner_user_id) VALUES (?, 'person', ?, ?, ?)",
  ).run(id, name, createdAt, ownerUserId);
  return { id, type: "person", name, createdAt };
}

export function renameProfile(id: string, name: string): ProfileRecord {
  const profile = assertProfileExists(id);
  const nextName = cleanString(name, 160);
  if (!nextName) {
    throw new ProfileError("Profile name cannot be empty", 400);
  }
  if (nextName !== profile.name) {
    database().prepare("UPDATE profiles SET name = ? WHERE id = ?").run(nextName, profile.id);
  }
  return assertProfileExists(profile.id);
}

export function deleteProfile(id: string): void {
  const profile = assertProfileExists(id);
  if (profile.id === DEFAULT_PROFILE_ID) {
    throw new ProfileError(`Profile "${DEFAULT_PROFILE_ID}" cannot be deleted`, 400);
  }
  const db = database();
  transaction(db, () => {
    db.prepare("DELETE FROM applications WHERE profile_id = ?").run(profile.id);
    db.prepare("DELETE FROM hidden_jobs WHERE profile_id = ?").run(profile.id);
    db.prepare("DELETE FROM removed_sources WHERE profile_id = ?").run(profile.id);
    db.prepare("DELETE FROM profiles WHERE id = ?").run(profile.id);
  });
}

export function getProfile(id: string): ProfileRecord | undefined {
  const valid = assertValidProfileId(id);
  const row = database()
    .prepare("SELECT id, type, name, created_at FROM profiles WHERE id = ?")
    .get(valid);
  return row ? toProfileRecord(row) : undefined;
}

export function isCompanyProfile(id: string): boolean {
  return assertProfileExists(id).type === "company";
}

/** Turns a display name into a safe profile id slug. */
export function slugifyProfileId(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
}

/**
 * Absolute directory `profile/companies/<id>` (local) or
 * `<dataDir()>/users/<ownerUserId>/<id>/profile/companies/<id>` (hosted)
 * after strict validation and containment check against path traversal.
 */
export function companyDir(id: string, ownerUserId?: string): string {
  const valid = assertValidProfileId(id);
  if (valid === DEFAULT_PROFILE_ID) {
    throw new ProfileError(`Profile "${DEFAULT_PROFILE_ID}" is a person profile, not a company`, 400);
  }
  const base = resolve(profileDirFor(valid, ownerUserId), "companies");
  const resolved = resolve(base, valid);
  if (!resolved.startsWith(base + sep)) {
    throw new ProfileError(`Invalid company profile path for "${valid}"`, 400);
  }
  return resolved;
}

function cleanString(value: unknown, max = 300): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function cleanStringList(value: unknown, maxItems = 100, maxItemLen = 120): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, maxItemLen);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

function cleanProjects(value: unknown): CompanyProject[] {
  if (!Array.isArray(value)) return [];
  const out: CompanyProject[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const obj = raw as Record<string, unknown>;
    const name = cleanString(obj.name, 160);
    const description = cleanString(obj.description, 1000);
    const tech = cleanString(obj.tech, 300);
    const url = cleanString(obj.url, 300);
    if (!name && !description) continue;
    const project: CompanyProject = { name, description };
    if (tech) project.tech = tech;
    if (url) project.url = url;
    out.push(project);
    if (out.length >= 50) break;
  }
  return out;
}

export function sanitizeCompanyConfig(
  base: CompanyConfig,
  patch: Partial<CompanyConfig> | Record<string, unknown>,
): CompanyConfig {
  const obj = patch as Record<string, unknown>;
  const linkedin = "linkedin" in obj ? cleanString(obj.linkedin, 300) : base.linkedin;
  const senderName = "senderName" in obj ? cleanString(obj.senderName, 160) : base.senderName;
  const out: CompanyConfig = {
    name: "name" in obj ? cleanString(obj.name, 160) : base.name,
    website: "website" in obj ? cleanString(obj.website, 300) : base.website,
    senderEmail: "senderEmail" in obj ? cleanString(obj.senderEmail, 200) : base.senderEmail,
    mailboxId: "mailboxId" in obj ? cleanString(obj.mailboxId, 88) : base.mailboxId,
    address: "address" in obj ? cleanString(obj.address, 400) : base.address,
    services: "services" in obj ? cleanStringList(obj.services) : base.services,
    industries: "industries" in obj ? cleanStringList(obj.industries) : base.industries,
    tech: "tech" in obj ? cleanStringList(obj.tech) : base.tech,
    teamSize: "teamSize" in obj ? cleanString(obj.teamSize, 80) : base.teamSize,
    projects: "projects" in obj ? cleanProjects(obj.projects) : base.projects,
    targetCountries: "targetCountries" in obj ? cleanStringList(obj.targetCountries) : base.targetCountries,
  };
  if (linkedin) out.linkedin = linkedin;
  if (senderName) out.senderName = senderName;
  return out;
}

async function readOptionalText(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

export interface CompanyData {
  company: CompanyConfig;
  facts: string;
}

export async function readCompanyData(id: string): Promise<CompanyData> {
  const profile = assertProfileExists(id);
  if (profile.type !== "company") {
    throw new ProfileError(`Profile "${profile.id}" is not a company profile`, 400);
  }
  const dir = companyDir(profile.id);
  const [companyRaw, facts] = await Promise.all([
    readOptionalText(join(dir, "company.json")),
    readOptionalText(join(dir, "facts.md")),
  ]);
  let company: CompanyConfig = { ...EMPTY_COMPANY_CONFIG, services: [], industries: [], tech: [], projects: [], targetCountries: [] };
  if (companyRaw.trim()) {
    const parsed = JSON.parse(companyRaw) as Record<string, unknown>;
    company = sanitizeCompanyConfig(company, parsed);
  }
  return { company, facts };
}

export async function writeCompanyData(
  id: string,
  input: { name?: string; company?: Record<string, unknown>; facts?: string },
): Promise<{ profile: ProfileRecord; company: CompanyConfig; facts: string }> {
  const profile = assertProfileExists(id);
  if (profile.type !== "company") {
    throw new ProfileError(`Profile "${profile.id}" is not a company profile`, 400);
  }
  const current = await readCompanyData(profile.id);
  const company = input.company ? sanitizeCompanyConfig(current.company, input.company) : current.company;
  const facts = typeof input.facts === "string" ? input.facts : current.facts;
  const nextName =
    (typeof input.name === "string" ? input.name.trim().slice(0, 160) : "") ||
    (input.company && "name" in input.company ? company.name : "") ||
    profile.name;
  if (!nextName) {
    throw new ProfileError("Company name cannot be empty", 400);
  }

  const dir = companyDir(profile.id);
  await Promise.all([
    writeJsonAtomic(join(dir, "company.json"), company),
    writeFileAtomic(join(dir, "facts.md"), facts),
  ]);

  if (nextName !== profile.name) {
    database().prepare("UPDATE profiles SET name = ? WHERE id = ?").run(nextName, profile.id);
  }
  return {
    profile: assertProfileExists(profile.id),
    company,
    facts,
  };
}

export async function createCompanyProfile(input: {
  id?: string;
  name: string;
  company?: Record<string, unknown>;
  facts?: string;
  ownerUserId?: string | null;
}): Promise<{ profile: ProfileRecord; company: CompanyConfig; facts: string }> {
  const name = cleanString(input.name, 160);
  if (!name) {
    throw new ProfileError("Company name is required", 400);
  }
  const rawId = typeof input.id === "string" && input.id.trim() ? input.id.trim() : slugifyProfileId(name);
  const id = assertValidProfileId(rawId);
  if (id === DEFAULT_PROFILE_ID) {
    throw new ProfileError(`Profile id "${DEFAULT_PROFILE_ID}" is reserved`, 400);
  }

  const db = database();
  if (db.prepare("SELECT 1 FROM profiles WHERE id = ?").get(id)) {
    throw new ProfileError(`Profile "${id}" already exists`, 409);
  }

  const company = sanitizeCompanyConfig(
    { ...EMPTY_COMPANY_CONFIG, name, services: [], industries: [], tech: [], projects: [], targetCountries: [] },
    input.company ?? {},
  );
  const facts = typeof input.facts === "string" ? input.facts : "";
  const createdAt = new Date().toISOString();
  const ownerUserId = input.ownerUserId ?? null;

  // Validate directory containment before inserting into DB.
  const dir = companyDir(id, ownerUserId ?? undefined);
  db.prepare(
    "INSERT INTO profiles (id, type, name, created_at, owner_user_id) VALUES (?, 'company', ?, ?, ?)",
  ).run(id, name, createdAt, ownerUserId);
  try {
    await Promise.all([
      writeJsonAtomic(join(dir, "company.json"), company),
      writeFileAtomic(join(dir, "facts.md"), facts),
    ]);
  } catch (error) {
    db.prepare("DELETE FROM profiles WHERE id = ?").run(id);
    throw error;
  }

  return {
    profile: { id, type: "company", name, createdAt },
    company,
    facts,
  };
}

/**
 * Returns a refusal message if `method path` is forbidden for a company profile,
 * or `undefined` if allowed.
 */
export function companyRouteRefusal(method: string, path: string): string | undefined {
  const cleanPath = path.replace(/\/+$/, "") || "/";

  // Outreach (including preview) and reply routes stay refused.
  // Follow-ups are allowed: the list, and a run that needs explicit confirmation.
  // `POST /api/send` is allowed for company profiles with explicit confirmation,
  // per-item previewHash verification, company mailbox 2-5, and shared checks.
  if (cleanPath === "/api/send" && method === "POST") {
    return undefined;
  }
  if (cleanPath === "/api/send" || cleanPath.startsWith("/api/send/")) {
    return "Sending is disabled for company profiles.";
  }
  if (cleanPath === "/api/outreach" || cleanPath.startsWith("/api/outreach/")) {
    return "Outreach sending and preview are disabled for company profiles.";
  }
  if (
    (cleanPath === "/api/followups" && method === "GET") ||
    (cleanPath === "/api/followups/send" && method === "POST")
  ) {
    return undefined;
  }
  if (cleanPath === "/api/followups" || cleanPath.startsWith("/api/followups/")) {
    return "Candidate follow-ups are not available for company profiles.";
  }
  if (cleanPath === "/api/reply" || cleanPath.startsWith("/api/reply/")) {
    return "Reply drafting and sending are disabled for company profiles.";
  }
  if (cleanPath === "/api/draft" && method === "POST") {
    return undefined;
  }
  if (cleanPath.startsWith("/api/batches/")) {
    const isReadOrStream =
      method === "GET" && /^\/api\/batches\/[^/]+(\/stream)?$/.test(cleanPath);
    const isCancel =
      method === "POST" && /^\/api\/batches\/[^/]+\/cancel$/.test(cleanPath);
    if (!isReadOrStream && !isCancel) {
      return "Only reading, streaming, and cancelling your own batches are allowed for company profiles.";
    }
  }

  // Per-job test-send, whatsapp, follow-up, cover, and candidate form answers stay refused.
  // Phase 4 allowed single-lead pitch drafting (`POST/PUT /api/jobs/:id/draft`).
  // Phase 5 allows single-lead, preview-first sending (`POST /api/jobs/:id/send`).
  const jobActionMatch = /^\/api\/jobs\/[^/]+\/([a-z-]+(?:\/[a-z-]+)?)$/.exec(cleanPath);
  if (jobActionMatch) {
    const action = jobActionMatch[1];
    if (
      action === "test-send" ||
      action === "whatsapp" ||
      action === "followup/send"
    ) {
      return "Sending is disabled for company profiles.";
    }
    if (action === "cover") {
      return "Candidate cover letters are not available for company profiles.";
    }
    if (action === "form-answers") {
      return "Candidate form answers are not available for company profiles.";
    }
  }

  // Schedulers stay personal-profile (`me`) only.
  // Company profiles may scan their own mailbox and read full messages strictly scoped to it.
  if (cleanPath === "/api/autopilot" || cleanPath.startsWith("/api/autopilot/")) {
    return "Autopilot only runs for the personal profile.";
  }
  if (cleanPath === "/api/autofetch" || cleanPath.startsWith("/api/autofetch/")) {
    return "Auto-fetch only runs for the personal profile.";
  }
  if (
    (cleanPath === "/api/inbox" || cleanPath.startsWith("/api/inbox/")) &&
    !(cleanPath === "/api/inbox/scan" && method === "POST") &&
    !(cleanPath === "/api/inbox/message" && method === "POST") &&
    !(cleanPath === "/api/inbox/thread" && method === "POST") &&
    !(cleanPath === "/api/inbox/draft" && method === "POST")
  ) {
    return "Only company mailbox scanning and reading matched messages are available for company profiles.";
  }

  // Candidate-only profile and LinkedIn screens.
  if (cleanPath === "/api/linkedin" || cleanPath.startsWith("/api/linkedin/")) {
    return "LinkedIn is only available for the personal profile.";
  }
  if (
    cleanPath === "/api/cv" ||
    cleanPath === "/api/resumes" ||
    cleanPath.startsWith("/api/resumes/") ||
    cleanPath === "/api/sender" ||
    cleanPath === "/api/answers" ||
    cleanPath === "/api/preferences" ||
    cleanPath === "/api/templates" ||
    cleanPath.startsWith("/api/templates/")
  ) {
    return "CV, sender, answers, preferences, and templates are only available for the personal profile.";
  }
  if (cleanPath === "/api/sources/alerts" || cleanPath === "/api/sources/import") {
    return "This source is only available for the personal profile.";
  }

  return undefined;
}
