import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { withFileLock, writeJsonAtomic } from "./atomic.js";
import { DATA_DIR } from "./paths.js";
import type { ResumeFacts } from "./resume.js";

/**
 * Who someone is, without asking them to become an account.
 *
 * A dashboard has to persist, and the usual way to make that true — email and password —
 * means password hashing, reset flows, verification mail, and a table of credentials
 * worth stealing, all to deliver a list of jobs. None of that makes the product better.
 *
 * So: the browser holds a random token, and the server stores the profile under a hash of
 * it. The token is the only key; losing it costs one minute of re-uploading a resume. What
 * sits on disk is a hash and whatever the user chose to upload — no password to leak, no
 * email address required, nothing worth breaking in for.
 *
 * The token is hashed rather than stored, for the same reason a password would be: an
 * attacker who reads the data directory should not come away able to act as anybody.
 */

const USERS_DIR = join(DATA_DIR, "users");

/** A profile untouched for this long is deleted. Nobody's resume needs keeping forever. */
export const RETAIN_DAYS = 90;

export interface UserAnswers {
  notice: string;
  visa: string;
  relocate: string;
  salary: string;
}

/**
 * A user's own outgoing mail, so applications leave from their address.
 *
 * The password is never held here in the clear and never leaves the server: `sealedPass`
 * is what secrets.ts produced, and no route returns it. `verifiedAt` records that these
 * details actually authenticated — saving unverified credentials would mean a user
 * discovering the mistake only when an application silently failed.
 */
export interface UserSmtp {
  host: string;
  port: number;
  /** Usually the same as their email address. */
  user: string;
  /** Encrypted. Absent when they have not set one. */
  sealedPass?: string;
  /** When these details last authenticated against the server. */
  verifiedAt?: string;
  /** How many applications they have sent from here, and when the count began. */
  sentToday: number;
  countingSince: string;
}

export interface UserPrefs {
  /** Free text: "Dubai", "Remote", "Bengaluru". Matched against a listing's location. */
  location: string;
  remoteOnly: boolean;
  /** What they want to be called at work — seeds the ranking. */
  titles: string[];
}

/**
 * The structured parts of a resume, as the parser read them and the user corrected them.
 *
 * Kept as their own types rather than folded into free text because the profile screen has
 * to show them as a person thinks of them — one job, one degree, one project — and because
 * a letter that can name where someone worked reads differently from one that cannot.
 */
export interface UserExperience {
  role: string;
  company: string;
  start: string;
  end: string;
  current: boolean;
  bullets: string[];
}

export interface UserEducation {
  qualification: string;
  institution: string;
  start: string;
  end: string;
}

export interface UserProject {
  name: string;
  description: string;
}

export interface UserProfile {
  /** Their own words, as extracted then corrected. Letters quote this. */
  cvText: string;
  name: string;
  headline: string;
  email: string;
  phone: string;
  location: string;
  years: string;
  summary: string;
  links: Array<{ label: string; value: string }>;
  skills: string[];
  experience: UserExperience[];
  education: UserEducation[];
  projects: UserProject[];
  answers: UserAnswers;
  prefs: UserPrefs;
  /** Absent until they choose to set up sending. Applying by link never needs it. */
  smtp?: UserSmtp;
  /** Which onboarding step to resume on. */
  step: "resume" | "confirm" | "answers" | "prefs" | "done";
  createdAt: string;
  updatedAt: string;
}

export interface Application {
  jobId: string;
  company: string;
  role: string;
  /** "mail" when they opened their mail app, "link" when they used the employer's form. */
  how: "mail" | "link";
  appliedAt: string;
  /** Set by the user, since the portal cannot read their mailbox. */
  outcome?: "waiting" | "replied" | "rejected" | "offer";
}

export class UserError extends Error {}

/**
 * A new token and its storage key.
 *
 * 32 bytes: far past guessing, and the only secret in the system.
 */
export function newToken(): { token: string; key: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, key: keyFor(token) };
}

export function keyFor(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Whether a token is well formed, checked before it touches the filesystem.
 *
 * A token becomes a directory name via its hash, so a malformed one can never traverse
 * — but rejecting nonsense early keeps the error honest and the disk untouched.
 */
export function looksLikeToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{40,64}$/.test(value);
}

/** Constant-time compare, for the rare paths that match two tokens directly. */
export function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function dirFor(key: string): string {
  // The key is a hex digest, so this cannot contain a path separator.
  if (!/^[a-f0-9]{64}$/.test(key)) throw new UserError("bad user key");
  return join(USERS_DIR, key);
}

