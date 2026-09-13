/**
 * Whether a role is in the candidate's field at all.
 *
 * Of the first 40 applications this app sent, 13 went to housekeeping, nursing, data entry and
 * laboratory roles — from a React and Node CV. That is what this file exists to stop, and it is
 * the single most damaging thing the app can get wrong: a model asked to write those letters
 * will not lie about the work history, but it will reach. One local-model draft argued that
 * Terraform could "automate cleaning schedules". That letter hurts the person sending it.
 *
 * The test is deliberately conservative — flag only when the curated role keywords AND the CV
 * text both have nothing to say about the role — so a real but unusually-worded match is not
 * dismissed. A false hold-back costs one click to override; a false clear costs a reputation.
 *
 * Pure, and takes the CV as an argument: the previous version loaded "the profile", which is
 * how the public board came to judge a visitor's fit against the owner's CV.
 */

import { pickSnippet, type LetterJob, type Snippet } from "./letter.js";

const STOPWORDS = new Set([
  "and", "or", "the", "a", "an", "of", "for", "with", "in", "at", "to", "on",
  "senior", "junior", "lead", "chief", "head", "assistant", "associate", "multiple",
  "remote", "level", "l1", "l2", "l3", "i", "ii", "iii", "manager", "executive",
  "officer", "specialist", "expert", "position", "positions", "role", "roles",
  "vacancy", "vacancies", "opening", "openings", "support", "sales",

  /**
   * Ordinary English, which distinguishes nothing.
   *
   * These matter because scoring runs over a listing's whole description, not just its title.
   * "that" is not in any title, so it never mattered to the gate — but it appeared in one
   * listing's excerpt and in the CV, scored a full point, and pushed "Analytics Engineer" above
   * "Senior Data Engineer" for a CV whose own headline is Senior Data Engineer. Measured: 3.4
   * against 2.8, decided by the word "that".
   *
   * The weighting in cvVocabulary cannot save this on its own. It discounts words that are
   * *frequent in the CV*, and a function word appearing once in a short CV looks as
   * characteristic as a named technology.
   */
  "that", "this", "these", "those", "which", "who", "whom", "what", "when", "where", "why", "how",
  "are", "was", "were", "been", "being", "has", "have", "had", "will", "would", "can", "could",
  "should", "may", "might", "must", "shall", "does", "did", "done", "get", "got",
  "you", "your", "yours", "our", "ours", "their", "them", "they", "its", "his", "her", "hers",
  "from", "into", "onto", "over", "under", "about", "across", "through", "between", "within",
  "than", "then", "also", "such", "some", "any", "all", "both", "each", "every", "other",
  "more", "most", "much", "many", "very", "well", "just", "only", "even", "still", "already",
  "not", "but", "however", "because", "while", "after", "before", "during", "since", "until",
  "here", "there", "out", "off", "up", "down", "new", "good", "great", "best", "make", "made",
  "work", "working", "works", "team", "teams", "company", "join", "looking", "seeking", "hiring",
  "years", "year", "experience", "skills", "strong", "excellent", "ability", "knowledge",
  "responsibilities", "requirements", "qualifications", "preferred", "plus", "bonus",
]);

/**
 * Strong signals: a title containing one of these is unambiguously technical.
 */
const STRONG_TECH =
  /\b(developer|programmer|software|engineer|engineering|devops|sre|sysadmin|architect|dba|full[- ]?stack|frontend|front[- ]end|backend|back[- ]end|react|angular|vue|node|nodejs|javascript|typescript|python|java|php|laravel|dotnet|\.net|golang|rust|kubernetes|docker|terraform|aws|azure|gcp|mulesoft|odoo|zoho|sap|salesforce|calypso|mainframe|rpa|etl|qa|sdet|penetration|cto|cio|webmaster)\b|\b(?:system|systems|network|database|linux|windows)\s+admin(?:istrator)?\b/i;

/**
 * Weak signals: real in technical titles but equally common in clerical ones — "IT Admin /
 * Office Secretary", "Data Entry Operator" and "Laboratory Technical Assistant" all matched
 * the old single list and were wrongly cleared. A weak word on its own is not enough.
 */
const WEAK_TECH =
  /\b(it|ict|tech|technical|technology|technologist|system|systems|data|analytics|cloud|web|network|security|cyber|infosec|support|admin|digital|ai|ml|automation|test)\b/i;

/**
 * Words that corroborate nothing, even though they are not weak *technical* words.
 *
 * The rule below lets a weak technical word clear a role when one other CV word backs it up. "Data
 * Labeling Specialists" cleared that way against a React CV: `data` is weak, and the corroborating
 * word was `specialists` — which appears in the CV and says nothing whatever about the work.
 *
 * Same failure as the circular one WEAK_TECH already guards against, one step out: the corroboration
 * has to carry information, and a job-title noun does not.
 */
