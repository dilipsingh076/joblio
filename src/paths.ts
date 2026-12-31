import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// __dirname does not exist in ES modules — derive it from import.meta.url.
const here = dirname(fileURLToPath(import.meta.url));

/**
 * solo's own directory — everything it is, and everything it holds.
 *
 * Nothing above this line is reached for. That is the point: this directory can be moved into its own
 * repository and still run, because `src/`, `shared/`, `templates/` and your own files under `data/`,
 * `profile/` and `out/` are all inside it.
 *
 * Keeping the private directories here rather than beside a web root is also what stops them being
 * served. Measured, back when they sat at a repo root next to a dev server: a plain GET returned
 * `data/jobs.json` in full — 166 kB, every opening and every recruiter's address.
 */
export const ROOT = resolve(here, "..");

/**
 * Kept as a name because plenty of code says `REPO_ROOT`, and it is now the same place as `ROOT`.
 *
 * It used to point one level up, when `.env` and `templates/` were shared with a web app in the same
 * repository. They are not shared any more: a standalone program cannot read a file outside itself,
 * and pretending otherwise is how it breaks the first time somebody copies the directory.
 */
export const REPO_ROOT = ROOT;

/**
 * Where the job list and the ledger live — overridable, and read at call time.
 *
 * `SOLO_DATA_DIR` exists so a test can point the ledger somewhere disposable. That was supposed to be
 * possible already: the ledger gate creates a scratch directory and restores `DATA_DIR` afterwards, and
 * says "so the real ledger is never touched". It never set it, and even if it had, this was a `const`
 * fixed at import time — so the isolation could not have worked either way.
 *
 * The cost of that was measurable: the live ledger held **one** entry, a test probe written 133 times,
 * while four real applications were absent from it. The junk row was harmless; what it hid was not.
 *
 * A function rather than a constant, because a constant is read when the module loads and the override
 * is set later — and which happens first depends on import order, which is not a thing to rely on.
 */
export function dataDir(): string {
  return process.env.SOLO_DATA_DIR?.trim() || join(ROOT, "data");
}

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const OWNER_USER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export type ProfileOwnerLookup = (profileId: string) => string | null | undefined;

let ownerLookup: ProfileOwnerLookup | undefined;

/**
 * Registers the SQLite `profiles.owner_user_id` lookup without introducing a
 * module-load cycle between `paths.ts` and `db.ts`.
 */
export function registerProfileOwnerLookup(fn: ProfileOwnerLookup): void {
  ownerLookup = fn;
}

function hostedMode(): boolean {
  return process.env.HOSTED === "1";
}

function assertSafeProfileId(profileId: string): string {
  if (!profileId || !PROFILE_ID_RE.test(profileId)) {
    throw new Error(`Invalid profile id: ${JSON.stringify(profileId)}`);
  }
  return profileId;
}

function assertSafeOwnerUserId(ownerUserId: string): string {
  if (!ownerUserId || !OWNER_USER_ID_RE.test(ownerUserId)) {
    throw new Error(`Invalid owner user id: ${JSON.stringify(ownerUserId)}`);
  }
  return ownerUserId;
}

export interface UserScope {
  ownerUserId: string;
  profileId: string;
  base: string;
  profileDir: string;
  dataDir: string;
  outDir: string;
}

/**
 * Resolves the isolated directory subtree for a profile in hosted mode:
 * `<dataDir()>/users/<ownerUserId>/<profileId>/{profile,data,out}`.
 *
 * Keying on both `ownerUserId` and `profileId` guarantees two users can even
 * hold identically named profiles (e.g. `"me"`) without ever colliding.
 * Throws if either id is invalid or escapes `<dataDir()>/users/`, or if
 * `ownerUserId` cannot be resolved in hosted mode.
 */
