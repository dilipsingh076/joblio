/**
 * Facts read straight out of profile/cv.md.
 *
 * Two things the letters need that were previously either hardcoded or left to
 * the model to infer:
 *
 *   - the years-of-experience figure, so the template path quotes the same number
 *     as the CV instead of a second copy that can drift;
 *   - the named projects, because a letter that says "on the PDMI claims platform
 *     I built scalable micro-frontends" is worth more than one that says "at
 *     Declone Labs Pvt Ltd I was a Front-end Developer". The work is the evidence;
 *     the employer is just where it happened.
 *
 * Everything here is derived, never invented: if cv.md does not say it, these
 * return nothing and the callers omit the sentence.
 */

export interface CvProject {
  /** "PDMI", "Waltz AI", "All Talk Chat" — as written in the CV. */
  name: string;
  /** The employer heading it sat under, when it was work rather than personal. */
  employer?: string;
  /** The CV's own bullets, verbatim. */
  bullets: string[];
  /** Lowercased words from the project's text, for matching against a role. */
  haystack: string;
}

/**
 * The experience figure as the CV states it — "7+", "5", "10+".
 *
 * Returned as written rather than as a number, because "7+" and "7" are
 * different claims and the CV's phrasing is the one to repeat.
 */
export function experienceFigure(cv: string): string | undefined {
  const match = cv.match(/(\d{1,2}\+?)\s*years?\s+of\s+experience/i);
  return match?.[1];
}

/** Strips the trailing " project" the CV uses on some headings. */
function cleanName(raw: string): string {
  return raw
    .replace(/\*\*/g, "")
    .replace(/\s+project$/i, "")
    .trim();
}

/**
 * Every project in the CV, work and personal.
 *
 * Work projects appear as a bold heading under an "### Role — Employer (dates)"
 * section. Personal ones appear as "- **Name** — description" under
 * "## Projects". Both shapes are supported because both are worth citing.
 */
