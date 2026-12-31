/**
 * Guards against letters claiming things the profile does not support.
 *
 * The model fills gaps confidently. With profile/answers.md holding nothing but
 * empty labels, real applications went out saying "I am available to start as
 * soon as possible and am willing to relocate" — commitments about a notice
 * period and about moving country that the candidate never made, to recruiters
 * who may hold them to it. 10 of 11 drafts on disk did it.
 *
 * So the check is driven by that file: each topic it asks about is a topic the
 * letters may only discuss once there is an answer. Anything the CV states —
 * "4+ years of experience", the employers, the tools — is quoting, not
 * inventing, and is not checked here.
 */

/**
 * The answered facts from profile/answers.md: bulleted lines carrying both a
 * label and a value. A blank label is not an answer, and the file's own
 * instruction comment is not a fact — an earlier draft wove the instructions
 * themselves into a letter.
 *
 * This is the single definition of "answered", shared by the prompt builders,
 * the template fallback and the claim check, so they cannot disagree about what
 * the candidate has actually stated.
 */
export function answeredFacts(answers: string): string[] {
  return answers
    .replace(/<!--[\s\S]*?-->/g, "")
    .split("\n")
    .filter((line) => /^\s*[-*•]\s+/.test(line))
    .map((line) => line.replace(/^\s*[-*•]\s+/, "").trim())
    .filter((line) => /^[^:]{1,60}:\s*\S/.test(line));
}

export function hasAvailabilityFacts(answers: string): boolean {
  return answeredFacts(answers).length > 0;
}

/**
 * One topic the letters must not raise unprompted.
 *
 * `claim` matches the commitment, not the subject: "available to discuss the
 * role at your convenience" is the template's own safe wording and must pass,
 * while "available to start" must not. `label` matches the answers.md line that
 * licenses it.
 */
interface Topic {
  name: string;
  claim: RegExp;
  label: RegExp;
}

const TOPICS: Topic[] = [
  {
    name: "a start date or notice period",
    claim: new RegExp(
      [
        "available (?:to|for) (?:an? )?(?:start|starting|early start|immediate|join|joining|begin)",
        "available (?:immediately|right away|from|at once)",
        "(?:can|could|able to|ready to|happy to|willing to) (?:start|join|begin)",
        "immediate (?:joiner|joining|start|availability)",
        "(?:serving|on) (?:my )?notice(?: period)?",
        "notice period",
        "start (?:date|immediately|as soon as)",
        "as soon as possible",
      ].join("|"),
      "i",
    ),
    label: /notice|start|availab/i,
  },
  {
    name: "willingness to relocate",
    claim: new RegExp(
      [
        "(?:willing|happy|ready|prepared|open|keen) to relocat",
        "(?:can|could|would) relocat",
        "relocating to",
        "relocation to",
        "(?:willing|happy|ready|prepared|open) to move to",
      ].join("|"),
      "i",
    ),
    label: /relocat|reloc|move|uae|dubai/i,
  },
  {
    name: "visa or work-authorisation status",
    claim: new RegExp(
      [
        "(?:hold|have|holding|possess|carry) (?:a |an |valid )?(?:[a-z ]{0,20})?(?:visa|work permit|residence permit|iqama|residency)",
        "(?:do not|don't) (?:require|need) (?:a )?(?:visa|sponsorship|work permit)",
        "(?:visa|sponsorship|work permit)[- ]ready",
        "eligible to work",
        "authoris(?:ed|ation) to work",
        "authoriz(?:ed|ation) to work",
        "work authoris|work authoriz",
      ].join("|"),
      "i",
    ),
    label: /visa|work permit|authoris|authoriz|sponsor|residen/i,
  },
  {
    name: "a salary expectation",
    claim: new RegExp(
      [
        "salary expectation",
        "expected salary",
        "expecting (?:AED|a salary|around)",
        "salary of (?:AED|[\\d,]+)",
        "AED\\s?[\\d,]{3,}",
        "(?:seeking|looking for) (?:a )?(?:salary|package|compensation)",
      ].join("|"),
      "i",
    ),
    label: /salary|compensation|package|expectation|remunerat/i,
  },
  {
    // Agreeing to a figure is the candidate's call, whatever answers.md says about salary.
    name: "acceptance of a quoted pay figure",
    claim:
      /\b(?:comfortable|happy|fine|okay|agreeable|satisfied) with\b[^!?]*(?:compensation|salary|pay\b|package|\brate\b)|(?:USD|EUR|GBP|INR|[$€£₹])\s?\d[\d,.]*\s?(?:k\b)?\s*(?:\/|per )\s*(?:month|year|hour|annum)/i,
    label: /(?!)/,
  },
];

