/**
 * A resume's text turned into the facts a letter needs.
 *
 * Nothing here is trusted. Every field comes back with the evidence that produced it, so the
 * user can be shown what was read and correct it. Real resumes are two-column, table-based,
 * exported from design tools with the text in a different order than it appears, or scanned
 * images with no text layer at all. A confident wrong parse is worse than an obviously empty
 * one: a mis-read address sends a letter to nobody, and a mis-read name addresses a stranger
 * by the wrong name.
 *
 * Reading the file is NOT here — that differs by platform, and lives in src/resume.ts (Node,
 * pdfjs legacy build) and src/lib/resume.ts (browser, pdfjs worker build). Both hand their
 * text to this file, which is the half that must reach the same answer either way.
 */

import { findPhoneNumbersInText, type CountryCode } from "libphonenumber-js";

/**
 * The country to assume for a number written without a code.
 *
 * Someone writing "07665135229" means their own country. A number carrying a "+" ignores this.
 * It is an argument rather than an environment lookup because a browser has no environment,
 * and because the answer belongs to the person whose resume it is — not to the machine.
 */
export const DEFAULT_PHONE_REGION: CountryCode = "IN";

/* ──────────────────────────── glyphs back into lines ──────────────────────────── */

/**
 * One run of glyphs from a PDF, with where it sits on the page.
 *
 * pdfjs hands back positioned fragments, not words and not lines. Rebuilding lines from them is
 * pure geometry, which is why it lives here rather than twice over in the two extractors — the
 * arithmetic cannot be allowed to differ between the tracker and the browser.
 */
export interface GlyphRun {
  /** Left edge, from transform[4]. */
  x: number;
  /** Baseline, from transform[5]. Used to group runs into a visual line. */
  y: number;
  /** Advance width of the run, from pdfjs's `width`. */
  width: number;
  /** Glyph height, roughly the font size. From pdfjs's `height`. */
  height: number;
  text: string;
}

/**
 * Whether the space between two runs is a real space or just kerning.
 *
 * This is the fix for the worst extraction bug this parser had. A PDF splits a word into separate
 * runs wherever the kerning changes, and joining every pair with a space turned "Built" into
 * "Bu ilt", "integrating" into "i ntegrating", "introducing" into "intr oducing" — and one real
 * CV's owner into "D ilip singh". Those strings then went into the stored CV text, which letters
 * quote word for word, so a recruiter would have read them.
 *
 * Measured on that CV: 25 adjacent pairs, and the gaps fall into two clusters with nothing at all
 * between them — five pairs at 0.00–0.21 (all of them split words) and twenty at 2.69 and above
 * (all of them real spaces). Any threshold in that void separates them, so this one is scaled to
 * the font size and clamped well inside it.
 */
function isRealSpace(left: GlyphRun, right: GlyphRun): boolean {
  const gap = right.x - (left.x + left.width);
  const fontSize = left.height || right.height || 10;
  return gap >= Math.max(0.4, Math.min(1.5, fontSize * 0.12));
}

/**
 * Positioned glyph runs turned into the lines a reader would see.
 *
 * Grouping by vertical position first is what keeps a two-column CV readable: joining fragments in
 * document order runs the left and right columns together mid-sentence, which is the difference
 * between "React Developer   Acme Ltd" and "ReactAcme Developer Ltd".
 */
export function rebuildLines(runs: GlyphRun[]): string[] {
  const lines = new Map<number, GlyphRun[]>();
  for (const run of runs) {
    if (!run.text.trim()) continue;
    // Rounded, because glyphs on one visual line differ by fractions of a point.
    const key = Math.round(run.y / 2) * 2;
    lines.set(key, [...(lines.get(key) ?? []), run]);
  }

  return [...lines.entries()]
    // PDF y grows upwards, so the top of the page is the largest value.
    .sort((a, b) => b[0] - a[0])
    .map(([, parts]) => {
      const ordered = [...parts].sort((a, b) => a.x - b.x);
      return ordered
        .reduce(
          (text, run, index) =>
            index === 0 ? run.text : text + (isRealSpace(ordered[index - 1]!, run) ? " " : "") + run.text,
          "",
        )
        .replace(/\s{2,}/g, " ")
        .trim();
    })
    .filter(Boolean);
}

