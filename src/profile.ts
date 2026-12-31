import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_PROFILE_ID } from "./db.js";
import { profileDirFor } from "./paths.js";
import { writeJsonAtomic } from "./atomic.js";
import type { SenderProfile } from "./types.js";
import { answeredFacts } from "./claims.js";
import { activeResume } from "./resumes.js";

export interface Profile {
  /** Your CV as markdown — the substance Claude draws specifics from. */
  cv: string;
  /** Standing answers: notice period, visa status, salary expectation, etc. */
  answers: string;
  sender: SenderProfile;
  /** Absolute path to the CV file to attach, if one exists. */
  cvAttachment?: string;
  /** Which resume the two fields above came from, so a draft can record it. */
  resumeId?: string;
  resumeLabel?: string;
}

const cache = new Map<string, { profile: Profile; at: number }>();

async function readOptional(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

async function findCvAttachment(dir: string): Promise<string | undefined> {
  try {
    const entries = await readdir(dir);
    const preferred = entries.find((name) => /^cv\.(pdf|docx?)$/i.test(name));
    if (preferred) return join(dir, preferred);
    const anyDoc = entries.find((name) => /\.(pdf|docx?)$/i.test(name));
    return anyDoc ? join(dir, anyDoc) : undefined;
  } catch {
    return undefined;
  }
}

/** The newest modification time in the profile dir (and resumes subdir), or 0 if it cannot be read. */
async function newestChange(dir: string): Promise<number> {
  try {
    const entries = await readdir(dir);
    const times = await Promise.all(
      entries.map(async (name) => {
        try {
          return (await stat(join(dir, name))).mtimeMs;
        } catch {
          return 0;
        }
      }),
    );
    return Math.max(0, ...times);
  } catch {
    return 0;
  }
}

/**
 * Loads profile/ for `profileId` and caches it per directory until a file in there changes.
 *
 * The cache is not just a speed optimisation: the Claude prompt puts this content
 * in its cached system prefix, and re-serialising it per job risks a byte
 * difference that would silently kill every cache hit.
 *
 * Keyed on both the resolved directory and its mtime, so two users in hosted mode
 * never share a cached profile and edits take effect on the next draft without
 * restarting the server.
 */
export async function loadProfile(profileId = DEFAULT_PROFILE_ID): Promise<Profile> {
  const dir = profileDirFor(profileId);
  const changed = await newestChange(dir);
  const entry = cache.get(dir);
  if (entry && changed === entry.at) return entry.profile;

  /**
   * The CV comes from whichever resume is active, not from a fixed path.
   *
   * This is the single point where the selection takes effect: drafting, the fit check and the
   * attachment all read `Profile`, so choosing a different resume changes every one of them at
   * once and none of them needs to know the library exists.
   */
  const [resume, answers, senderRaw] = await Promise.all([
    activeResume(profileId),
    readOptional(join(dir, "answers.md")),
    readOptional(join(dir, "sender.json")),
  ]);

  // A pre-library install still has profile/cv.md and a loose cv.pdf beside it.
  const cv = resume?.cv ?? (await readOptional(join(dir, "cv.md")));
  const cvAttachment = resume?.attachmentPath ?? (await findCvAttachment(dir));

  let sender: SenderProfile = { name: "", email: "" };
  if (senderRaw.trim()) {
    try {
      sender = JSON.parse(senderRaw) as SenderProfile;
    } catch (error) {
      throw new Error(
        `profile/sender.json is not valid JSON: ${(error as Error).message}`,
      );
    }
  }

  const profile: Profile = {
    cv: cv.trim(),
    answers: answers.trim(),
    sender,
    cvAttachment,
    resumeId: resume?.id,
    resumeLabel: resume?.label,
  };
  cache.set(dir, { profile, at: changed });
  return profile;
}

/** Markers left in the shipped stubs — content still containing them is unfilled. */
const STUB_MARKERS = [
  "Replace everything below",
  "<!-- <start month year>",
  "Anything a UAE employer routinely asks",
];

function looksLikeStub(text: string): boolean {
  return STUB_MARKERS.some((marker) => text.includes(marker));
}

/**
 * Gaps that make it unsafe to email a stranger, as opposed to merely producing
 * a weaker letter.
 *
 * The empty-CV case is the dangerous one: with nothing to ground on, a model
 * does not write a short letter — it invents a work history. One draft here
 * claimed "over three years of experience" that appears nowhere in the profile.
 * That is a lie sent under the user's name, so sending is blocked until there
 * is a real CV to draw on.
 */
export function sendingGaps(profile: Profile): string[] {
  const gaps: string[] = [];
  if (!profile.sender.name) gaps.push("your name is not set — letters would be unsigned. Setup → Your details");
  if (!profile.sender.email) gaps.push("your email is not set — nobody could reply to you. Setup → Your details");
  if (!profile.cv || looksLikeStub(profile.cv)) {
    gaps.push(
      "no resume selected — with no real CV the model invents experience, which would be a false " +
        "claim to an employer. Setup → Resumes",
    );
  }
  if (profile.cv && !profile.cvAttachment) {
    gaps.push("the selected resume has no file to attach — the letters promise one that would not be there");
  }
  return gaps;
}

/**
 * Human-readable list of what is missing, for a warning before drafting.
 *
 * Phrased as the thing that is missing and the screen that fixes it, rather than as a path. These
 * strings are shown in the UI, and naming `profile/cv.md` sent people to a file that the resume
 * library no longer keeps — the fix is a click away, so the message should say where.
 */
export function profileGaps(profile: Profile): string[] {
  const gaps: string[] = [];
  if (!profile.sender.name) gaps.push("your name is not set — Setup → Your details");
  if (!profile.sender.email) gaps.push("your email is not set — Setup → Your details");
  if (!profile.cv) gaps.push("no resume yet — drafts would be generic. Setup → Resumes");
  else if (looksLikeStub(profile.cv)) {
    gaps.push("the selected resume is still the blank template — drafts would be generic");
  }
  // answeredFacts is the authority here, not emptiness: a file of blank labels
  // reads as "present" but licenses nothing, and doctor reporting "Profile ok"
  // hid the fact that no letter could mention notice period, visa or relocation.
  if (answeredFacts(profile.answers).length === 0) {
    gaps.push(
      "profile/answers.md has no answered lines — letters cannot mention notice period, " +
        "visa status, relocation or salary until one is filled in, and a recruiter asks first",
    );
  }
  // Only when there is a resume: with none, "no resume yet" above already said it.
  if (profile.cv && !profile.cvAttachment) gaps.push("the selected resume has no file to attach");
  return gaps;
}

export async function writeSender(
  sender: SenderProfile,
  profileId = DEFAULT_PROFILE_ID,
): Promise<SenderProfile> {
  const dir = profileDirFor(profileId);
  await writeJsonAtomic(join(dir, "sender.json"), sender);
  cache.delete(dir);
  return sender;
}

/**
 * Fills the empty parts of your profile from a resume you just uploaded.
 *
 * ── Why only the empty parts ──────────────────────────────────────────────────
 *
 * The resume is where these facts already live — the name at the top, the address in the header, the
 * links down the side — and asking someone to type them again, off the page the parser has just
 * read, is work the machine should have done.
 *
 * But a resume is a document, not an authority. Somebody who corrected the address their PDF carries
 * meant that correction, and uploading a second CV must not quietly undo it. So a field is written
 * only when it is blank: the resume proposes, it never overrules.
 *
 * Returns the labels of what it filled, so the screen can say what changed rather than leaving the
 * user to notice.
 */
export async function fillSenderGaps(
  contact: { name: string; email: string; phone: string; location: string; links: Record<string, string> },
  profileId = DEFAULT_PROFILE_ID,
): Promise<{ sender: SenderProfile; filled: string[] }> {
  const { sender } = await loadProfile(profileId);
  const next: SenderProfile = { ...sender, links: { ...(sender.links ?? {}) } };
  const filled: string[] = [];

  const take = (key: "name" | "email" | "phone" | "location", label: string) => {
    const value = contact[key]?.trim();
    if (!value || (next[key] ?? "").trim() !== "") return;
    next[key] = value;
    filled.push(label);
  };

  take("name", "name");
  take("email", "email");
  take("phone", "phone");
  take("location", "location");

  for (const [label, value] of Object.entries(contact.links)) {
    if (!value.trim() || (next.links?.[label] ?? "").trim() !== "") continue;
    next.links = { ...next.links, [label]: value.trim() };
    filled.push(label);
  }

  if (filled.length > 0) await writeSender(next, profileId);
  return { sender: next, filled };
}
