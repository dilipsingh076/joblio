import { createHash } from "node:crypto";
import { CvError, toMarkdown } from "./cvfile.js";
import { DEFAULT_PROFILE_ID, database } from "./db.js";
import { loadProfile } from "./profile.js";
import { extractProfile } from "./resume.js";
import { resumeText } from "./resumes.js";
import {
  EDITABLE_LISTS,
  applyEdits,
  noEdits,
  readCv,
  readJobLine,
  type CvData,
  type CvEdits,
  type CvRecord,
} from "../shared/cv-data.js";

/**
 * Keeps the facts read from each resume in SQLite, with the person's corrections beside them.
 *
 * The CV text is the source. A changed CV (or a changed reader) gives a new hash and is read again;
 * the corrections are a separate column, so reading again never loses them.
 */

/** Raise when `readCv` changes, so stored facts are read again. */
const READER_VERSION = 1;

/** A CV typed as plain text has no `##` headings; it is given the same shape an upload gets. */
function asMarkdown(cv: string): string {
  if (/^##\s/m.test(cv)) return cv;
  const parsed = extractProfile(cv);
  return parsed.sectionsFound.length > 0 ? toMarkdown(parsed, cv) : cv;
}

function stored(profileId: string, resumeId: string, cv: string): { data: CvData; edits: CvEdits } {
  const db = database();
  const hash = createHash("sha256").update(`${READER_VERSION}\n${cv}`).digest("hex");
  const row = db
    .prepare("SELECT cv_hash, data, edits FROM cv_data WHERE profile_id = ? AND resume_id = ?")
    .get(profileId, resumeId);
  const edits = { ...noEdits(), ...(row ? (JSON.parse(row.edits as string) as Partial<CvEdits>) : {}) };
  if (row?.cv_hash === hash) return { data: JSON.parse(row.data as string) as CvData, edits };

  const data = readCv(asMarkdown(cv));
  db.prepare(
    `INSERT INTO cv_data (profile_id, resume_id, cv_hash, data, updated_at) VALUES (?,?,?,?,?)
     ON CONFLICT(profile_id, resume_id) DO UPDATE SET
       cv_hash = excluded.cv_hash, data = excluded.data, updated_at = excluded.updated_at`,
  ).run(profileId, resumeId, hash, JSON.stringify(data), new Date().toISOString());
  return { data, edits };
}

/** The active resume's facts, corrections applied: what matching, drafting and the claim guard read. */
export async function cvRecord(profileId = DEFAULT_PROFILE_ID): Promise<CvRecord> {
  const { cv, resumeId } = await loadProfile(profileId);
  // Nothing on file, or a pre-library cv.md: read it without storing under an id that does not exist.
  if (!cv || !resumeId) return applyEdits(cv, readCv(asMarkdown(cv)));
  const { data, edits } = stored(profileId, resumeId, cv);
  return applyEdits(cv, data, edits);
}

/** Changes whenever what a letter may say changes: the CV's text, or a correction to what was read from it. */
export function cvVersion(record: CvRecord): string {
  return createHash("sha256").update(`${record.years ?? ""}\n${record.text}`).digest("hex").slice(0, 16);
}

/** Whether the CV has changed since this letter was written. Letters from before versions existed know only their resume. */
export function cvChangedSince(
  draft: { cvVersion?: string; resumeId?: string },
  current: { version: string; resumeId?: string },
): boolean {
  if (draft.cvVersion) return draft.cvVersion !== current.version;
  return Boolean(draft.resumeId && current.resumeId && draft.resumeId !== current.resumeId);
}

export interface CvDetails {
  record: Omit<CvRecord, "text">;
  edits: CvEdits;
}

/** One resume's facts for the Profile screen. */
export async function cvDetails(resumeId: string, profileId = DEFAULT_PROFILE_ID): Promise<CvDetails> {
  const cv = (await resumeText(resumeId, profileId)).text.trim();
  const { data, edits } = stored(profileId, resumeId, cv);
  const { text: _text, ...record } = applyEdits(cv, data, edits);
  return { record, edits };
}

function cleanList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const items = value.filter((item): item is string => typeof item === "string");
  return [...new Set(items.map((item) => item.replace(/\s+/g, " ").trim().slice(0, 200)).filter(Boolean))].slice(0, 100);
}

/** Replaces the corrections for one resume. */
export async function saveCvEdits(
  resumeId: string,
  input: Record<string, unknown>,
  profileId = DEFAULT_PROFILE_ID,
): Promise<CvDetails> {
  await cvDetails(resumeId, profileId); // Refuses an unknown resume, and makes sure the row exists.
  const edits = noEdits();
  if (input.years !== undefined && input.years !== null) {
    const years = Number(input.years);
    if (!Number.isFinite(years) || years < 0 || years > 60) throw new CvError("years of experience must be between 0 and 60");
    edits.years = years;
  }
  for (const key of EDITABLE_LISTS) {
    const list = (input[key] ?? {}) as { added?: unknown; removed?: unknown };
    edits[key] = { added: cleanList(list.added), removed: cleanList(list.removed) };
  }
  for (const line of edits.jobs.added) {
    const job = readJobLine(line);
    if (!job?.company || !job.start || !job.end) {
      throw new CvError(`write the job as "Role — Company (Jan 2020 – Mar 2021)": ${line}`);
    }
  }
  database()
    .prepare("UPDATE cv_data SET edits = ?, updated_at = ? WHERE profile_id = ? AND resume_id = ?")
    .run(JSON.stringify(edits), new Date().toISOString(), profileId, resumeId);
  return cvDetails(resumeId, profileId);
}