/** Sentence-splitting good enough to quote the offending claim back. */
/**
 * Named apart from `polish.ts`'s `sentences` because they are not the same function.
 *
 * This one collapses whitespace first and splits on terminators; polish.ts keeps the whitespace and
 * handles a closing quote or bracket after the full stop. Both are correct for their own callers, and
 * the difference matters — `npm run bundle:functions` refused to flatten the send function while they
 * shared a name, because inlining would have made one silently shadow the other.
 */
export function claimSentences(text: string): string[] {
  // A full stop ends a sentence only before a space: "React.js" must not cut a claim in half.
  return text.replace(/\s+/g, " ").match(/(?:[^.!?]|[.!?](?=[^\s.!?]))+[.!?]*/g) ?? [text];
}

/** The same, but a greeting, a list item or a sign-off never runs into the sentence beside it. */
export function letterSentences(letter: string): string[] {
  return letter
    .split(/\n\s*\n|\n(?=\s*[-*•])/)
    .filter((paragraph) => paragraph.trim())
    .flatMap(claimSentences);
}

export interface UnsupportedClaim {
  /** The topic that was not licensed, for the error message. */
  topic: string;
  /** The offending sentence, so the user can see exactly what was written. */
  sentence: string;
}

/** Every claim in the text that the answers do not license. */
export function findUnsupportedClaims(
  answers: string,
  ...texts: Array<string | undefined>
): UnsupportedClaim[] {
  const facts = answeredFacts(answers);
  const licensed = (topic: Topic) =>
    facts.some((fact) => topic.label.test(fact.split(":")[0] ?? ""));

  const found: UnsupportedClaim[] = [];
  for (const text of texts) {
    if (!text) continue;
    for (const sentence of claimSentences(text)) {
      for (const topic of TOPICS) {
        if (licensed(topic)) continue;
        if (!topic.claim.test(sentence)) continue;
        if (found.some((f) => f.topic === topic.name)) continue;
        found.push({ topic: topic.name, sentence: sentence.trim() });
      }
    }
  }
  return found;
}

const NUMBER_WORDS: Record<string, string> = {
  one: "1", two: "2", three: "3", four: "4", five: "5",
  six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
};

/**
 * A stated years-of-experience figure that disagrees with the CV.
 *
 * This catches the drift that changing cv.md creates: nine drafts on disk said
 * "four years" after the CV had been updated to 7+, and nothing would have
 * stopped them going out alongside a CV saying otherwise. It also catches the
 * model rounding up on its own.
 *
 * Only claims about the candidate's own experience count — the phrasing has to
 * pair a number with the word "experience".
 */