/**
 * Extraction artefacts cleaned up, without changing anyone's words.
 *
 * Shared for the same reason as the geometry above: the tracker and the browser had a copy each,
 * and a fix applied to one of them would have left the other producing different text from the
 * same file.
 */
export function tidyExtractedText(text: string): string {
  return (
    text
      .replace(/\r\n?/g, "\n")
      // Ligatures pdfjs hands back as single code points, which then fail word matching.
      .replace(/ﬀ/g, "ff").replace(/ﬁ/g, "fi").replace(/ﬂ/g, "fl")
      .replace(/ﬃ/g, "ffi").replace(/ﬄ/g, "ffl")
      .replace(/\u00a0/g, " ")
      // Bullet glyphs become markdown, so the sentence extractor treats them as bullets.
      .replace(/^[\s]*[•▪●·‣⁃]\s*/gm, "- ")
      .replace(/[ \t]{2,}/g, " ")
      /**
       * Words the page broke across a line, put back together.
       *
       * A PDF wraps "single-spa-react" as "single-" at the end of one line and "spa-react" at the
       * start of the next. The gap rule above cannot help: that really is a line break. Left alone
       * it reached a letter as "single- spa-react", which a recruiter reads as a typo — and this one
       * did, in a letter about micro-frontends where the library's name was the point.
       *
       * Only when a letter precedes the hyphen and a lowercase letter follows the break. That keeps
       * a bullet dash, an em dash and a genuine trailing hyphen ("opt-\nIn" style capitalisation)
       * out of it.
       */
      .replace(/([A-Za-z])-\n([a-z])/g, "$1-$2")
      .split("\n")
      /**
       * Letter-spaced headings, collapsed.
       *
       * A heading set with wide tracking arrives as "P R O J E C T S" — real spaces in the PDF, not
       * a kerning artefact, so the gap rule above cannot help. Left alone the section is never
       * recognised, everything under it is lost, and the user sees it spelled out one letter at a
       * time in the box that says "what letters quote from".
       */
      .map((line) => collapseSpacedCaps(line).replace(/[ \t]+$/, ""))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

/* ─────────────────────────────────────────────────── the fields we need */

export interface ResumeField<T> {
  value: T;
  /** The line the value came from, shown so a wrong guess is obvious. */
  evidence?: string;
  /** How much to trust it. "guess" is rendered differently and asks to be checked. */
  confidence: "found" | "guess" | "none";
}

export interface ResumeFacts {
  name: ResumeField<string>;
  email: ResumeField<string>;
  phone: ResumeField<string>;
  /** Years of experience, if the resume states one. Never inferred from dates. */
  years: ResumeField<string>;
  /** Technologies that appear in the text, for matching and for the letter's claims. */
  skills: ResumeField<string[]>;
  /** Job titles found, used to seed what kind of role they want. */
  titles: ResumeField<string[]>;
}

const EMAIL = /\b[\w.+-]+@[\w-]+\.[a-z]{2,}\b/i;

/**
 * Technologies worth recognising.
 *
 * A list, not a model: it has to be explainable, because these words decide which jobs
 * someone is shown and what their letter is allowed to claim. Anything not on it simply
 * is not claimed — which is the safe direction.
 */
const SKILLS = [
  "javascript", "typescript", "react", "react.js", "next.js", "vue", "angular", "svelte",
  "node", "node.js", "express", "nest.js", "python", "django", "flask", "fastapi",
  "java", "spring", "kotlin", "swift", "go", "golang", "rust", "ruby", "rails",
  "php", "laravel", "c#", ".net", "c++", "scala", "elixir",
  "html", "html5", "css", "css3", "sass", "tailwind", "bootstrap", "redux", "graphql",
  "rest", "mongodb", "postgresql", "postgres", "mysql", "redis", "sqlite", "elasticsearch",
  "aws", "azure", "gcp", "docker", "kubernetes", "terraform", "jenkins", "github actions",
  "ci/cd", "linux", "nginx", "git", "figma", "jira", "agile", "scrum",
  "machine learning", "tensorflow", "pytorch", "pandas", "numpy", "llm", "langchain",
  "microservices", "micro-frontends", "websocket", "socket.io", "firebase", "supabase",

  /**
   * Data and analytics.
   *
   * Absent until a data engineer's resume was parsed and came back with three skills out of
   * eight: SQL, Airflow, dbt, Snowflake and Spark were simply not on this list. The list is a
   * curated allowlist on purpose — anything not on it is not claimed, which is the safe
   * direction — but a whole discipline missing from it is a gap, not caution.
   */
  "sql", "airflow", "dbt", "snowflake", "spark", "databricks", "bigquery", "redshift",
  "kafka", "hadoop", "power bi", "tableau", "looker", "etl", "elt", "dagster", "clickhouse",
  "cassandra", "dynamodb", "duckdb",

  // Mobile, testing and the rest of the everyday toolchain, which were thin for the same reason.
  "react native", "flutter", "dart", "android", "ios", "swiftui",
  "jest", "vitest", "cypress", "playwright", "selenium", "pytest", "junit", "storybook",
  "webpack", "vite", "babel", "eslint", "prettier", "grafana", "prometheus", "datadog",
  "sentry", "rabbitmq", "grpc", "trpc", "prisma", "sequelize", "celery", "helm", "ansible",
  "github", "gitlab", "bitbucket", "vercel", "netlify", "cloudflare", "stripe", "twilio",
];

const TITLE_WORDS =
  /\b((?:senior|lead|principal|staff|junior|associate)?\s*(?:software|frontend|front-end|backend|back-end|full[\s-]?stack|web|mobile|data|devops|cloud|platform|qa|test|ml|ai)?\s*(?:engineer|developer|programmer|architect|analyst|designer|manager|consultant|administrator|scientist|lead))\b/gi;

export function extractFacts(
  text: string,
  phoneRegion: CountryCode = DEFAULT_PHONE_REGION,
): ResumeFacts {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const low = text.toLowerCase();

  const emailMatch = text.match(EMAIL);
  const email: ResumeField<string> = emailMatch
    ? { value: emailMatch[0], evidence: lineContaining(lines, emailMatch[0]), confidence: "found" }
    : { value: "", confidence: "none" };

  /**
   * The phone number, via libphonenumber-js rather than a shape-matching regex.
   *
   * A regex can only say "this looks like a phone number", and on a resume that is not
   * enough: it matched "5000 users", "40,000 users" and "2016 -2019", any of which then
   * became the number an employer was asked to ring. libphonenumber knows each country's
   * real numbering plan, so it rejects those outright, tells us which country the number
   * belongs to, and hands back a canonical +E.164 form.
   *
   * Still restricted to the header. A valid number further down a resume is far more likely
   * to be a former employer's than the candidate's.
   */
  let phone: ResumeField<string> = { value: "", confidence: "none" };
  for (const line of lines.slice(0, 12)) {
    const found = findPhoneNumbersInText(line, phoneRegion);
    const best = found.find((match) => match.number.isValid());
    if (!best) continue;
    phone = {
      // The number as the person wrote it, with the international form alongside when it
      // adds something — a recruiter dialling from abroad needs the country code.
      value: best.number.formatInternational(),
      evidence: line,
      // A number that carried its own country code was read, not inferred.
      confidence: line.includes("+") ? "found" : "guess",
    };
    break;
  }

  /**
   * The name, from the first line that reads like one.
   *
   * Resumes put it at the top, so position is the strongest evidence available. Marked a
   * guess always: this ends up in the sign-off of every letter and deserves a human's eye.
   */
  let name: ResumeField<string> = { value: "", confidence: "none" };
  for (const line of lines.slice(0, 6)) {
    const candidate = line.replace(/\s*[|·•,–—].*$/, "").trim();
    if (EMAIL.test(candidate) || /\d/.test(candidate)) continue;
    const words = candidate.split(/\s+/);
    if (words.length < 2 || words.length > 5) continue;
    if (!/^[A-Z]/.test(candidate)) continue;
    if (/resume|curriculum|vitae|\bcv\b/i.test(candidate)) continue;
    name = { value: candidate, evidence: line, confidence: "guess" };
    break;
  }

  // Only a figure the resume actually states. Never counted from employment dates:
  // a gap year or an overlap would silently change what the letter claims.
  const yearsMatch = text.match(/\b(\d{1,2})\s*\+?\s*years?\b[^.\n]{0,40}(?:experience|exp\b)/i)
    ?? text.match(/(?:experience|exp)[^.\n]{0,30}?\b(\d{1,2})\s*\+?\s*years?\b/i);
  const years: ResumeField<string> = yearsMatch
    ? { value: `${yearsMatch[1]}+ years`, evidence: yearsMatch[0].trim(), confidence: "found" }
    : { value: "", confidence: "none" };

  const skills = SKILLS.filter((skill) => {
    // Word boundaries fail on "c++" and "node.js", so the separator is checked directly.
    const at = low.indexOf(skill);
    if (at === -1) return false;
    const before = at === 0 ? " " : low[at - 1]!;
    const after = low[at + skill.length] ?? " ";
    return !/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after);
  });

  const titles = [...new Set(
    (text.match(TITLE_WORDS) ?? [])
      .map((t) => t.replace(/\s+/g, " ").trim())
      .filter((t) => t.split(" ").length >= 2),
  )].slice(0, 8);

  return {
    name,
    email,
    phone,
    years,
    skills: { value: skills, confidence: skills.length > 0 ? "found" : "none" },
    titles: { value: titles, confidence: titles.length > 0 ? "found" : "none" },
  };
}

function lineContaining(lines: string[], needle: string): string | undefined {
  return lines.find((line) => line.includes(needle));
}

/* ─────────────────────────────────────────── the whole profile */

/**
 * A resume parsed into the profile a portal actually needs.
 *
 * extractFacts above answers "who is this and what do they know" in five fields, which was
 * enough to match jobs and sign a letter. It is not enough to be somebody's profile: a
 * person arriving at a portal expects to see their experience, their education, their
 * projects and their links already filled in, and to correct rather than type.
 *
 * Everything here is written against the shape real resumes actually have, read out of one:
 * ALL-CAPS section headings (sometimes letter-spaced, "P R O J E C T S"), job entries as
 * "Role | Company | Dates", and skills grouped as "Frontend : ...". Nothing is inferred
 * beyond what the text says — an absent section comes back empty rather than guessed at,
 * because a profile that invents a job is worse than one with a gap the user fills in.
 */

export interface ExperienceEntry {
  role: string;
  company: string;
  /** As written — "Nov 2022", "2020". Not parsed into a date; the CV's phrasing is the fact. */
  start: string;
  end: string;
  current: boolean;
  bullets: string[];
}

export interface EducationEntry {
  qualification: string;
  institution: string;
  start: string;
  end: string;
}

export interface ProjectEntry {
  name: string;
  description: string;
}

export interface SkillGroup {
  label: string;
  items: string[];
}

export interface ResumeProfile {
  name: string;
  headline: string;
  email: string;
  phone: string;
  location: string;
  links: Array<{ label: string; value: string }>;
  summary: string;
  years: string;
  /** Flat, for matching against job listings. */
  skills: string[];
  /** Grouped the way the CV grouped them, for showing back to the user. */
  skillGroups: SkillGroup[];
  experience: ExperienceEntry[];
  education: EducationEntry[];
  projects: ProjectEntry[];
  certifications: string[];
  languages: string[];
  /** Sections found, so the UI can say what it could not read. */
  sectionsFound: string[];
}

/**
 * Undoes letter-spacing that PDF extraction leaves behind.
 *
 * A heading set with wide tracking comes out as "P R O J E C T S" — every glyph its own
 * fragment. Without collapsing it, the section is never recognised and everything under it
 * is lost.
 */
function collapseSpacedCaps(line: string): string {
  const tokens = line.trim().split(/\s+/);
  if (tokens.length < 3) return line.trim();
  const singles = tokens.filter((t) => t.length === 1).length;
  // Mostly single characters is letter-spacing, not words.
  return singles / tokens.length > 0.6 ? tokens.join("") : line.trim();
}

const SECTION_ALIASES: Array<[RegExp, string]> = [
  [/^(?:professional\s+)?summary$|^profile$|^objective$|^about(?:\s+me)?$/i, "summary"],
  [/^(?:technical\s+)?skills?$|^competenc|^technolog/i, "skills"],
  [/^(?:professional\s+|work\s+|employment\s+)?experience$|^employment|^work\s+history$|^career/i, "experience"],
  [/^education$|^academic|^qualification/i, "education"],
  [/^projects?$|^personal\s+projects?$|^side\s+projects?$/i, "projects"],
  [/^certificat|^licen[cs]/i, "certifications"],
  [/^languages?$/i, "languages"],
  [/^awards?$|^achievement|^honou?rs?$/i, "awards"],
  [/^interests?$|^hobb/i, "interests"],
  [/^references?$/i, "references"],
];

export function sectionOf(heading: string): string | undefined {
  const clean = heading.replace(/[:\-–—]+\s*$/, "").trim();
  return SECTION_ALIASES.find(([pattern]) => pattern.test(clean))?.[1];
}

/** A heading by shape: short, no lowercase, at least one capital. */
function isSectionHeading(line: string): boolean {
  const collapsed = collapseSpacedCaps(line);
  if (collapsed.length === 0 || collapsed.length > 46) return false;
  if (/[.!?]$/.test(collapsed)) return false;
  if (/[a-z]/.test(collapsed)) return false;
  return /[A-Z]/.test(collapsed);
}

/** Splits the resume into its sections, plus the header block above the first one. */
function splitSections(text: string): { header: string[]; sections: Map<string, string[]> } {
  const header: string[] = [];
  const sections = new Map<string, string[]>();
  let current: string | undefined;
  let unknownHeading: string | undefined;

  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;

    if (isSectionHeading(line)) {
      const collapsed = collapseSpacedCaps(line);
      const named = sectionOf(collapsed);
      if (named) {
        current = named;
        if (!sections.has(named)) sections.set(named, []);
        unknownHeading = undefined;
        continue;
      }
      // An unrecognised ALL-CAPS line inside a section is a sub-heading — a project or
      // employer name — and belongs to the section's content, not to a new section.
      if (current) {
        sections.get(current)!.push(`## ${collapsed}`);
        unknownHeading = collapsed;
        continue;
      }
      unknownHeading = collapsed;
      header.push(line);
      continue;
    }

    if (current) sections.get(current)!.push(line);
    else header.push(line);
    void unknownHeading;
  }

  return { header, sections };
}

