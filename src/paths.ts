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

/** Overridable profile directory, read at call time so tests never touch the real profile/. */
export function profileDir(): string {
  return process.env.SOLO_PROFILE_DIR?.trim() || join(ROOT, "profile");
}

/** Overridable drafts directory, read at call time so tests never touch the real out/. */
export function outDir(): string {
  return process.env.SOLO_OUT_DIR?.trim() || join(ROOT, "out");
}

/** The default location. Anything that must honour the override calls `dataDir()` instead. */
export const DATA_DIR = join(ROOT, "data");
export const JOBS_FILE = join(DATA_DIR, "jobs.json");
export const PROFILE_DIR = join(ROOT, "profile");
export const OUT_DIR = join(ROOT, "out");
export const UI_DIR = join(ROOT, "ui");

export const TEMPLATES_DIR = join(ROOT, "templates");
export const ENV_FILE = join(ROOT, ".env");

export function jobOutDir(id: string, profileId = "me"): string {
  if (!id || id.includes("/") || id.includes("\\") || id.includes("\0") || id === "." || id === "..") {
    throw new Error(`Invalid job id: ${JSON.stringify(id)}`);
  }
  if (profileId !== "me" && !PROFILE_ID_RE.test(profileId)) {
    throw new Error(`Invalid profile id: ${JSON.stringify(profileId)}`);
  }
  const base = resolve(profileId === "me" ? outDir() : join(outDir(), profileId));
  const resolved = resolve(base, id);
  if (!resolved.startsWith(base + sep)) {
    throw new Error(`Invalid job id path: ${JSON.stringify(id)}`);
  }
  return resolved;
}