const SAYS_NOTHING =
  /^(?:specialist|specialists|associate|associates|assistant|executive|officer|coordinator|representative|agent|operator|professional|expert|consultant|senior|junior|lead|staff|principal|head|manager|intern|trainee|team|member|role|position|full|part|time|remote|hybrid|onsite)$/i;

/**
 * Titles that name a different job, whatever words they happen to share with the CV.
 *
 * This exists because of a specific failure, found by rendering the real feed: **four "Business
 * Development Representative" openings ranked 8.7** against a React/Node CV — near the top of the
 * list, above genuine matches. Nothing was wrong with the arithmetic. The rule below is "two CV words
 * must line up", and a developer's CV contains both *development* (software development) and
 * *business* (business logic), so a sales role cleared itself on the strength of the candidate's own
 * vocabulary.
 *
 * No amount of word-overlap tuning fixes that, because the overlap is real. What is false is the
 * inference. So these titles are held back on the strength of the title, and overlap does not get a
 * vote.
 *
 * The `STRONG_TECH` check still runs first and still wins, which is what keeps the honest cases
 * working: "Senior Sales Engineer" is an engineering job, and multi-role postings — "SWE, Tech Lead,
 * Agent Engineer, Product Manager" — are perfectly applicable. Measured against the live feed, that
 * ordering is the difference between holding back 6 roles and wrongly holding back 13.
 */
const OUT_OF_FIELD =
  /\b(?:business development|bizdev|sales development|account executive|account manager|sales representative|sales manager|inside sales|outside sales|territory manager|business development representative|marketing|brand|copywriter|graphic design\w*|illustrator|motion design\w*|interior design\w*|fashion design\w*|content writer|social media|seo specialist|recruiter|talent acquisition|customer success|customer support representative|call cent(?:er|re)|telecaller|telesales|receptionist|secretary|office assistant|data entry|data label\w*|data annotat\w*|annotator|transcriber|transcription|moderator|content moderation|accountant|bookkeep\w*|auditor|paralegal|nurse|nursing|physician|therapist|teacher|tutor|lecturer|driver|delivery|warehouse|housekeep\w*|janitor|security guard|chef|cook|waiter|barista|cashier|storekeeper|tailor|welder|electrician|plumber|carpenter|mason|labour|labor)\b/i;

function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z][a-z+#.]{1,}/g) ?? []).filter(
    (word) => word.length > 2 && !STOPWORDS.has(word),
  );
}

export interface Fit {
  /** True when this role appears to be outside the candidate's field entirely. */
  likelyMismatch: boolean;
  /** Role words that also appear in the CV — the evidence, shown so the call is auditable. */
  overlap: string[];
  /** Which snippet domain matched, or "default" when none did. */
  domain: string;
}

/**
 * The in-field gate.
 *
 * `snippets` is optional. Passing them adds a second way for a role to clear — a curated
 * domain match — which is how "Odoo Developer" and "SOC Specialist" pass. Without them the
 * decision rests on the CV alone, which is stricter, never looser.
 */
export function assessFit(job: LetterJob, cv: string, snippets: Snippet[] = []): Fit {
  const domain = pickSnippet(job, snippets)?.name ?? "default";
  const cvWords = new Set(tokenize(cv));
  const roleWords = [...new Set(tokenize(job.role))];
  const overlap = roleWords.filter((word) => cvWords.has(word));

  /**
   * A strong technical word clears the role outright. Otherwise two CV words must line up, or
   * a weak technical word must be corroborated by at least one CV word — one common word alone
   * matches by accident ("Call Center Agent" hit this CV only through its "on-call rotation").
   *
   * The corroborating word must not be the weak word itself, or the test is circular: "Data
   * Entry Operator" matched WEAK_TECH on "data", then found "data" in the CV, and cleared a
   * clerical role on its own say-so.
   */
  const substantive = overlap.filter((word) => !WEAK_TECH.test(word) && !SAYS_NOTHING.test(word));

  /**
   * Strong first, then the named-a-different-job check, then overlap.
   *
   * The order is the whole design. Strong wins so that "Sales Engineer" and a posting listing five
   * roles including "Software Engineer" stay applicable. Only with no strong signal does the title
   * get to rule the role out, and only then does word overlap get its say — which is the step that
   * had been clearing sales roles on the words "business" and "development".
   */
  const strong = STRONG_TECH.test(job.role);
  const namesAnotherJob = !strong && OUT_OF_FIELD.test(job.role);

  const looksRelated =
    strong ||
    (!namesAnotherJob &&
      (substantive.length >= 2 || (WEAK_TECH.test(job.role) && substantive.length >= 1)));

  /**
   * A curated domain match cannot rescue a role whose title names another job either — otherwise a
   * "Marketing Manager" posting mentioning React in its blurb picks up the frontend snippet and
   * clears on it, which is the same mistake arriving by a different route.
   */
  return { likelyMismatch: namesAnotherJob || (domain === "default" && !looksRelated), overlap, domain };
}