/** "Nov 2022 - May2023", "June 2023 - Present", "2020 – 2023". */
const MONTH = "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec";
const DATE_PART = `(?:(?:${MONTH})[a-z]*\\.?\\s*'?\\d{2,4}|\\d{1,2}\\/\\d{2,4}|\\d{4})`;
const PRESENT = "present|current|now|date|ongoing";
const DATE_RANGE = new RegExp(
  `(${DATE_PART})\\s*(?:[-–—]|to)\\s*(${DATE_PART}|${PRESENT})`,
  "i",
);

function tidyDate(value: string): string {
  // "May2023" — the space is lost in extraction often enough to be worth repairing.
  return value.replace(new RegExp(`(${MONTH})[a-z]*\\.?\\s*(\\d)`, "i"), (_m, month: string, digit: string) =>
    `${month[0]!.toUpperCase()}${month.slice(1).toLowerCase()} ${digit}`,
  ).replace(/\s{2,}/g, " ").trim();
}

/**
 * Work history.
 *
 * A job starts at a line carrying a date range — that is the one reliable marker across
 * layouts. "Role | Company | Dates" is split on the pipe when present; otherwise the date
 * range is cut out and what remains is separated on a dash or "at".
 */
function parseExperience(lines: string[]): ExperienceEntry[] {
  const entries: ExperienceEntry[] = [];
  let current: ExperienceEntry | undefined;

  for (const line of lines) {
    const subHeading = line.startsWith("## ");
    const body = subHeading ? line.slice(3) : line;
    const range = body.match(DATE_RANGE);

    if (range && !subHeading) {
      const start = tidyDate(range[1]!);
      const rawEnd = range[2]!;
      const current_ = new RegExp(PRESENT, "i").test(rawEnd);
      const withoutDates = body
        .replace(DATE_RANGE, "")
        // "Kestrel Analytics (2019 - present)" leaves "Kestrel Analytics ()" once the range is
        // cut out. The brackets held the dates and have no meaning without them.
        .replace(/\(\s*[-–—]?\s*\)|\[\s*\]/g, "")
        .replace(/[|·•]\s*$/, "")
        .trim();

      let role = withoutDates;
      let company = "";
      const piped = withoutDates.split(/\s*[|·]\s*/).map((p) => p.trim()).filter(Boolean);
      if (piped.length >= 2) {
        role = piped[0]!;
        company = piped[1]!;
      } else {
        const dashed = withoutDates.split(/\s+(?:[-–—]|at)\s+/);
        if (dashed.length >= 2) { role = dashed[0]!.trim(); company = dashed.slice(1).join(" - ").trim(); }
      }

      current = {
        role: role.replace(/[|,\s]+$/, "").slice(0, 160),
        company: company.replace(/[|,\s]+$/, "").slice(0, 160),
        start, end: current_ ? "Present" : tidyDate(rawEnd), current: current_,
        bullets: [],
      };
      entries.push(current);
      continue;
    }

    if (!current) continue;
    // A sub-heading inside a job is the project it was on; kept as a bullet so nothing is
    // lost, prefixed so the UI can show it as what it is.
    if (subHeading) {
      current.bullets.push(`${body.replace(/\s*:\s*$/, "")}:`);
      continue;
    }
    // Continuations of a wrapped bullet join the previous one.
    const previous = current.bullets[current.bullets.length - 1];
    if (previous && !/[.!?:]$/.test(previous) && /^[a-z]/.test(body)) {
      current.bullets[current.bullets.length - 1] = `${previous} ${body}`;
    } else {
      current.bullets.push(body);
    }
  }

  // Newest first, since that is what a reader wants and what CVs usually already do.
  return entries.map((e) => ({ ...e, bullets: e.bullets.slice(0, 12) })).slice(0, 12);
}

