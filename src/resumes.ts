import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { withFileLock, writeFileAtomic, writeJsonAtomic } from "./atomic.js";
import { DEFAULT_PROFILE_ID, database } from "./db.js";
import { profileDirFor } from "./paths.js";
import { CvError, parseResume, type ParsedResume } from "./cvfile.js";

/**
 * Several resumes, one of them active.
 *
 * ── Why more than one ─────────────────────────────────────────────────────────
 *
 * A person applying to both frontend and platform roles does not have one CV, they have two,
 * and the whole value of this app is that a letter quotes the CV verbatim. With a single
 * `profile/cv.md` the choice was to keep overwriting it — which silently rewrote the source
 * every letter had been grounded in, and left no way to tell which document a sent
 * application had actually been built from.
 *
 * ── The shape ─────────────────────────────────────────────────────────────────
 *
 *   profile/resumes.json        the index: which exist, and which is active
 *   profile/resumes/<id>/cv.md  the text letters quote
 *   profile/resumes/<id>/<file> the document actually attached to the mail
 *
 * Each resume owns its directory, so removing one is a directory delete and can never strand
 * a `cv.pdf` that some later attachment lookup would find and send.
 */

const indexFile = (profileId = DEFAULT_PROFILE_ID) => join(profileDirFor(profileId), "resumes.json");
const resumesDir = (profileId = DEFAULT_PROFILE_ID) => join(profileDirFor(profileId), "resumes");

function resumeDirFor(id: string, profileId = DEFAULT_PROFILE_ID): string {
  if (!id || id.includes("/") || id.includes("\\") || id.includes("\0") || id === "." || id === "..") {
    throw new CvError(`invalid resume id "${id}"`);
  }
  const base = resolve(resumesDir(profileId));
  const resolved = resolve(base, id);
  if (!resolved.startsWith(base + sep)) {
    throw new CvError(`invalid resume id "${id}"`);
  }
  return resolved;
}

export interface ResumeEntry {
  id: string;
  /** What the user calls it. Defaults to the filename, because that is what they recognise. */
  label: string;
  /** The attachment's filename on disk, inside the resume's own directory. */
  filename: string;
  addedAt: string;
  /** Characters of extracted markdown — the substance a letter can draw on. */
  chars: number;
  /** What the parser recognised, kept so the UI can show it without re-reading the file. */
  sections: string[];
  notes: string[];
}

export interface ResumeLibrary {
  /** The id every draft and attachment uses. Null only when there are none. */
  active: string | null;
  resumes: ResumeEntry[];
}

const EMPTY: ResumeLibrary = { active: null, resumes: [] };