export function emptyProfile(): UserProfile {
  const now = new Date().toISOString();
  return {
    cvText: "",
    name: "",
    headline: "",
    email: "",
    phone: "",
    location: "",
    years: "",
    summary: "",
    links: [],
    skills: [],
    experience: [],
    education: [],
    projects: [],
    answers: { notice: "", visa: "", relocate: "", salary: "" },
    prefs: { location: "", remoteOnly: false, titles: [] },
    step: "resume",
    createdAt: now,
    updatedAt: now,
  };
}

export async function readProfile(key: string): Promise<UserProfile | undefined> {
  try {
    const raw = await readFile(join(dirFor(key), "profile.json"), "utf8");
    const parsed = JSON.parse(raw) as UserProfile;
    // Merge over a fresh profile so a file written by an older version stays usable.
    return { ...emptyProfile(), ...parsed };
  } catch {
    return undefined;
  }
}

/** Caps on what one user may store, so a hostile client cannot fill the disk. */
const LIMITS = { cvText: 60_000, field: 300, skills: 80, titles: 12 } as const;

// `max: number`, not inferred: LIMITS is `as const`, so leaving it inferred narrows the
// parameter to the literal 300 and every other call becomes a type error.
const oneLine = (value: unknown, max: number = LIMITS.field): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";

/**
 * Bounds on the structured sections.
 *
 * Every one of these arrives from a client, so each is capped in both length and count —
 * a profile is somebody's career, not an unbounded write to this machine's disk.
 */
const SECTION_CAPS = { experience: 15, education: 10, projects: 12, links: 8, bullets: 15 } as const;

function cleanLinks(value: unknown): Array<{ label: string; value: string }> {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null)
    .map((v) => ({ label: oneLine(v.label, 40), value: oneLine(v.value, 300) }))
    .filter((v) => v.value)
    .slice(0, SECTION_CAPS.links);
}

function cleanExperience(value: unknown): UserExperience[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null)
    .map((v) => ({
      role: oneLine(v.role, 160),
      company: oneLine(v.company, 160),
      start: oneLine(v.start, 40),
      end: oneLine(v.end, 40),
      current: Boolean(v.current),
      bullets: (Array.isArray(v.bullets) ? v.bullets : [])
        .filter((b): b is string => typeof b === "string")
        .map((b) => b.trim().slice(0, 600))
        .filter(Boolean)
        .slice(0, SECTION_CAPS.bullets),
    }))
    .filter((v) => v.role || v.company)
    .slice(0, SECTION_CAPS.experience);
}

function cleanEducation(value: unknown): UserEducation[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null)
    .map((v) => ({
      qualification: oneLine(v.qualification, 160),
      institution: oneLine(v.institution, 160),
      start: oneLine(v.start, 40),
      end: oneLine(v.end, 40),
    }))
    .filter((v) => v.qualification || v.institution)
    .slice(0, SECTION_CAPS.education);
}

function cleanProjects(value: unknown): UserProject[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null)
    .map((v) => ({
      name: oneLine(v.name, 140),
      description: typeof v.description === "string" ? v.description.trim().slice(0, 1200) : "",
    }))
    .filter((v) => v.name)
    .slice(0, SECTION_CAPS.projects);
}