/**
 * Education, which no two resumes lay out the same way.
 *
 * The real shape here is a pair of lines per entry — one carrying the dates, one not — and
 * which of the two names the institution *flips* between entries:
 *
 *   masai school , bangalore (Feb - Nov)        <- institution carries the dates
 *   Full Stack Development
 *   Higher secondary Certificate, (2015 -2016)  <- qualification carries them
 *   RBSE BOARD, RAJASTHAN
 *
 * So a dated line opens an entry, the next undated line joins it, and the two are then told
 * apart by which one names a place of study. Splitting each line on its punctuation instead
 * produced entries like "msbu university of rajasthan — msbu university of rajasthan".
 */
const INSTITUTION_WORDS =
  /school|university|college|institute|academy|board|polytechnic|\biit\b|\bnit\b|campus/i;

function parseEducation(lines: string[]): EducationEntry[] {
  const pairs: Array<{ dated: string; start: string; end: string; other?: string }> = [];

  for (const raw of lines) {
    const line = (raw.startsWith("## ") ? raw.slice(3) : raw).trim();
    if (!line) continue;

    const range = line.match(DATE_RANGE);
    // "(2016 -2019)" and "(Feb - Nov)" — years or months in brackets, which DATE_RANGE
    // alone does not catch because neither side is a full date.
    const bracketYears = line.match(/\((\d{4})\s*[-–—]\s*(\d{4})\)/);
    const bracketMonths = /\([A-Za-z]{3,9}\s*[-–—]\s*[A-Za-z]{3,9}\)/.test(line);

    if (range || bracketYears || bracketMonths) {
      pairs.push({
        dated: line.replace(DATE_RANGE, "").replace(/\([^)]*\)/g, "").replace(/[,\s]+$/, "").trim(),
        start: bracketYears?.[1] ?? (range ? tidyDate(range[1]!) : ""),
        end: bracketYears?.[2] ?? (range ? tidyDate(range[2]!) : ""),
      });
      continue;
    }

    // An undated line completes the entry above it.
    const last = pairs[pairs.length - 1];
    if (last && last.other === undefined) last.other = line.replace(/[,\s]+$/, "");
  }

  return pairs
    .map((pair) => {
      /**
       * The other common shape: both halves on one line.
       *
       *     B.E. Computer Engineering - Pune University (2015 - 2019)
       *     MSc Data Science, University of Edinburgh (2021)
       *
       * With no second line to pair with, the whole string was taken as the institution and
       * the qualification came back empty — on a screen whose entire purpose is showing the
       * user what was read. So when a lone dated line carries an institution word *and* a
       * separator, it is split on that separator and the half naming the place of study is the
       * institution. Which half that is varies, so it is decided by the words rather than by
       * position: "Pune University - B.E." and "B.E. - Pune University" both come out right.
       */
      let dated = pair.dated;
      let other = pair.other ?? "";

      if (!other && INSTITUTION_WORDS.test(dated)) {
        const halves = dated.split(/\s+[-–—]\s+|\s*,\s+(?=[A-Z])/);
        if (halves.length === 2 && halves.every((half) => half.trim().length > 2)) {
          [dated, other] = [halves[0]!.trim(), halves[1]!.trim()];
        }
      }

      const institution = INSTITUTION_WORDS.test(dated)
        ? dated
        : INSTITUTION_WORDS.test(other)
          ? other
          : dated;
      return {
        qualification: (institution === dated ? other : dated).slice(0, 160),
        institution: institution.slice(0, 160),
        start: pair.start,
        end: pair.end,
      };
    })
    .filter((entry) => entry.institution || entry.qualification)
    .slice(0, 8);
}