/** Filesystem-safe, readable, and unique enough for one person's library. */
function idFor(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${slug || "resume"}-${Date.now().toString(36)}`;
}

async function readIndex(profileId = DEFAULT_PROFILE_ID): Promise<ResumeLibrary> {
  try {
    const parsed = JSON.parse(await readFile(indexFile(profileId), "utf8")) as Partial<ResumeLibrary>;
    const resumes = Array.isArray(parsed.resumes) ? parsed.resumes : [];
    const active =
      typeof parsed.active === "string" && resumes.some((r) => r.id === parsed.active)
        ? parsed.active
        : (resumes[0]?.id ?? null);
    return { active, resumes };
  } catch {
    return { ...EMPTY };
  }
}

/**
 * The library, migrating a pre-library `profile/cv.md` on the way if there is one.
 *
 * Done here rather than at startup so it is self-healing from every entry point — the CLI, the
 * server and a cold `GET /api/resumes` all go through this. `adoptLegacyCv` returns immediately
 * once anything is in the library, so the cost after the first call is one `readIndex`.
 */
export async function listResumes(profileId = DEFAULT_PROFILE_ID): Promise<ResumeLibrary> {
  return adoptLegacyCv(profileId);
}

/** The one every letter is written from, with its text and the file to attach. */
export async function activeResume(profileId = DEFAULT_PROFILE_ID): Promise<
  (ResumeEntry & { cv: string; attachmentPath: string }) | undefined
> {
  const { active, resumes } = await readIndex(profileId);
  const entry = resumes.find((r) => r.id === active);
  if (!entry) return undefined;
  let cv = "";
  let directory: string;
  try {
    directory = resumeDirFor(entry.id, profileId);
    cv = await readFile(join(directory, "cv.md"), "utf8");
  } catch {
    // The index knows about a resume whose text is gone. Treat it as empty rather than
    // throwing: the caller's own "no CV on file" gate is the right place to stop.
    return undefined;
  }
  return { ...entry, cv: cv.trim(), attachmentPath: join(directory, entry.filename) };
}

/**
 * One resume's extracted text, whichever it is.
 *
 * The Setup screen offers "Read" on every card, and serving only the active resume's markdown meant
 * the other cards had nothing to show — so two resumes could not be compared before choosing between
 * them, which is the main thing a library is for.
 */
export async function resumeText(
  id: string,
  profileId = DEFAULT_PROFILE_ID,
): Promise<{ entry: ResumeEntry; text: string }> {
  const { resumes } = await readIndex(profileId);
  const entry = resumes.find((r) => r.id === id);
  if (!entry) throw new CvError(`no resume with id "${id}"`);
  let text = "";
  try {
    text = await readFile(join(resumeDirFor(id, profileId), "cv.md"), "utf8");
  } catch {
    // The index knows about a resume whose text is gone; an empty body says so plainly.
  }
  return { entry, text };
}

export async function addResume(
  filename: string,
  bytes: Buffer,
  label?: string,
  profileId = DEFAULT_PROFILE_ID,
): Promise<{ entry: ResumeEntry; parsed: ParsedResume; library: ResumeLibrary }> {
  // Parsed before the lock: it reads a PDF, which is slow, and a failure here should not
  // have touched the library at all.
  const parsed = await parseResume(filename, bytes);
  const file = indexFile(profileId);

  return withFileLock(file, async () => {
    const library = await readIndex(profileId);
    /**
     * Named after what the document says it is, not after the file it arrived in.
     *
     * Everyone's resume is called cv.pdf, so a filename makes every card in the library identical —
     * the one thing a library must not be. The headline under the name is what actually distinguishes
     * a frontend CV from a platform one, and it is already parsed. The filename stays as the last
     * resort for a document with no headline and no name.
     */
    const clean =
      (label ?? parsed.headline ?? "").trim().slice(0, 80) ||
      parsed.contact.name.trim().slice(0, 80) ||
      filename;
    const id = idFor(clean);
    const directory = resumeDirFor(id, profileId);
    await mkdir(directory, { recursive: true });

    // The attachment keeps an extension matching its real format, or mail clients mislabel it.
    const attachment = `cv.${parsed.extension}`;
    await writeFileAtomic(join(directory, "cv.md"), `${parsed.markdown}\n`);
    await writeFile(join(directory, attachment), bytes);

    const entry: ResumeEntry = {
      id,
      label: clean,
      filename: attachment,
      addedAt: new Date().toISOString(),
      chars: parsed.markdown.length,
      sections: parsed.sections,
      notes: parsed.notes,
    };

    // The first upload becomes active on its own. Any later one does not: switching the
    // document every letter quotes is a decision, not a side effect of adding to a library.
    const next: ResumeLibrary = {
      active: library.active ?? entry.id,
      resumes: [...library.resumes, entry],
    };
    await writeJsonAtomic(file, next);
    return { entry, parsed, library: next };
  });
}

export async function setActive(id: string, profileId = DEFAULT_PROFILE_ID): Promise<ResumeLibrary> {
  const file = indexFile(profileId);
  return withFileLock(file, async () => {
    const library = await readIndex(profileId);
    if (!library.resumes.some((r) => r.id === id)) {
      throw new CvError(`no resume with id "${id}"`);
    }
    const next = { ...library, active: id };
    await writeJsonAtomic(file, next);
    return next;
  });
}

export async function renameResume(
  id: string,
  label: string,
  profileId = DEFAULT_PROFILE_ID,
): Promise<ResumeLibrary> {
  const file = indexFile(profileId);
  return withFileLock(file, async () => {
    const library = await readIndex(profileId);
    const clean = label.trim().slice(0, 80);
    if (!clean) throw new CvError("a resume needs a name");
    const next: ResumeLibrary = {
      ...library,
      resumes: library.resumes.map((r) => (r.id === id ? { ...r, label: clean } : r)),
    };
    await writeJsonAtomic(file, next);
    return next;
  });
}

export async function removeResume(id: string, profileId = DEFAULT_PROFILE_ID): Promise<ResumeLibrary> {
  const directory = resumeDirFor(id, profileId);
  const file = indexFile(profileId);
  return withFileLock(file, async () => {
    const library = await readIndex(profileId);
    const remaining = library.resumes.filter((r) => r.id !== id);
    /**
     * Deleting the active resume promotes another rather than leaving none selected.
     *
     * A library with entries but nothing active would block drafting while the screen showed
     * resumes sitting right there, which reads as a bug rather than as a choice to make.
     */
    const next: ResumeLibrary = {
      active: library.active === id ? (remaining[0]?.id ?? null) : library.active,
      resumes: remaining,
    };
    /**
     * Files first, index second.
     *
     * The other order leaves an orphaned directory nothing points at if the delete fails. This way a
     * failed delete leaves the entry in place and the operation can simply be retried.
     */
    await rm(directory, { recursive: true, force: true });
    await writeJsonAtomic(file, next);
    database().prepare("DELETE FROM cv_data WHERE profile_id = ? AND resume_id = ?").run(profileId, id);
    return next;
  });
}

/**
 * Adopts a pre-library `profile/cv.md` as the first resume.
 *
 * Only runs when the library is empty and that file exists, so it is a one-time migration for
 * anyone upgrading rather than something that fights the library afterwards.
 */
export async function adoptLegacyCv(profileId = DEFAULT_PROFILE_ID): Promise<ResumeLibrary> {
  const existing = await readIndex(profileId);
  if (existing.resumes.length > 0) return existing;
  const dir = profileDirFor(profileId);
  const file = indexFile(profileId);

  // Cheap check before taking the lock; the authoritative one happens inside it.
  let probe = "";
  try {
    probe = await readFile(join(dir, "cv.md"), "utf8");
  } catch {
    return existing;
  }
  if (!probe.trim()) return existing;

  return withFileLock(file, async () => {
    // Re-read under the lock: another caller may have adopted it while this one waited.
    const library = await readIndex(profileId);
    if (library.resumes.length > 0) return library;

    let markdown = "";
    try {
      markdown = await readFile(join(dir, "cv.md"), "utf8");
    } catch {
      return library;
    }
    if (!markdown.trim()) return library;

    const id = idFor("my-cv");
    const directory = resumeDirFor(id, profileId);
    await mkdir(directory, { recursive: true });
    await writeFileAtomic(join(directory, "cv.md"), markdown);

    // Bring the old attachment across if one is sitting beside it.
    let filename = "cv.txt";
    try {
      const entries = await readdir(dir);
      const found = entries.find((name) => /^cv\.(pdf|docx?)$/i.test(name));
      if (found) {
        await writeFile(join(directory, found), await readFile(join(dir, found)));
        filename = found;
      } else {
        await writeFile(join(directory, filename), markdown, "utf8");
      }
    } catch {
      await writeFile(join(directory, filename), markdown, "utf8").catch(() => undefined);
    }

    const entry: ResumeEntry = {
      id,
      label: "My CV",
      filename,
      addedAt: new Date().toISOString(),
      chars: markdown.length,
      sections: [],
      notes: ["brought across from the single-CV layout"],
    };
    const next: ResumeLibrary = { active: id, resumes: [entry] };
    await writeJsonAtomic(file, next);
    return next;
  });
}

/**
 * What is on file now, for the Setup screen and for the drafting gate.
 *
 * Lives here rather than in cvfile.ts because it answers a question about the library — which
 * document would a letter actually quote — and asking cvfile that would have made the two
 * modules import each other.
 */
export async function cvStatus(profileId = DEFAULT_PROFILE_ID): Promise<{
  hasText: boolean;
  chars: number;
  hasAttachment: boolean;
  attachment?: string;
  preview: string;
  resumeId?: string;
  resumeLabel?: string;
  /** How many are in the library, so the UI can tell "none yet" from "none selected". */
  count: number;
}> {
  const { resumes } = await listResumes(profileId);
  const active = await activeResume(profileId);
  const dir = profileDirFor(profileId);

  let text = active?.cv ?? "";
  let attachment: string | undefined = active?.filename;

  // A pre-library install still has profile/cv.md and a loose cv.pdf beside it.
  if (!active) {
    try {
      text = await readFile(join(dir, "cv.md"), "utf8");
    } catch {
      // No file yet.
    }
    for (const extension of ["pdf", "docx", "doc", "txt"]) {
      try {
        await readFile(join(dir, `cv.${extension}`));
        attachment = `cv.${extension}`;
        break;
      } catch {
        // Try the next.
      }
    }
  }

  return {
    hasText: text.trim().length > 0,
    chars: text.trim().length,
    hasAttachment: Boolean(attachment),
    attachment,
    preview: text,
    resumeId: active?.id,
    resumeLabel: active?.label,
    count: resumes.length,
  };
}