/** Applies a partial update, keeping everything the caller did not send. */
export async function saveProfile(
  key: string,
  patch: Partial<UserProfile>,
): Promise<UserProfile> {
  const dir = dirFor(key);
  return withFileLock(dir, async () => {
    await mkdir(dir, { recursive: true });
    const current = (await readProfile(key)) ?? emptyProfile();

    const next: UserProfile = {
      ...current,
      // Their own resume text, kept whole but bounded.
      cvText: patch.cvText === undefined ? current.cvText : String(patch.cvText).slice(0, LIMITS.cvText),
      name: patch.name === undefined ? current.name : oneLine(patch.name, 120),
      headline: patch.headline === undefined ? current.headline : oneLine(patch.headline, 140),
      email: patch.email === undefined ? current.email : oneLine(patch.email, 200),
      phone: patch.phone === undefined ? current.phone : oneLine(patch.phone, 60),
      location: patch.location === undefined ? current.location : oneLine(patch.location, 90),
      years: patch.years === undefined ? current.years : oneLine(patch.years, 40),
      // Kept whole: it is prose the letters may quote, not a field.
      summary: patch.summary === undefined ? current.summary : String(patch.summary).trim().slice(0, 2000),
      links: patch.links === undefined ? current.links : cleanLinks(patch.links),
      experience: patch.experience === undefined ? current.experience : cleanExperience(patch.experience),
      education: patch.education === undefined ? current.education : cleanEducation(patch.education),
      projects: patch.projects === undefined ? current.projects : cleanProjects(patch.projects),
      skills:
        patch.skills === undefined
          ? current.skills
          : (Array.isArray(patch.skills) ? patch.skills : [])
              .filter((s): s is string => typeof s === "string")
              .map((s) => oneLine(s, 40))
              .filter(Boolean)
              .slice(0, LIMITS.skills),
      answers: {
        notice: oneLine(patch.answers?.notice ?? current.answers.notice),
        visa: oneLine(patch.answers?.visa ?? current.answers.visa),
        relocate: oneLine(patch.answers?.relocate ?? current.answers.relocate),
        salary: oneLine(patch.answers?.salary ?? current.answers.salary),
      },
      prefs: {
        location: oneLine(patch.prefs?.location ?? current.prefs.location, 80),
        remoteOnly: Boolean(patch.prefs?.remoteOnly ?? current.prefs.remoteOnly),
        titles: (patch.prefs?.titles ?? current.prefs.titles)
          .filter((t): t is string => typeof t === "string")
          .map((t) => oneLine(t, 60))
          .filter(Boolean)
          .slice(0, LIMITS.titles),
      },
      step: patch.step ?? current.step,
      // Mail settings are written only by saveSmtp/clearSmtp below, so a general profile
      // update can never blank them by omission or set them without verification.
      smtp: current.smtp,
      createdAt: current.createdAt,
      updatedAt: new Date().toISOString(),
    };

    await writeJsonAtomic(join(dir, "profile.json"), next);
    return next;
  });
}

/** The four standing answers, in the shape claims.ts already understands. */
export function answersMarkdown(answers: UserAnswers): string {
  const lines: Array<[string, string]> = [
    ["Notice period", answers.notice],
    ["Visa status", answers.visa],
    ["Willing to relocate", answers.relocate],
    ["Salary expectation", answers.salary],
  ];
  // Only answered lines. An empty value must not appear at all, or the letter writer
  // treats the topic as licensed and may then state it incompletely.
  return lines
    .filter(([, value]) => value.trim())
    .map(([label, value]) => `- ${label}: ${value.trim()}`)
    .join("\n");
}

/* ────────────────────────────────────────────── what they applied to */