function parseProjects(lines: string[]): ProjectEntry[] {
  const entries: ProjectEntry[] = [];
  let current: ProjectEntry | undefined;
  for (const raw of lines) {
    const line = raw.startsWith("## ") ? raw.slice(3) : raw;
    const isName = raw.startsWith("## ")
      // A short line that is not a sentence is a project name.
      || (line.length < 60 && !/[.!?]$/.test(line) && line.split(/\s+/).length <= 7);
    if (isName) {
      current = { name: line.replace(/\s*:\s*$/, "").slice(0, 120), description: "" };
      entries.push(current);
      continue;
    }
    if (!current) continue;
    current.description = `${current.description} ${line}`.trim().slice(0, 900);
  }
  return entries.filter((e) => e.name).slice(0, 10);
}

/** "Frontend : JavaScript, React.js, ..." — the way CVs actually group skills. */
function parseSkillGroups(lines: string[]): SkillGroup[] {
  const groups: SkillGroup[] = [];
  let current: SkillGroup | undefined;
  for (const raw of lines) {
    const line = raw.startsWith("## ") ? raw.slice(3) : raw;
    const labelled = line.match(/^([A-Za-z][A-Za-z0-9 &/+.-]{1,40}?)\s*[:—–]\s*(.+)$/);
    if (labelled) {
      current = { label: labelled[1]!.trim(), items: splitList(labelled[2]!) };
      groups.push(current);
      continue;
    }
    // A continuation of the previous group's list.
    if (current) current.items.push(...splitList(line));
    else groups.push({ label: "Skills", items: splitList(line) });
  }
  return groups
    .map((g) => ({ label: g.label, items: [...new Set(g.items)].filter(Boolean).slice(0, 40) }))
    .filter((g) => g.items.length > 0)
    .slice(0, 10);
}

