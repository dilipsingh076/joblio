/**
 * Faults in how a letter is written, as opposed to what it claims about the
 * candidate (claims.ts) or mechanical tidying (polish.ts).
 *
 * These come from auditing 53 generated drafts. Each pattern below was in enough
 * of them to be a habit rather than an accident:
 *
 *   27/53  asserted what the employer wants — "this directly aligns with your
 *          requirement for someone who can lead complex projects in React.js" —
 *          for listings that gave nothing but a role and an email address. To a
 *          recruiter who never wrote a spec, that reads as a form letter.
 *    7/53  were impressed by their own work: "I am also impressed by my
 *          experience leading the Infiniti Possibilities project".
 *    1     claimed "my expertise with Odoo" for an Odoo Developer opening. Odoo
 *          appears nowhere in the CV. The role title was the only source.
 *
 * Self-admiration and invented tools are rejected and regenerated: fixing them
 * means writing different content. The assumed-spec sentences are handled in
 * polish.ts instead — they carry no information, so dropping the sentence says
 * exactly as much and costs no second generation.
 */

/**
 * Whether the listing actually described the job.
 *
 * `notes` is not the same as a description. The parser puts leftovers there, and
 * for these listings that means a second contact address — "also:
 * hrdesk@example.com". Counting that as a description licensed two letters to
 * reference "your requirements" and "your job description" for openings that
 * consisted of a job title and two email addresses.
 */
