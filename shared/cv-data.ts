import { jobSkillsIn, withoutSkill, type MatchCv } from "./match.js";
import { sectionOf } from "./resume.js";

/**
 * The CV as facts rather than as text: skills with the line that shows them, jobs with their dates,
 * education, certificates. Matching and the claim guard both read this.
 *
 * Read from the markdown CV that letters quote, so the two can never disagree. Nothing is inferred: a
 * skill has the line it was found on, and years come from the stated figure or the job dates.
 */

export type SkillSource = "work" | "project" | "listed" | "you";

export interface CvSkill {
  name: string;
  /** Where the CV shows it: in a job, in a project, or only in a list. */
  where: SkillSource;
  /** The line it was found on, word for word. */
  evidence: string;
  /** Which of `jobs` mention it. */
  jobs: number[];
}

export interface CvJob {
  role: string;
  company: string;
  start: string;
  end: string;
  /** The heading as written, which is also its identity for edits. */
  line: string;
}

/** What was read from one CV. Stored; the person's edits are kept apart from it. */
export interface CvData {
  statedYears?: number;
  statedYearsLine?: string;
  skills: CvSkill[];
  jobs: CvJob[];
  education: string[];
  certifications: string[];
}

export interface ListEdit {
  added: string[];
  removed: string[];
}

/** Corrections by the person. They outlive a re-read of the CV. */
export interface CvEdits {
  years?: number;
  skills: ListEdit;
  jobs: ListEdit;
  education: ListEdit;
  certifications: ListEdit;
}

export const EDITABLE_LISTS = ["skills", "jobs", "education", "certifications"] as const;

export const noEdits = (): CvEdits => ({
  skills: { added: [], removed: [] },
  jobs: { added: [], removed: [] },
  education: { added: [], removed: [] },
  certifications: { added: [], removed: [] },
});