function splitList(value: string): string[] {
  return value
    .split(/\s*[,;|]\s*|\s{3,}/)
    .map((v) => v.replace(/\.$/, "").trim())
    .filter((v) => v.length > 0 && v.length < 42);
}

/**
 * Links, from a header block where PDF extraction has usually lost the href.
 *
 * A LinkedIn or GitHub link in a resume is a hyperlink whose visible text is often just the
 * username, so what survives extraction is a bare handle with nothing saying which site it
 * belongs to. Recognised URLs are taken as they are; a bare handle is offered as one, for
 * the user to place — better than guessing wrong and putting a GitHub username on a
 * LinkedIn profile.
 */
function parseLinks(header: string[]): Array<{ label: string; value: string }> {
  const links: Array<{ label: string; value: string }> = [];
  const seen = new Set<string>();
  const joined = header.join(" ");

  for (const match of joined.matchAll(/\b(?:https?:\/\/)?(?:www\.)?([\w-]+\.[\w.-]+)\/([\w./-]+)/g)) {
    const host = match[1]!.toLowerCase();
    const label = host.includes("linkedin") ? "LinkedIn"
      : host.includes("github") ? "GitHub"
      : host.includes("gitlab") ? "GitLab"
      : host.includes("behance") ? "Behance"
      : host.includes("dribbble") ? "Dribbble"
      : "Website";
    const value = `https://${host}/${match[2]!.replace(/[.,)]+$/, "")}`;
    if (seen.has(value)) continue;
    seen.add(value);
    links.push({ label, value });
  }
  return links.slice(0, 6);
}