export function findExperienceMismatch(
  cv: string,
  ...texts: Array<string | undefined>
): string | undefined {
  const stated = cv.match(/(\d{1,2})\+?\s*years?\s+of\s+experience/i)?.[1];
  if (!stated) return undefined;

  const CLAIM =
    /\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s*\+?\s*years?['’]?\s*(?:of\s+)?(?:[a-z-]+\s+){0,2}experience\b/gi;

  for (const text of texts) {
    if (!text) continue;
    for (const hit of text.matchAll(CLAIM)) {
      const raw = hit[1]!.toLowerCase();
      const value = NUMBER_WORDS[raw] ?? raw;
      if (value !== stated) {
        return (
          `${hit[0].trim()}, but profile/cv.md says ${stated}+ years — ` +
          `redraft, or change the CV if the figure moved`
        );
      }
    }
  }
  return undefined;
}

/** The first unsupported claim as a ready-to-print string, or undefined. */
export function findUnsupportedClaim(
  answers: string,
  ...texts: Array<string | undefined>
): string | undefined {
  const first = findUnsupportedClaims(answers, ...texts)[0];
  return first ? `${first.topic} — "${first.sentence}"` : undefined;
}

/**
 * The same constraint, compressed for the *user* turn.
 *
 * Measurement on this project keeps showing the same thing: a constraint in the
 * user turn is obeyed where the identical rule buried in a long system prompt is
 * not. With the rule only in the system prompt, every one of nine redrafts
 * claimed a start date on the first attempt and had to be regenerated — 27s per
 * draft instead of 13s.
 */
export function unknownTopicsInstruction(answers: string): string | undefined {
  const facts = answeredFacts(answers);
  const unknown = TOPICS.filter(
    (topic) => !facts.some((fact) => topic.label.test(fact.split(":")[0] ?? "")),
  );
  if (unknown.length === 0) return undefined;
  const topics = [
    unknown.some((t) => t.name.includes("start")) ? "when you can start, notice periods" : "",
    unknown.some((t) => t.name.includes("relocate")) ? "relocation or moving" : "",
    unknown.some((t) => t.name.includes("visa")) ? "visas or work permits" : "",
    unknown.some((t) => t.name.includes("salary")) ? "salary" : "",
  ].filter(Boolean);
  return `Say NOTHING about ${topics.join(", ")} — those facts are unknown, and guessing them is worse than omitting them.`;
}

/**
 * The instruction that keeps these claims out of the draft in the first place.
 * Rejecting after generation costs a whole retry, so say it up front too. Only
 * the unanswered topics are named, so a filled-in answers.md widens what the
 * letters may say without any code change.
 */
export function unknownTopicsRule(answers: string): string | undefined {
  const facts = answeredFacts(answers);
  const unknown = TOPICS.filter(
    (topic) => !facts.some((fact) => topic.label.test(fact.split(":")[0] ?? "")),
  );
  if (unknown.length === 0) return undefined;
  return (
    `- These facts about the candidate are NOT known: ${unknown.map((t) => t.name).join("; ")}. ` +
    "Never state, imply or estimate any of them. Do not mention start dates, notice periods, " +
    "relocation, visa status or salary at all — not even to say they are flexible."
  );
}

/* ─────────────────── a technology the CV does not mention ─────────────────── */

import { KNOWN_SKILLS } from "./enhance.js";
import { jobSkillsIn, specialistMentions } from "./match.js";

/**
 * The most serious thing a letter can get wrong, and the one this file did not check.
 *
 * The four topics above are about *facts a person has not stated* — a notice period, a visa status.
 * This is about a skill they do not have. A real draft, to a real employer, said:
 *
 *     "This experience is directly relevant to your role as it involves integrating Rust with React."
 *
 * The CV mentions Rust exactly zero times. That sentence is not a weak letter, it is a claim its
 * author cannot defend in an interview — and nothing in the app caught it, because `findUnsupportedClaims`
 * only ever looked at the four standing answers.
 *
 * ── Naming a job is not claiming a skill ──────────────────────────────────────
 *
 * The same letter opens "I am applying for the Sr Full-Stack Engineer (Rust + React) role", which is
 * correct and must not be flagged: it quotes the advert. So the technology alone is not the signal —
 * the signal is a technology the CV lacks appearing inside a *first-person claim about ability*.
 */
const CLAIMS_ABILITY = [
  /\bmy (?:experience|expertise|background|work|skills?|proficiency|knowledge)\b/i,
  /\bI (?:have|had|bring|possess|offer)\b/i,
  /\bI(?:'ve| have) (?:worked|built|used|developed|delivered|shipped|led)\b/i,
  /\b(?:proficient|experienced|skilled|versed|fluent|comfortable|familiar)\s+(?:in|with)\b/i,
  /\bhands[- ]on\b/i,
  /\b(?:comfortable|familiar)\s+(?:working\s+)?(?:in|with)\b|\bfamiliarity with\b/i,
  /\bit involves\b|\bthis involves\b|\bas it involves\b/i,
  /\bexpertise in\b|\bbackground in\b/i,
  /**
   * The technology in adjective position: "my C++ experience", "my Go background", "my Rust skills".
   *
   * The first pattern above looks for "my experience" as adjacent words, so it misses every sentence
   * that puts the tool between them — which is the most natural way to write the claim. Found by
   * deliberately trying to slip one past the checker: "My C++ experience is transferable to your team"
   * passed, and it is a plain claim to know C++.
   */
  /\bmy\s+[\w+#.-]{1,24}\s+(?:experience|expertise|background|skills?|knowledge|proficiency)\b/i,
];

/**
 * Sentences that are quoting the advert rather than making a claim.
 *
 * Checked first, because "I am applying for the X role" also matches `I am` in some phrasings and a
 * letter that flags its own opening line is a letter nobody will trust the warnings on.
 */
const QUOTING_THE_ROLE = [
  /\bapplying for\b/i,
  /\byour (?:advert|advertisement|listing|posting|opening|vacancy)\b/i,
  /\bthe (?:role|position|opening|vacancy) (?:of|is|involves|calls for|asks for|requires)\b/i,
  /\byou (?:are looking for|need|want|require|mention|list)\b/i,
];

export interface FabricatedSkill {
  /** The technology named in the letter and absent from the CV. */
  skill: string;
  /** The same, as the letter spells it. */
  written: string;
  /** The sentence it appeared in, so the user can see exactly what was written. */
  sentence: string;
}

/**
 * Technologies a letter claims that the CV does not mention.
 *
 * Deliberately conservative in one direction only: a false positive costs the user a glance at a
 * sentence that turns out to be fine, and a false negative is a fabricated claim in somebody's
 * inbox. When the two are that unequal, the check leans towards flagging.
 */
/**
 * Hyphens, spaces and dots between words are noise when comparing a skill to a CV.
 *
 * Measured on 206 real drafts: the CV says "micro frontends" and the letters say
 * "micro-frontends", so nine of fourteen flags were the same skill spelled differently. A checker
 * that cries wolf nine times out of fourteen gets ignored — and what it was hiding was a letter
 * claiming Go experience to Stripe.
 *
 * Collapsed rather than stripped, so "micro frontends" and "microfrontends" both normalise to
 * "microfrontends" while "microservices" stays a different word.
 */
function normaliseForComparison(text: string): string {
  return text.toLowerCase().replace(/[\s._\u2010-\u2015-]+/g, "");
}

/**
 * Sentences that name a technology while saying it is *not* the candidate's.
 *
 * "While this was in JavaScript, my background in full-stack development provides a strong foundation
 * that can be applied to a C++ environment" is an honest sentence. It concedes the gap in its first
 * clause. Flagging it was wrong twice over: it is not a fabrication, and at draft time the rejection
 * makes the model rewrite an honest letter into another honest letter, over and over, until the retries
 * run out — which is why a redraft of 182 jobs crawled.
 *
 * Deliberately narrow. It matches a sentence that *admits* the technology is elsewhere, not any
 * sentence containing transfer language: "my C++ experience is transferable to your team" still gets
 * flagged, because nothing in it concedes anything.
 */
const CONCEDES_THE_GAP = [
  /\bwhile (?:this|that|it|these) (?:was|were|is|are)\b/i,
  /\balthough (?:this|that|it|my)\b/i,
  /\b(?:this|that) (?:was|is) (?:in|with|using)\b/i,
  /\bnew to\b/i,
  /\bhave not (?:yet )?(?:worked|used)\b/i,
  /\bno (?:direct |hands-on |commercial )?experience (?:in|with|of)\b/i,
  /\boutside (?:of )?my\b/i,
];

/**
 * Header lines are labels, not prose.
 *
 * `email.txt` starts with `To:` and `Subject:`, and a subject quotes the job title — so "Subject: US
 * LBM Cybersecurity Engineer – Azure DevSecOps" was read as claiming Azure. The role title is the one
 * string in a letter that is guaranteed not to be a claim about the writer.
 */
const HEADER_LINE = /^\s*(?:to|from|subject|cc|bcc|reply-to|attachments?|date)\s*:/i;

/** Wanting, not having: "I would love to work with Go", "keen to learn Rust". */
const WANTS =
  /\b(?:learn(?:ing)?|(?:would|'d|to) (?:love|like)|love to|excited|eager|keen|interested|interest in|look(?:ing)? forward|hope|curious|drawn|admire|impressed|appl(?:y|ying))\b/i;

/** "I have not used Go", "not Rails", "without iOS experience". "Not only React" is still a claim. */
const DENIES = /(?:\b(?:not(?! only)|never|without|no|nor|neither)\b|n['’]t\b)[^,;:]*$/i;

/** "your focus on …", "your need for …": what follows is the employer's. */
const THE_EMPLOYERS = /\byour\s+(?:[\w-]+\s+){0,2}(?:on|in|of|with|for)\s+$/i;

/** "Built…", "Led…", "Reduced…": a sentence with no "I" that is still about the writer. */
const OPENS_WITH_A_DEED = /^\W*(?:[A-Z][a-z]+ed|Led|Built|Wrote|Ran|Grew|Cut|Drove|Made)\b/;

/**
 * Whether the words at `index` are said about the writer.
 *
 * The nearest pronoun before them decides. "I built services in Rust, which your team needs" is a claim;
 * "I saw that you use Kubernetes" and "with your focus on Rust, I bring…" are about the employer.
 */
export function saidOfWriter(sentence: string, index: number): boolean {
  const before = sentence.slice(0, index);
  const mine = Math.max(...[...before.matchAll(/\b(?:I|my|me|mine)\b/gi)].map((m) => m.index), -1);
  const yours = Math.max(...[...before.matchAll(/\b(?:you|your|yours|the (?:role|position|post|company|team))\b/gi)].map((m) => m.index), -1);
  if (yours > mine || DENIES.test(before)) return false;
  if (mine === -1) return OPENS_WITH_A_DEED.test(sentence) || /\b(?:I|I've) (?:use|have used|know|work with)\b/.test(sentence.slice(index));
  return !WANTS.test(before.slice(mine));
}

/** Skill names that are also ordinary words. They count only when written as a name: "Go", not "go". */
const ORDINARY_WORDS = new Set([
  "go", "rest", "express", "solid", "less", "bun", "spark", "swift", "dart", "helm", "flask", "expo", "node", "react",
  "sentry", "graphite", "apache", "spring", "ruby", "rust", "rails", "accessibility", "agile", "lambda", "looker", "vue",
]);

export function findFabricatedSkills(letter: string, cv: string, company?: string): FabricatedSkill[] {
  const body = letter
    .split("\n")
    .filter((line) => !HEADER_LINE.test(line))
    .join("\n");
  const cvText = cv.toLowerCase();
  const cvTight = normaliseForComparison(cv);
  const cvSkills = jobSkillsIn(cv);
  const found: FabricatedSkill[] = [];
  const seen = new Set<string>();

  /**
   * The employer's own name is not a skill claim.
   *
   * "I would be delighted to contribute to Figma's success" was flagged as claiming Figma, and the
   * same for GitLab — both are in KNOWN_SKILLS because both are also products. Naming the company
   * you are writing to is the one place a product name carries no claim at all.
   */
  const employer = company ? normaliseForComparison(company) : "";

  for (const sentence of letterSentences(body)) {
    if (QUOTING_THE_ROLE.some((pattern) => pattern.test(sentence))) continue;
    if (CONCEDES_THE_GAP.some((pattern) => pattern.test(sentence))) continue;
    const claimsAbility = CLAIMS_ABILITY.some((pattern) => pattern.test(sentence));

    const add = (skill: string, written: string) => {
      if (seen.has(skill)) return;
      seen.add(skill);
      found.push({ skill, written, sentence: sentence.trim() });
    };

    for (const mention of specialistMentions(sentence)) {
      if (cvSkills.has(mention.name) || (employer && employer.includes(normaliseForComparison(mention.name)))) continue;
      const before = sentence.slice(0, mention.index);
      if (DENIES.test(before) || THE_EMPLOYERS.test(before)) continue;
      if (claimsAbility || saidOfWriter(sentence, mention.index)) add(mention.name.toLowerCase(), mention.written);
    }

    for (const skill of KNOWN_SKILLS) {
      if (seen.has(skill)) continue;

      const tight = normaliseForComparison(skill);
      if (employer && (tight === employer || employer.includes(tight))) continue;

      /**
       * Whole words, or short names match inside longer ones — "go" inside "going", "ai" inside
       * "retail". Both of those have caused a wrong match elsewhere in this codebase. A full stop is
       * part of a name only when more follows it: "Next.js", but "…in Rust and Kubernetes."
       */
      const escaped = skill.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const boundary = new RegExp(`(?<![a-z0-9+#.])${escaped}(?![a-z0-9+#]|\\.[a-z0-9])`, "gi");
      const uses = [...sentence.matchAll(boundary)].filter((hit) => {
        if (ORDINARY_WORDS.has(skill) && !(/^[A-Z]/.test(hit[0]) && hit.index > 0)) return false;
        const before = sentence.slice(0, hit.index);
        return !DENIES.test(before) && !THE_EMPLOYERS.test(before);
      });
      if (uses.length === 0) continue;
      if (!claimsAbility && !uses.some((hit) => saidOfWriter(sentence, hit.index))) continue;
      if (cvText.search(boundary) !== -1) continue;
      // And again with separators collapsed, so a hyphen is not the difference between fine and false.
      if (tight.length >= 4 && cvTight.includes(tight)) continue;
      // The same skill under another name: the CV says "Mongo DB", the letter "MongoDB".
      const canonical = [...jobSkillsIn(skill)];
      if (canonical.length > 0 && canonical.every((name) => cvSkills.has(name))) continue;

      add(skill, uses[0]![0]);
    }
  }

  return found;
}

/**
 * The standing answers that belong in a letter for this job.
 *
 * "Willing to relocate to Dubai / UAE" licensed any relocation claim, so letters
 * offered to move to Atlanta and to Europe. A UAE answer (and an AED salary) is
 * only given to the model, and only licenses a claim, for a job located there.
 */
export function answersForJob(answers: string, jobText: string): string {
  if (/\b(?:dubai|uae|abu dhabi|sharjah|united arab emirates)\b/i.test(jobText)) return answers;
  return answers
    .split("\n")
    .filter((line) => !/^\s*[-*•][^:]*(?:dubai|uae|\baed\b)/i.test(line))
    .join("\n");
}