/** The CV with the edits applied. */
export interface CvRecord {
  /** Total years: what the person set, else the larger of the stated figure and the job dates. */
  years?: number;
  yearsFrom?: "you" | "cv" | "dates";
  yearsEvidence?: string;
  skills: Array<CvSkill & { years?: number; lastUsed?: string }>;
  jobs: Array<CvJob & { years?: number; added?: boolean }>;
  education: string[];
  certifications: string[];
  /** The CV text with the edits applied: what a letter may claim. */
  text: string;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const has = (list: string[], value: string) => list.some((item) => same(item, value));

/* ─────────────────────────────── dates ─────────────────────────────── */

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "Nov 2022", "11/2022" or "2022" as a count of months, or undefined. */
function monthIndex(value: string): number | undefined {
  const named = /([a-z]{3})[a-z]*\.?\s*'?(\d{4}|\d{2})\b/i.exec(value);
  const month = named ? MONTHS.indexOf(named[1]!.toLowerCase()) : -1;
  if (named && month >= 0) return fullYear(named[2]!) * 12 + month;
  const numeric = /\b(\d{1,2})\/(\d{4}|\d{2})\b/.exec(value);
  if (numeric && +numeric[1]! >= 1 && +numeric[1]! <= 12) return fullYear(numeric[2]!) * 12 + +numeric[1]! - 1;
  const year = /\b(?:19|20)\d{2}\b/.exec(value);
  return year ? +year[0] * 12 : undefined;
}

const fullYear = (digits: string) => (digits.length === 2 ? 2000 + +digits : +digits);

/** First month and the month after the last one, or undefined when the dates cannot be read. */
function span(job: CvJob, now: Date): [number, number] | undefined {
  const start = monthIndex(job.start);
  if (start === undefined) return undefined;
  if (/present|current|now|date|ongoing/i.test(job.end)) return [start, now.getFullYear() * 12 + now.getMonth()];
  const end = monthIndex(job.end);
  if (end === undefined || end < start) return undefined;
  // "2020 – 2023" could be two years or four; the middle reading is three. A named month was worked in full.
  return [start, /[a-z]|\//i.test(job.end) ? end + 1 : end];
}

/** Years covered by these jobs, with overlapping jobs counted once. One decimal, rounded down. */
function yearsCovered(jobs: CvJob[], now: Date): number | undefined {
  const spans = jobs.map((job) => span(job, now)).filter((s) => s !== undefined).sort((a, b) => a[0] - b[0]);
  if (spans.length === 0) return undefined;
  let months = 0;
  let reached = -Infinity;
  for (const [start, end] of spans) {
    months += Math.max(0, end - Math.max(start, reached));
    reached = Math.max(reached, end);
  }
  return Math.floor((months / 12) * 10) / 10;
}

/* ─────────────────────────────── reading ─────────────────────────────── */

/** "Developer — Acme (Jan 2020 – Mar 2021)", or undefined when it has no role, company or dates. */
export function readJobLine(line: string): CvJob | undefined {
  const clean = line.replace(/^#+\s*/, "").trim();
  const dated = /^(.*?)\s*\(([^()]*\d{2,4}[^()]*)\)\s*$/.exec(clean);
  const [start = "", end = ""] = (dated?.[2] ?? "").split(/\s*[–—]\s*|\s+-\s+|\s+to\s+/i);
  const [role = "", ...company] = (dated?.[1] ?? clean).split(/\s+[—–-]\s+/);
  if (!role.trim()) return undefined;
  return { role: role.trim(), company: company.join(" - ").trim(), start: start.trim(), end: end.trim(), line: clean };
}

const RANK: Record<SkillSource, number> = { you: 3, work: 2, project: 1, listed: 0 };

/** Reads a markdown CV (`## Section`, `### Role — Company (dates)`, bullets) into facts. */
export function readCv(cv: string): CvData {
  const data: CvData = { skills: [], jobs: [], education: [], certifications: [] };
  const skills = new Map<string, CvSkill>();
  const lines: Array<{ text: string; where: SkillSource; job?: number }> = [];
  let section = "";
  let job: number | undefined;

  const note = (name: string, where: SkillSource, evidence: string, jobIndex?: number) => {
    const key = name.toLowerCase();
    const known = skills.get(key);
    if (!known) skills.set(key, { name, where, evidence, jobs: jobIndex === undefined ? [] : [jobIndex] });
    else {
      if (RANK[where] > RANK[known.where]) Object.assign(known, { where, evidence });
      if (jobIndex !== undefined && !known.jobs.includes(jobIndex)) known.jobs.push(jobIndex);
    }
  };

  for (const raw of cv.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const heading = /^##\s+(.+)$/.exec(line);
    if (heading) {
      section = sectionOf(heading[1]!) ?? "other";
      job = undefined;
      continue;
    }
    const text = line.replace(/^#+\s*|^[-*•]\s+/g, "").replace(/\*\*/g, "").trim();
    if (section === "experience" && line.startsWith("### ")) {
      const entry = readJobLine(line);
      if (entry) job = data.jobs.push(entry) - 1;
    } else if (section === "education") {
      data.education.push(text);
      continue;
    } else if (section === "certifications") {
      data.certifications.push(text);
    } else if (section === "skills") {
      const list = text.replace(/^[^:,]{1,40}:\s*/, "");
      for (const item of list.split(/\s*[,;|]\s*/).map((part) => part.replace(/\.$/, "").trim())) {
        if (!item) continue;
        const known = jobSkillsIn(item);
        // An item no list knows ("Hostinger") is still a skill: the person wrote it under Skills.
        if (known.size === 0 && item.length <= 40) note(item, "listed", text);
      }
    }
    const where = section === "experience" ? "work" : section === "projects" ? "project" : "listed";
    lines.push({ text, where, job });
  }

  for (const { text, where, job: index } of lines) for (const name of jobSkillsIn(text)) note(name, where, text, index);
  for (const skill of skills.values()) {
    if (jobSkillsIn(skill.name).size > 0) continue;
    for (const { text, where, job: index } of lines) {
      if (where !== "listed" && withoutSkill(text, skill.name) !== text) note(skill.name, where, text, index);
    }
  }

  for (const sentence of cv.split(/\n+|(?<=[.!?])\s+/)) {
    const stated = /(\d{1,2})\+?\s*years?\s+of\s+experience/i.exec(sentence);
    if (!stated) continue;
    data.statedYears = Number(stated[1]);
    data.statedYearsLine = sentence.replace(/^[-*•#\s]+/, "").trim();
    break;
  }
  data.skills = [...skills.values()].sort((a, b) => RANK[b.where] - RANK[a.where] || b.jobs.length - a.jobs.length);
  return data;
}

/* ─────────────────────────────── edits ─────────────────────────────── */

/** The stored facts with the person's corrections applied. `cv` is the text they were read from. */
export function applyEdits(cv: string, data: CvData, edits: CvEdits = noEdits(), now = new Date()): CvRecord {
  const jobs: CvRecord["jobs"] = [
    ...data.jobs.filter((job) => !has(edits.jobs.removed, job.line)),
    ...edits.jobs.added.map(readJobLine).filter((job) => job !== undefined).map((job) => ({ ...job, added: true })),
  ].map((job) => ({ ...job, years: yearsCovered([job], now) }));

  const kept = (index: number) => !has(edits.jobs.removed, data.jobs[index]!.line);
  const skills: CvRecord["skills"] = [
    ...edits.skills.added
      .filter((name) => !data.skills.some((skill) => same(skill.name, name)))
      .map((name) => ({ name, where: "you" as const, evidence: "Added by you", jobs: [] })),
    ...data.skills.filter((skill) => !has(edits.skills.removed, skill.name)),
  ].map((skill) => {
    const used = skill.jobs.filter(kept).map((index) => data.jobs[index]!);
    const latest = used.reduce<CvJob | undefined>(
      (best, job) => ((span(job, now)?.[1] ?? 0) > (best ? (span(best, now)?.[1] ?? 0) : -1) ? job : best),
      undefined,
    );
    return { ...skill, years: yearsCovered(used, now), lastUsed: latest?.end };
  });

  const list = (key: "education" | "certifications") => [
    ...data[key].filter((line) => !has(edits[key].removed, line)),
    ...edits[key].added,
  ];
  const education = list("education");
  const certifications = list("certifications");

  const removedLines = [...edits.jobs.removed, ...edits.education.removed, ...edits.certifications.removed];
  let text = cv
    .split("\n")
    .filter((line) => !has(removedLines, line.replace(/^\s*(?:#+|[-*•])\s*/, "").replace(/\*\*/g, "")))
    .join("\n");
  for (const name of edits.skills.removed) text = withoutSkill(text, name);
  const added = [
    ...edits.skills.added,
    ...edits.jobs.added,
    ...edits.education.added,
    ...edits.certifications.added.map((line) => `Certification: ${line}`),
  ];
  if (added.length > 0) text += `\n${added.join("\n")}`;

  const fromDates = yearsCovered(jobs, now);
  const total: Pick<CvRecord, "years" | "yearsFrom" | "yearsEvidence"> =
    edits.years !== undefined
      ? { years: edits.years, yearsFrom: "you", yearsEvidence: "Set by you" }
      : data.statedYears !== undefined && data.statedYears >= Math.floor(fromDates ?? 0)
        ? { years: Math.max(data.statedYears, fromDates ?? 0), yearsFrom: "cv", yearsEvidence: data.statedYearsLine }
        : fromDates !== undefined
          ? { years: fromDates, yearsFrom: "dates", yearsEvidence: jobs.map((job) => job.line).join("; ") }
          : {};

  return { ...total, skills, jobs, education, certifications, text };
}

/** What `matchJob` needs from the record. */
export function matchCvFrom(record: CvRecord): MatchCv {
  // Edited text and the skill names together: an added skill counts, a removed one does not.
  const skills = jobSkillsIn(`${record.text}\n${record.skills.map((skill) => skill.name).join("\n")}`);
  const engineering = /\b(?:engineer|developer|programmer|software|architect|full[- ]?stack|devops)/i.test(record.text.slice(0, 600));
  return { skills, years: record.years, engineering: engineering || skills.size >= 4 };
}