/**
 * "Thane Maharashtra", "Dubai, UAE" — from the header, never from the body.
 *
 * Recognised by shape, because a place name has no keyword to look for: a short line of
 * capitalised words with no digits, no address and no job title in it. Title Case as well as
 * ALL CAPS — an all-caps-only rule missed "Thane Maharashtra", which is how most resumes
 * actually write it.
 */
const NOT_A_PLACE =
  /developer|engineer|manager|analyst|designer|architect|consultant|scientist|resume|curriculum|vitae|specialist|\blead\b/i;

function parseLocation(header: string[]): string {
  /**
   * Each header line, and also each piece of it.
   *
   * Most resumes put the place on the contact line rather than on its own:
   *
   *     ana.oyelaran@example.com | +91 98765 43210 | Pune, Maharashtra
   *
   * Whole-line matching skipped that entirely — the line has an "@" in it — so the location
   * came back empty for the commonest layout there is. Splitting on the separators resumes
   * actually use gives "Pune, Maharashtra" its own turn, while the email and phone pieces
   * still fail the tests below on their own merits.
   */
  const candidates = header.flatMap((line) => [line, ...line.split(/\s*[|·•‧]\s*/)]);

  for (const line of candidates) {
    const text = line.trim();
    if (!text || text.length > 60) continue;
    if (EMAIL.test(text) || /https?:|@|\d{4}/.test(text)) continue;
    if (NOT_A_PLACE.test(text)) continue;

    const words = text.replace(/,/g, " ").split(/\s+/).filter(Boolean);
    if (words.length === 0 || words.length > 5) continue;
    // Every word capitalised: "Thane Maharashtra", "DUBAI", "New York, NY".
    if (!words.every((word) => /^[A-Z]/.test(word))) continue;
    // One bare word is too weak to call a location unless it is punctuated as one.
    if (words.length === 1 && !text.includes(",")) continue;
    return text.replace(/\s*,\s*/g, ", ").replace(/\s{2,}/g, " ");
  }
  return "";
}