export function cvProjects(cv: string): CvProject[] {
  const projects: CvProject[] = [];
  let employer: string | undefined;
  let inProjectsSection = false;
  let current: CvProject | undefined;

  const push = () => {
    if (current && (current.bullets.length > 0 || inProjectsSection)) {
      current.haystack = `${current.name} ${current.bullets.join(" ")}`.toLowerCase();
      projects.push(current);
    }
    current = undefined;
  };

  for (const line of cv.split("\n")) {
    const trimmed = line.trim();

    const section = trimmed.match(/^##\s+(.+)$/);
    if (section && !trimmed.startsWith("###")) {
      push();
      inProjectsSection = /^projects$/i.test(section[1]!.trim());
      employer = undefined;
      continue;
    }

    // "### Front-end Developer — Declone Labs Pvt Ltd (June 2023 – Present)"
    const role = trimmed.match(/^###\s+(.+)$/);
    if (role) {
      push();
      // Drop the date parenthetical first: it contains an en dash of its own, so
      // splitting on the dash before removing it captured "Acme Ltd (June 2023".
      const withoutDates = role[1]!.replace(/\s*\([^)]*\)\s*/g, " ").trim();
      const parts = withoutDates.split(/\s+[—–-]\s+/);
      employer = parts[1]?.trim() || undefined;
      continue;
    }

    // A bold line on its own is a work project heading.
    if (/^\*\*[^*]+\*\*$/.test(trimmed) && !inProjectsSection) {
      push();
      current = { name: cleanName(trimmed), employer, bullets: [], haystack: "" };
      continue;
    }

    // "- **All Talk Chat** — Real-time chat supporting..."
    const personal = trimmed.match(/^[-*]\s+\*\*([^*]+)\*\*\s*[—–-]?\s*(.*)$/);
    if (personal && inProjectsSection) {
      push();
      current = {
        name: cleanName(personal[1]!),
        bullets: personal[2] ? [personal[2]!.trim()] : [],
        haystack: "",
      };
      continue;
    }

    if (current && /^[-*]\s+/.test(trimmed)) {
      current.bullets.push(trimmed.replace(/^[-*]\s+/, "").trim());
      continue;
    }

    // A continuation line of the previous bullet (the CV wraps at 90 columns).
    if (current && current.bullets.length > 0 && trimmed !== "" && !trimmed.startsWith("#")) {
      current.bullets[current.bullets.length - 1] += ` ${trimmed}`;
    }
  }
  push();
  return projects;
}

/**
 * Role words expanded to the technology a CV would actually use for them.
 *
 * Without this almost every role scored zero — "Data Analyst" and "DevOps
 * Engineer" both fell back to CV order and cited the same two projects, which
 * defeats the point of picking per role.
 */
const ROLE_SYNONYMS: Array<[RegExp, string[]]> = [
  [/\bback[- ]?end|api|node|express|server|micro-?service/i,
    ["api", "rest", "graphql", "node", "express", "backend", "socket", "mongodb", "fastapi"]],
  [/\bfront[- ]?end|react|ui|web|javascript|typescript|angular|vue/i,
    ["react", "ui", "interface", "frontend", "css", "responsive", "page", "component"]],
  [/\bfull[- ]?stack|mern|mean/i, ["react", "api", "mongodb", "node", "full"]],
  [/\bai\b|machine learning|\bml\b|llm|data scien/i,
    ["ai", "llm", "model", "insight", "intelligence"]],
  [/\bdata\b|analyt|analyst|report|\bbi\b/i, ["data", "dashboard", "insight", "query", "report"]],
  [/mobile|react native|ios|android/i, ["react native", "mobile", "app"]],
  [/devops|sre|infra|cloud|docker|kubernetes|platform/i,
    ["docker", "deploy", "scalable", "architecture", "performance"]],
  [/lead|senior|principal|head|architect|cto|manager/i,
    ["led", "spearheaded", "mentored", "architecture", "team", "code reviews"]],
  [/real[- ]?time|chat|video|stream/i, ["socket", "webrtc", "video", "real-time", "streaming"]],
];

/**
 * The projects most relevant to a role, best first.
 *
 * Scored on word overlap with the role title, with the CV's own ordering as the
 * tie-break — the CV leads with the most recent work, which is usually the most
 * relevant thing to cite.
 */
export function projectsForRole(projects: CvProject[], role: string, limit = 2): CvProject[] {
  const direct = role
    .toLowerCase()
    .split(/[^a-z0-9+#.]+/)
    .filter((word) => word.length > 2);
  const expanded = ROLE_SYNONYMS.filter(([pattern]) => pattern.test(role)).flatMap(
    ([, terms]) => terms,
  );
  // Direct title words are worth more than an inferred technology term.
  const words = [...direct, ...direct, ...expanded];

  return projects
    .map((project, index) => ({
      project,
      index,
      score: words.filter((word) => project.haystack.includes(word)).length,
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map((entry) => entry.project);
}

/**
 * The first sentence of a bullet, trimmed to something quotable.
 *
 * The full stop has to be followed by a space or the end of the text, or
 * "React.js" and "intelligage.io" read as sentence endings — which truncated a
 * citation to "Spearheaded the PDMI project in React".
 */
const MAX_CITATION = 190;

function firstSentence(text: string): string {
  const match = text.match(/^.*?[.!?](?=\s|$)/);
  let sentence = (match?.[0] ?? text).trim();
  if (sentence.length > MAX_CITATION) {
    // Cut at the last clause boundary that fits rather than mid-phrase.
    const clause = sentence.slice(0, MAX_CITATION).lastIndexOf(", ");
    sentence = clause > 60 ? sentence.slice(0, clause) : sentence.slice(0, MAX_CITATION);
  }
  return sentence.replace(/[.,;:]\s*$/, "").trim();
}

/**
 * The CV's header line: an address, a phone number, or middot-separated details.
 *
 * Matched rather than positioned, because a pasted CV has no reliable structure to
 * say "this is the header" — the line is only recognisable by what it contains.
 */
const CONTACT_LINE =
  /[\w.+-]+@[\w-]+\.[a-z]{2,}|\+\d[\d\s()-]{7,}|(?:.*[·|].*){2,}|\b(?:linkedin\.com|github\.com)\//i;

/**
 * Rejoins lines that the CV wrapped in the middle of a sentence.
 *
 * profile/cv.md wraps at about 90 columns, so splitting it on newlines makes a
 * fragment out of every wrapped sentence. One of those reached a real letter, quoted
 * as if it were a whole thought:
 *
 *   "multiple LLM models from a single interface."
 *
 * 23 lines in this CV are mid-sentence continuations, so that was one draft's worth of
 * visible damage over a defect present in all of them. cvProjects() already rejoins
 * these while walking bullets; this is the same rule for the flat-text path, which had
 * no equivalent.
 *
 * A line continues the one above unless that line closed a sentence, or this one opens
 * a heading, bullet, quote or numbered item.
 */
/**
 * A section heading, recognised by shape rather than by markup.
 *
 * A CV extracted from a PDF has no `##` — its headings are just short lines in capitals:
 * SUMMARY, SKILLS, EXPERIENCE, EDUCATION. They end without punctuation, so the unwrapper
 * treated them as a sentence running on into the next line and a real letter went out
 * quoting "SUMMARY Full Stack Developer with 7+ years of experience…".
 *
 * Short and without lowercase letters: enough to catch the headings and to leave alone a
 * genuine sentence that happens to begin with an acronym.
 */
function looksLikeHeading(line: string): boolean {
  if (line.length === 0 || line.length > 42) return false;
  if (/[.!?]$/.test(line)) return false;
  if (/[a-z]/.test(line)) return false;
  return /[A-Z]/.test(line);
}

/**
 * The line that *names* a job or a qualification, rather than describing one.
 *
 *     Data Engineer - Kestrel Analytics (2019 - present)
 *     Frontend Engineer | Halden Digital | Mar 2021 – Present
 *     BSc Computer Science, University of Manchester (2016 - 2019)
 *
 * It has to close a block, and it did not. Ending in ")" rather than "." it read as a sentence
 * still in progress, so the bullet underneath was glued onto it — and the result went into a
 * letter as one sentence:
 *
 *     "Data Engineer - Kestrel Analytics (2019 - present) Built and maintained Airflow
 *      pipelines over a Snowflake warehouse."
 *
 * A recruiter reads that as somebody who cannot write. It is recognised by the dates, because
 * that is the one thing every layout of this line has in common.
 */
const ENTRY_DATES =
  /(?:\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*'?\d{2,4}|\b\d{4})\s*(?:[-–—]|to)\s*(?:\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*'?\d{2,4}|\b\d{4}|present|current|now|ongoing|date)\b/i;

function isEntryHeader(line: string): boolean {
  const text = line.trim();
  // Prose can quote a date range too ("grew the team from 2019 to 2022, which taught me…"), so
  // length and the absence of a sentence ending are what separate a header from a sentence.
  if (text.length > 120 || /[.!?]$/.test(text)) return false;
  return ENTRY_DATES.test(text);
}

/**
 * The name-and-title block at the very top of a CV.
 *
 * Every CV opens with the candidate's name, usually their headline under it, and often a contact
 * line. None of that is prose, and none of it may be quoted in a letter.
 *
 * `looksLikeHeading` only recognises ALL CAPS, so a name in Title Case slipped through: "Ana
 * Oyelaran" does not end in a full stop, so it joined the line under it, which joined the line
 * under that, and the letter opened with
 *
 *     "Ana Oyelaran Senior Data Engineer Data engineer with 6 years of experience…"
 *
 * Position is the reliable evidence here — the name is at the top of every CV ever written — so
 * that is what this uses, together with the two things that separate a label from a sentence:
 * it is short, and it does not end like a sentence.
 */
const HEADER_LINES = 3;

function isHeaderBlockLine(line: string, indexAmongNonEmpty: number): boolean {
  if (indexAmongNonEmpty >= HEADER_LINES) return false;
  const text = line.trim();
  // A wrapped line of a summary is long; a name or a job title is not.
  return text.length > 0 && text.length < 60 && !/[.!?]$/.test(text);
}

function unwrapLines(cv: string): string {
  const lines: string[] = [];
  let nonEmptySeen = 0;
  for (const raw of cv.replace(/\r/g, "").split("\n")) {
    const line = raw.trim();
    const inHeaderBlock = line !== "" && isHeaderBlockLine(line, nonEmptySeen);
    if (line !== "") nonEmptySeen++;
    const previous = lines[lines.length - 1];
    const opensBlock =
      line === "" ||
      /^(?:[-*•>#]|\d+[.)])/.test(line) ||
      line.startsWith("**") ||
      looksLikeHeading(line) ||
      isEntryHeader(line) ||
      inHeaderBlock;
    // A colon counts as closing: "Skilled in:" introduces a list rather than running on.
    // So does a heading — it names what follows rather than beginning it. So does an entry
    // header, which is the line naming a job rather than describing it.
    const previousClosed =
      previous === undefined ||
      previous === "" ||
      /[.!?:]$/.test(previous) ||
      looksLikeHeading(previous) ||
      isEntryHeader(previous) ||
      // The line before was part of the header block, so this one starts fresh.
      isHeaderBlockLine(previous, nonEmptySeen - 2);

    if (!opensBlock && !previousClosed) lines[lines.length - 1] = `${previous} ${line}`;
    else lines.push(line);
  }
  return lines.join("\n");
}

/**
 * Ordinary English, which tells you nothing about what a job needs.
 *
 * Only used for the listing text. The role title is short enough that every word in it was chosen
 * deliberately, so it is taken as given.
 */
const LISTING_STOPWORDS = new Set([
  "with", "that", "this", "these", "those", "will", "would", "your", "you", "our", "their", "them",
  "have", "has", "been", "being", "from", "into", "about", "than", "then", "also", "such", "some",
  "any", "all", "both", "each", "every", "other", "more", "most", "much", "many", "very", "well",
  "just", "only", "even", "still", "already", "not", "but", "however", "because", "while", "after",
  "before", "during", "since", "until", "here", "there", "when", "where", "what", "which", "who",
  "work", "working", "team", "teams", "role", "roles", "company", "join", "looking", "seeking",
  "hiring", "years", "year", "experience", "skills", "strong", "excellent", "ability", "knowledge",
  "responsibilities", "requirements", "qualifications", "preferred", "plus", "bonus", "candidate",
  "position", "opportunity", "remote", "hybrid", "office", "salary", "benefits", "apply", "please",
  "must", "should", "able", "help", "make", "made", "good", "great", "best", "new", "including",
]);

/**
 * The sentences in a CV that speak to a role, in the candidate's own words.
 *
 * cvProjects() needs the markdown structure the profile/cv.md stub uses. A CV
 * pasted as plain text has none of it, so every letter fell back to the generic
 * role paragraph — which undercuts the whole promise of a letter built from your
 * CV. This picks out the sentences that actually mention what the role is about.
 *
 * Nothing is invented: these are lifted verbatim, only reordered and trimmed.
 */
export function relevantSentences(
  cv: string,
  role: string,
  limit = 2,
  /**
   * What the listing said, when the source published a description.
   *
   * Scoring on the job *title* alone was measurably picking the wrong sentences. A listing reading
   * "Airflow and dbt on Snowflake" against a CV containing "Built and maintained Airflow pipelines
   * over a Snowflake warehouse" left that sentence out of the letter entirely — it scored zero,
   * because the words in it are "airflow" and "snowflake" and the title only offered "data" and
   * "engineer". The letter went out quoting the bland summary line instead, and the one sentence
   * that answered the advert was the one it dropped.
   *
   * A title says what a job is called. The description says what it needs. Both belong here.
   *
   * The listing's words are weighted below the title's: a description is long and mentions plenty
   * of things in passing, whereas every word in a title was chosen.
   */
  listing = "",
): string[] {
  // Match on a stem, not the whole word: a role called "Engineering" has to find
  // "engineer" in the CV, and "Developer" has to find "development".
  const stem = (word: string) => word.replace(/(?:ing|ers?|ment|s)$/i, "");
  const words = [
    ...role.toLowerCase().split(/[^a-z0-9+#.]+/).filter((w) => w.length > 3),
    ...ROLE_SYNONYMS.filter(([pattern]) => pattern.test(role)).flatMap(([, terms]) => terms),
  ].map(stem).filter((w) => w.length >= 3);

  /**
   * The listing's own vocabulary, minus ordinary English.
   *
   * Without the stopword filter this counted "with", "have" and "team" as matches and scored every
   * sentence in the CV equally — which is worse than not looking at the listing at all, because it
   * flattens the ranking instead of sharpening it. The same lesson as the openings list, where the
   * word "that" once decided which job came first.
   */
  const listingWords = [
    ...new Set(
      (listing.toLowerCase().match(/[a-z][a-z0-9+#.]{2,}/g) ?? [])
        .filter((word) => word.length > 3 && !LISTING_STOPWORDS.has(word))
        .map(stem)
        .filter((word) => word.length >= 3),
    ),
  ].filter((word) => !words.includes(word));

  if (words.length === 0 && listingWords.length === 0) return [];

  const sentences = unwrapLines(cv)
    // Bullets and headings are sentences for this purpose.
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) =>
      s
        .replace(/^[-*•#\s]+/, "")
        // Markdown emphasis, or a letter quotes the CV as `Zara clone** — ...`.
        .replace(/\*\*/g, "")
        .replace(/`/g, "")
        .trim(),
    )
    .filter((s) => s.length >= 40 && s.length <= 260)
    // A list of skills is not a sentence about the work.
    .filter((s) => (s.match(/,/g) ?? []).length < 6)
    /**
     * Nor is a shorter list. "JavaScript, TypeScript, React.js, Node.js, Docker, AWS"
     * has five commas and cleared the rule above, then appeared in a letter as though it
     * were a claim about the work. Prose contains function words; an inventory does not,
     * which separates the two without needing to know what any of the words mean.
     */
    .filter((s) => /\b(?:a|an|the|and|with|for|in|to|of|on|at|from|that|which|my|i)\b/i.test(s))
    // Never the CV's own contact line. It is 40-plus characters of prose-looking text
    // that scored well for "Full Stack Developer" and put the candidate's email
    // address and phone number in the body of a letter that already carries both.
    .filter((s) => !CONTACT_LINE.test(s));

  // A sentence carrying a measurement is the strongest thing in any CV — "cut p99
  // latency from 800ms to 120ms" says more than any keyword overlap. Those are
  // worth including even when the role's words do not appear in them, which is why
  // pure keyword scoring returned only the bland summary line.
  const METRIC = /\d+\s*(?:%|x\b|ms\b|k\b|m\b|million|thousand|users?|requests?|seconds?)|\bfrom\s+\S+\s+to\s+\S+/i;

  const scored = sentences.map((sentence) => {
    const low = sentence.toLowerCase();
    return {
      sentence,
      score:
        words.filter((w) => low.includes(w)).length * 2 +
        // Worth half of a title word: a description mentions many things in passing.
        listingWords.filter((w) => low.includes(w)).length +
        (METRIC.test(sentence) ? 1 : 0),
    };
  });

  return scored
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => (x.sentence.endsWith(".") ? x.sentence : `${x.sentence}.`));
}

/**
 * A project-led paragraph for the template path.
 *
 * The employer goes in parentheses directly after the project name, not at the
 * end of the sentence — a credit trailing 190 characters later reads as an
 * afterthought. Personal projects get no credit: there is no employer to cite,
 * and their bullets are descriptions rather than actions, so they are joined with
 * a colon instead of "On X, ...".
 */
const PAST_TENSE = /^(?:[a-z]+ed|built|led|spearheaded|took|ran|wrote|made|set|grew|cut|drove)\b/i;

export function projectParagraph(projects: CvProject[]): string {
  return projects
    .filter((project) => project.bullets.length > 0)
    .map((project) => {
      const detail = firstSentence(project.bullets[0]!);
      const credit = project.employer ? ` (${project.employer})` : "";

      // The CV's work bullets already name the project inside the sentence.
      const named = detail.toLowerCase().indexOf(project.name.toLowerCase());
      if (named !== -1) {
        // Step past a following noun so the credit does not split "the PDMI
        // project" into "the PDMI (Declone Labs) project".
        let end = named + project.name.length;
        const following = detail.slice(end).match(/^ (?:project|platform|app|application)/i);
        if (following) end += following[0].length;
        return `${detail.slice(0, end)}${credit}${detail.slice(end)}.`;
      }
      const lowered = `${detail.charAt(0).toLowerCase()}${detail.slice(1)}`;
      if (PAST_TENSE.test(detail)) return `On ${project.name}${credit}, ${lowered}.`;
      // A colon would collide with one already inside the description.
      const join = detail.includes(":") ? " — " : ": ";
      return `${project.name}${credit}${join}${lowered}.`;
    })
    .join(" ");
}