export async function readApplications(key: string): Promise<Application[]> {
  try {
    const raw = await readFile(join(dirFor(key), "applications.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Application[]) : [];
  } catch {
    return [];
  }
}

export async function recordApplication(
  key: string,
  entry: Omit<Application, "appliedAt"> & { appliedAt?: string },
): Promise<Application[]> {
  const dir = dirFor(key);
  return withFileLock(join(dir, "applications.json"), async () => {
    await mkdir(dir, { recursive: true });
    const all = await readApplications(key);
    const existing = all.find((a) => a.jobId === entry.jobId);
    if (existing) {
      existing.how = entry.how;
      if (entry.outcome) existing.outcome = entry.outcome;
    } else {
      all.push({
        jobId: entry.jobId,
        company: oneLine(entry.company, 120),
        role: oneLine(entry.role, 200),
        how: entry.how,
        outcome: entry.outcome ?? "waiting",
        appliedAt: entry.appliedAt ?? new Date().toISOString(),
      });
    }
    await writeJsonAtomic(join(dir, "applications.json"), all);
    return all;
  });
}

export async function forget(key: string): Promise<boolean> {
  try {
    await rm(dirFor(key), { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Deletes profiles nobody has come back to.
 *
 * Storing someone's resume indefinitely because they tried the site once is not a
 * defensible default, and on a small VM it is also unbounded growth. Called on a timer by
 * the portal rather than on a request, so no visitor waits for it.
 */
export async function pruneStale(now = Date.now()): Promise<number> {
  let removed = 0;
  let keys: string[];
  try {
    keys = await readdir(USERS_DIR);
  } catch {
    return 0;
  }
  for (const key of keys) {
    if (!/^[a-f0-9]{64}$/.test(key)) continue;
    try {
      const info = await stat(join(USERS_DIR, key, "profile.json"));
      const age = (now - info.mtimeMs) / 86_400_000;
      if (age > RETAIN_DAYS) {
        await rm(join(USERS_DIR, key), { recursive: true, force: true });
        removed++;
      }
    } catch {
      // A directory with no profile is half-written; leave it for the next pass.
    }
  }
  return removed;
}

export async function userCount(): Promise<number> {
  try {
    return (await readdir(USERS_DIR)).filter((k) => /^[a-f0-9]{64}$/.test(k)).length;
  } catch {
    return 0;
  }
}

/* ────────────────────────────────────────────── outgoing mail */

/** A day, for the send cap. Kept as a date string so it needs no timer to roll over. */
function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Saves verified mail settings.
 *
 * Takes the sealed password rather than the plaintext: sealing happens at the boundary
 * that knows about encryption, and this module never sees a password in the clear.
 */
export async function saveSmtp(
  key: string,
  smtp: { host: string; port: number; user: string; sealedPass: string },
): Promise<UserProfile> {
  const dir = dirFor(key);
  return withFileLock(dir, async () => {
    await mkdir(dir, { recursive: true });
    const current = (await readProfile(key)) ?? emptyProfile();
    const next: UserProfile = {
      ...current,
      smtp: {
        host: oneLine(smtp.host, 200),
        port: Number.isInteger(smtp.port) && smtp.port > 0 && smtp.port < 65536 ? smtp.port : 465,
        user: oneLine(smtp.user, 200),
        sealedPass: smtp.sealedPass,
        verifiedAt: new Date().toISOString(),
        // A fresh setup starts the daily count over.
        sentToday: current.smtp?.countingSince === today() ? current.smtp.sentToday : 0,
        countingSince: today(),
      },
      updatedAt: new Date().toISOString(),
    };
    await writeJsonAtomic(join(dir, "profile.json"), next);
    return next;
  });
}

export async function clearSmtp(key: string): Promise<UserProfile> {
  const dir = dirFor(key);
  return withFileLock(dir, async () => {
    const current = (await readProfile(key)) ?? emptyProfile();
    const next: UserProfile = { ...current, smtp: undefined, updatedAt: new Date().toISOString() };
    await writeJsonAtomic(join(dir, "profile.json"), next);
    return next;
  });
}

/** How many more they may send today. */
export const DAILY_SEND_CAP = 30;

export async function sendsLeftToday(key: string): Promise<number> {
  const profile = await readProfile(key);
  if (!profile?.smtp) return 0;
  // A count from a previous day does not carry over.
  if (profile.smtp.countingSince !== today()) return DAILY_SEND_CAP;
  return Math.max(0, DAILY_SEND_CAP - profile.smtp.sentToday);
}

/**
 * Records a send against the daily cap.
 *
 * Under the lock and after the message is accepted. A cap that can be raced is not a cap:
 * two concurrent requests reading the same count would both think they were under it.
 */
export async function countSend(key: string): Promise<number> {
  const dir = dirFor(key);
  return withFileLock(dir, async () => {
    const current = await readProfile(key);
    if (!current?.smtp) return 0;
    const rolled = current.smtp.countingSince !== today();
    const next: UserProfile = {
      ...current,
      smtp: {
        ...current.smtp,
        sentToday: (rolled ? 0 : current.smtp.sentToday) + 1,
        countingSince: today(),
      },
      updatedAt: new Date().toISOString(),
    };
    await writeJsonAtomic(join(dir, "profile.json"), next);
    return next.smtp!.sentToday;
  });
}

/**
 * What may safely be shown about someone's mail setup.
 *
 * The password is not in here, and neither is the sealed form — a client has no use for
 * either, and the surest way never to leak a secret is for the route that could to have no
 * access to it.
 */
export function smtpStatus(profile: UserProfile | undefined): {
  configured: boolean;
  host?: string;
  port?: number;
  user?: string;
  verifiedAt?: string;
  sentToday: number;
  dailyCap: number;
} {
  const smtp = profile?.smtp;
  if (!smtp) return { configured: false, sentToday: 0, dailyCap: DAILY_SEND_CAP };
  return {
    configured: Boolean(smtp.sealedPass),
    host: smtp.host,
    port: smtp.port,
    user: smtp.user,
    verifiedAt: smtp.verifiedAt,
    sentToday: smtp.countingSince === today() ? smtp.sentToday : 0,
    dailyCap: DAILY_SEND_CAP,
  };
}