export function extractProfile(
  text: string,
  hyperlinks: string[] = [],
  phoneRegion: CountryCode = DEFAULT_PHONE_REGION,
): ResumeProfile {
  const { header, sections } = splitSections(text);
  const facts = extractFacts(text, phoneRegion);

  const summaryLines = sections.get("summary") ?? [];
  const skillLines = sections.get("skills") ?? [];
  const skillGroups = parseSkillGroups(skillLines);

  // The header's first line is the name; the second is usually the headline.
  const headline = header
    .slice(1, 4)
    .find((line) => /developer|engineer|designer|manager|analyst|architect|consultant|scientist|lead/i.test(line))
    ?.replace(/\s{2,}/g, " ")
    .trim() ?? "";

  return {
    name: facts.name.value,
    headline: headline.slice(0, 120),
    email: facts.email.value,
    phone: facts.phone.value,
    // Skip the name line so it is never mistaken for a place.
    location: parseLocation(header.slice(1)),
    // The header's own text, plus any real URLs the file carried as annotations.
    links: parseLinks([...header, ...hyperlinks]),
    summary: summaryLines.join(" ").replace(/\s{2,}/g, " ").trim().slice(0, 1600),
    years: facts.years.value,
    // The flat list stays as extractFacts produced it: it is matched against job listings
    // and a known vocabulary matches more reliably than whatever a CV happens to list.
    skills: facts.skills.value,
    skillGroups,
    experience: parseExperience(sections.get("experience") ?? []),
    education: parseEducation(sections.get("education") ?? []),
    projects: parseProjects(sections.get("projects") ?? []),
    certifications: (sections.get("certifications") ?? []).map((l) => l.replace(/^## /, "")).slice(0, 12),
    languages: (sections.get("languages") ?? []).flatMap(splitList).slice(0, 10),
    sectionsFound: [...sections.keys()],
  };
}