export function userScope(profileId = "me", ownerUserId?: string): UserScope {
  const validProfile = assertSafeProfileId(profileId);
  const resolvedOwner =
    ownerUserId !== undefined ? ownerUserId : ownerLookup?.(validProfile);
  if (typeof resolvedOwner !== "string" || !resolvedOwner.trim()) {
    throw new Error(`Cannot resolve owner for profile id: ${JSON.stringify(validProfile)}`);
  }
  const validOwner = assertSafeOwnerUserId(resolvedOwner.trim());
  const usersRoot = resolve(dataDir(), "users");
  const ownerRoot = resolve(usersRoot, validOwner);
  if (!ownerRoot.startsWith(usersRoot + sep)) {
    throw new Error(`Invalid owner user id path: ${JSON.stringify(validOwner)}`);
  }
  const base = resolve(ownerRoot, validProfile);
  if (!base.startsWith(ownerRoot + sep)) {
    throw new Error(`Invalid profile id path: ${JSON.stringify(validProfile)}`);
  }
  return {
    ownerUserId: validOwner,
    profileId: validProfile,
    base,
    profileDir: join(base, "profile"),
    dataDir: join(base, "data"),
    outDir: join(base, "out"),
  };
}

/** Overridable profile directory, read at call time so tests never touch the real profile/. */
export function profileDir(): string {
  return process.env.SOLO_PROFILE_DIR?.trim() || join(ROOT, "profile");
}

/** Overridable drafts directory, read at call time so tests never touch the real out/. */
export function outDir(): string {
  return process.env.SOLO_OUT_DIR?.trim() || join(ROOT, "out");
}

/**
 * Per-profile `profile/` directory.
 * - Local mode (`HOSTED` unset): returns `profileDir()` (unchanged, honours `SOLO_PROFILE_DIR`).
 * - Hosted mode (`HOSTED=1`): `<dataDir()>/users/<ownerUserId>/<profileId>/profile`.
 */
export function profileDirFor(profileId = "me", ownerUserId?: string): string {
  if (!hostedMode()) return profileDir();
  return userScope(profileId, ownerUserId).profileDir;
}

/**
 * Per-profile `data/` directory for per-person JSON files.
 * - Local mode (`HOSTED` unset): returns `dataDir()` (unchanged, honours `SOLO_DATA_DIR`).
 * - Hosted mode (`HOSTED=1`): `<dataDir()>/users/<ownerUserId>/<profileId>/data`.
 */
export function dataDirFor(profileId = "me", ownerUserId?: string): string {
  if (!hostedMode()) return dataDir();
  return userScope(profileId, ownerUserId).dataDir;
}

/**
 * Per-profile `out/` directory for generated drafts.
 * - Local mode (`HOSTED` unset): `outDir()` for `"me"`, `<outDir()>/<profileId>` otherwise.
 * - Hosted mode (`HOSTED=1`): `<dataDir()>/users/<ownerUserId>/<profileId>/out`.
 */
export function outDirFor(profileId = "me", ownerUserId?: string): string {
  const validProfile = profileId === "me" ? "me" : assertSafeProfileId(profileId);
  if (!hostedMode()) {
    return validProfile === "me" ? outDir() : join(outDir(), validProfile);
  }
  return userScope(validProfile, ownerUserId).outDir;
}

/** The default location. Anything that must honour the override calls `dataDir()` instead. */
export const DATA_DIR = join(ROOT, "data");
export const JOBS_FILE = join(DATA_DIR, "jobs.json");
export const PROFILE_DIR = join(ROOT, "profile");
export const OUT_DIR = join(ROOT, "out");
export const UI_DIR = join(ROOT, "ui");

export const TEMPLATES_DIR = join(ROOT, "templates");
/** `SOLO_ENV_FILE` lets the tests run without ever loading your real settings. */
export const ENV_FILE = process.env.SOLO_ENV_FILE?.trim() || join(ROOT, ".env");

export function jobOutDir(id: string, profileId = "me", ownerUserId?: string): string {
  if (!id || id.includes("/") || id.includes("\\") || id.includes("\0") || id === "." || id === "..") {
    throw new Error(`Invalid job id: ${JSON.stringify(id)}`);
  }
  const base = resolve(outDirFor(profileId, ownerUserId));
  const resolved = resolve(base, id);
  if (!resolved.startsWith(base + sep)) {
    throw new Error(`Invalid job id path: ${JSON.stringify(id)}`);
  }
  return resolved;
}