/* ─────────────────────────────── ordering ─────────────────────────────── */

/**
 * How well an in-field role fits, for ordering the list. A separate question from the gate
 * above, and worth keeping separate: the gate answers "may this be applied to at all", this
 * answers "which of the ones that may should be looked at first". Conflating them once meant
 * a perfect match ranked below a mediocre one because its title was shorter.
 */
export interface Ranked<T> {
  item: T;
  score: number;
  /** The words that earned the score, most distinctive first. */
  matched: string[];
}

/**
 * Words that mean something in this CV, weighted by how rare they are in it.
 *
 * "developer" appears in almost every technical CV and so distinguishes nothing; "terraform"
 * appears in few and distinguishes a lot. Without the weighting, "Business Developer" and
 * "Real Estate Developer" ranked as strong matches for a full-stack CV on the word
 * "developer" alone — the exact class of mistake that sent 13 wrong applications.
 */
export function cvVocabulary(cv: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const word of tokenize(withoutUrls(cv))) counts.set(word, (counts.get(word) ?? 0) + 1);

  const weights = new Map<string, number>();
  for (const [word, count] of counts) {
    // Diminishing rather than linear: a skill listed five times is not five times as
    // characteristic as one listed once, but it is more characteristic than a passing mention.
    weights.set(word, 1 / Math.sqrt(count));
  }
  return weights;
}

/** Scores one opening against the vocabulary. Text is role plus whatever the listing said. */
/**
 * Strips the parts of a listing that are addresses rather than words.
 *
 * Every saved job carries "via <Source>: <url>" in its notes, and every CV carries a LinkedIn and a
 * GitHub link — so "https" appeared in both and scored on all 207 openings, worth 0.71 each. It put
 * a floor under every job, ranked the ones with nothing else in common exactly level, and listed
 * itself as the matching evidence. Domain words like "greenhouse" and "ycombinator" do the same on a
 * smaller scale.
 */
function withoutUrls(text: string): string {
  return text.replace(/https?:\/\/\S+/gi, " ").replace(/\bwww\.\S+/gi, " ");
}

export function scoreAgainstCv(text: string, vocabulary: Map<string, number>): Ranked<null> {
  const seen = new Set<string>();
  let score = 0;
  const matched: Array<{ word: string; weight: number }> = [];

  for (const word of tokenize(withoutUrls(text))) {
    if (seen.has(word)) continue;
    seen.add(word);
    const weight = vocabulary.get(word);
    if (weight === undefined) continue;
    score += weight;
    matched.push({ word, weight });
  }

  matched.sort((a, b) => b.weight - a.weight);
  return { item: null, score, matched: matched.slice(0, 6).map((m) => m.word) };
}

/**
 * Openings ordered by fit, most promising first. Mismatched roles are not removed here —
 * that is the caller's decision to make visibly, and silently dropping them is how a user
 * stops trusting the list.
 */
export function rankByFit<T extends LetterJob>(
  jobs: T[],
  cv: string,
  snippets: Snippet[] = [],
): Array<Ranked<T> & { fit: Fit }> {
  const vocabulary = cvVocabulary(cv);
  return jobs
    .map((job) => {
      /**
       * The title carries more than the description does.
       *
       * Scoring them as one block let a "Communities Partner Development Manager" rank fourth out of
       * 207 for a full-stack CV, on "platforms", "development" and "search" from its blurb. What a
       * posting is called is the strongest thing known about it, so it is weighted accordingly and
       * the description is left to break ties.
       */
      const title = scoreAgainstCv(job.role, vocabulary);
      const blurb = scoreAgainstCv(job.notes ?? "", vocabulary);
      const matched = [...new Set([...title.matched, ...blurb.matched])].slice(0, 6);
      return {
        item: job,
        score: title.score * 2 + blurb.score * 0.5,
        matched,
        fit: assessFit(job, cv, snippets),
      };
    })
    .sort((a, b) => {
      // In-field first, then by score. A mismatched role never outranks a matching one, no
      // matter how many words its description happens to share.
      if (a.fit.likelyMismatch !== b.fit.likelyMismatch) return a.fit.likelyMismatch ? 1 : -1;
      return b.score - a.score;
    });
}