export function describesTheJob(notesOrRaw: string | undefined): boolean {
  if (!notesOrRaw) return false;
  const prose = notesOrRaw
    // Our own bookkeeping is not the employer describing the job. "Full Time;
    // remote; via HN: <url>" survived as 26 characters and five words, which was
    // enough to license "suits your requirements" on every imported listing.
    .replace(/\bvia\s+[\w .+-]{0,24}:/gi, " ")
    .replace(/\balso\s*:/gi, " ")
    .replace(/\b(?:remote|hybrid|onsite|full[- ]?time|part[- ]?time|contract|internship)\b/gi, " ")
    .replace(/[\w.+-]+@[\w.-]+\.\w+/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\+?\d[\d\s()-]{6,}\d/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return prose.length >= 25 && prose.split(" ").length >= 4;
}

export interface WritingContext {
  /** The role being applied for — the source the model mines for fake skills. */
  role: string;
  /** The CV, to check a named technology is really the candidate's. */
  cv: string;
  /** True when the listing actually described the job. */
  hasListingDetails: boolean;
  /**
   * The employer, when the listing named one.
   *
   * Passed through to the claim check so "contribute to Figma's success" is not read as a claim
   * to know Figma — several products are also company names, and writing to one of them is the single
   * place a product name carries no claim at all.
   */
  company?: string;
  /** Total years of experience, for a CV that does not state a figure. */
  years?: number;
}

/** Admiring your own CV. */
const SELF_ADMIRATION = new RegExp(
  [
    "impressed by my",
    "excited about my (?:own )?(?:work|experience|background|role|expertise)",
    "proud of my (?:own )?",
    "my impressive",
  ].join("|"),
  "i",
);

/**
 * The phrasings that attach a skill to the candidate: "my expertise in X",
 * "experience with X". Anything named after one has to be in the CV.
 *
 * Only the trigger is matched, and the words after it are read separately rather
 * than captured. A capturing version consumed the rest of the sentence, so
 * "my background in full stack development and expertise with Odoo" matched once
 * on "background in ..." and never reached the Odoo claim — and cutting the
 * capture at a fixed length reported "Odo" for text that said "Odoo".
 */
const SKILL_TRIGGER =
  /\b(?:expertise|experience|proficiency|background|skills?|competence|knowledge)\s+(?:in|with|of)\s+/gi;

/** How far past the trigger a tool name can reasonably sit. */
const SKILL_WINDOW = 46;

const IGNORED_WORDS = new Set([
  "and", "the", "a", "an", "of", "for", "with", "in", "to", "both", "as", "on",
  "leading", "building", "developing", "designing", "delivering", "managing",
  "working", "using", "team", "teams", "project", "projects", "role", "roles",
  "development", "developer", "engineering", "engineer", "software", "web",
  "applications", "application", "systems", "system", "solutions", "solution",
  "technologies", "technology", "tools", "stack", "full", "end", "front", "back",
  "frontend", "backend", "cross", "functional", "agile", "scalable", "complex",
  "modern", "clean", "code", "data", "api", "apis", "this", "that", "these",
  "your", "our", "their", "its", "my", "me", "i", "years", "year", "experience",
]);

/** Sentence punctuation is not part of a product name. */
function trimWord(word: string): string {
  return word.replace(/^[("']+/, "").replace(/[.,;:!?)"']+$/, "");
}

/**
 * A capitalised or symbol-bearing token is a product or language name; an
 * ordinary lowercase word is prose. Only the former is worth checking against
 * the CV, so "my experience in leading teams" does not trip on "leading".
 *
 * The punctuation has to come off first: with it attached, "extensive." matched
 * the same rule as "React.js" and every sentence-final word looked like a tool.
 */
function looksLikeTechnology(word: string): boolean {
  if (word.length < 2) return false;
  if (/[.+#]/.test(word)) return true; // React.js, .NET, C++, C#
  return /^[A-Z]/.test(word) && !/^(?:I|The|A|An|My|And|In|With|For|On|At|To)$/.test(word);
}

/**
 * Both sides are stripped to letters and digits before comparing. Stripping only
 * the word turned "React.js" into "reactjs", which the CV's "React.js" does not
 * contain — so a tool the candidate uses daily read as invented.
 */
const alphanumeric = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

function cvMentions(cv: string, word: string): boolean {
  const bare = alphanumeric(word);
  if (bare.length < 2) return true;
  return alphanumeric(cv).includes(bare);
}

/**
 * Returns the first writing fault, phrased for the retry, or undefined when the
 * letter is clean.
 */
export function findWritingFault(
  context: WritingContext,
  ...texts: Array<string | undefined>
): string | undefined {
  for (const text of texts) {
    if (!text) continue;

    const admiring = text.match(SELF_ADMIRATION);
    if (admiring) {
      return `it admires the candidate's own work (${JSON.stringify(admiring[0])})`;
    }

    // A technology the letter claims but the CV never mentions. The role title is
    // where these come from: an "Odoo Developer" opening produced "my expertise
    // with Odoo" from a CV that has never touched Odoo.
    for (const match of text.matchAll(SKILL_TRIGGER)) {
      const start = (match.index ?? 0) + match[0].length;
      // Stop at the end of the clause: a tool named after a comma or full stop is
      // no longer the object of "experience with".
      const window = text.slice(start, start + SKILL_WINDOW).split(/[.;:!?]/)[0] ?? "";
      for (const raw of window.split(/[\s,/&]+/)) {
        const word = trimWord(raw);
        if (word === "" || IGNORED_WORDS.has(word.toLowerCase())) continue;
        if (!looksLikeTechnology(word)) continue;
        if (cvMentions(context.cv, word)) continue;
        return (
          `it claims experience with ${JSON.stringify(word)}, which is not in the CV — ` +
          `name only tools the CV lists`
        );
      }
    }
  }
  return undefined;
}

/**
 * The prompt lines that head these faults off. Cheaper than a retry, and the
 * wording is deliberately positive where it can be: a model told only what not to
 * write tends to write it.
 */
export function writingRules(_context: WritingContext): string {
  // Exactly one line. Four lines of rules here made a 3B model start leaving
  // "[Your Name]" placeholders: its instruction-following budget is finite, and
  // spending it on style costs correctness. Everything that can be repaired after
  // the fact lives in polish.ts instead, so only these two need saying.
  return (
    "Name only tools that appear in the CV — if the role wants something the candidate has never " +
    "used, describe the nearest real experience instead of naming the tool. Never say the " +
    "candidate is impressed or excited by their own work."
  );
}
