import { findFabricatedSkills, letterSentences, saidOfWriter } from "./claims.js";
import { jobSkillsIn } from "./match.js";

/**
 * Checks what a letter says about its writer against the CV: skills, employers, degrees, certificates
 * and figures. The topics only the standing answers can license (visa, notice, salary) are in claims.ts.
 *
 * Each check asks one question: is this in the CV, or in what the person added to it? It never judges
 * whether a claim is likely.
 */

export interface CvClaim {
  kind: "skill" | "years" | "employer" | "degree" | "certificate" | "figure";
  /** The claim itself: "Rust", "Google", "Master's degree", "40%". */
  claim: string;
  sentence: string;
}

export interface CvBasis {
  /** The CV with the person's corrections applied (`CvRecord.text`). */
  text: string;
  /** Total years, for a letter that counts years the CV does not state. */
  years?: number;
  /** The standing answers, so a salary figure stated there is not taken for an invented one. */
  answers?: string;
}

const tight = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "");
const LEGAL_SUFFIX = /[\s,]+(?:inc|llc|ltd|limited|pvt|private|gmbh|corp|corporation|co|plc|llp|p\.?v\.?t\.?.*)\.?$/i;

/* ─────────────────────────────── employers ─────────────────────────────── */

const NAME = String.raw`((?:[A-Z]|\d+[a-z])[\w&'’+-]*(?:\.[\w]+)*(?:\s+(?:(?:of|and|&)\s+)?(?!I\b)[A-Z][\w&'’+-]*(?:\.[\w]+)*){0,4})`;
const EMPLOYER_CLAIMS = [
  new RegExp(String.raw`\b[Aa]t\s+${NAME}`, "g"),
  new RegExp(String.raw`\b(?:[Ww]orked|[Ww]orking|[Cc]onsulted|[Ff]reelanced|[Cc]ontracted)\s+for\s+${NAME}`, "g"),
  new RegExp(String.raw`\bI (?:joined|founded|co-founded)\s+${NAME}`, "g"),
];
/** "good at Figma" is a skill, and "at Series A startups" is a kind of employer. */
const NOT_AN_EMPLOYER = /^(?:SaaS|B2B|B2C|US|USA|UK|EU|UAE|AI|IT|Fortune|Series|Present|Home|Scale|Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)(?:day)?s?\b/;
const GOOD_AT = /\b(?:good|great|excel|excels|excellent|skilled|adept|strong|best|better|proficient|look(?:ing|ed)?|available|reached?|contact(?:ed)?)\s+(?:me\s+)?$/i;

/* ─────────────────────────────── degrees ─────────────────────────────── */

const DEGREES: Array<[string, RegExp]> = [
  ["a doctorate", /\bph\.?\s?d\b|\bdoctorate\b/i],
  ["a Master's degree", /\bmaster['’]s\b|\bmasters? (?:degree|of|in)\b|\bm\.?\s?sc\b|\bm\.?\s?tech\b|\bmba\b|\bmca\b/i],
  ["a Bachelor's degree", /\bbachelor(?:['’]?s)?\b|\bb\.?\s?sc\b|\bb\.?\s?tech\b|\bbca\b|\bb\.\s?e\b|\bb\.?\s?com\b|\bb\.\s?a\b/i],
];
const DEGREE_FIELD =
  /\b(?:degree|bachelor(?:['’]?s)?|master(?:['’]?s)?|ph\.?d|b\.?\s?sc|m\.?\s?sc|b\.?\s?tech|m\.?\s?tech|diploma|graduat(?:e|ed))\s+(?:degree\s+)?(?:in|of)\s+([A-Z][\w&-]*(?:\s+(?:and\s+)?[A-Z][\w&-]*){0,3})/;

/* ─────────────────────────────── certificates ─────────────────────────────── */

const CERTIFICATE = /\bcertifi(?:ed|cations?|cates?)\b/i;
const CAPITALS = String.raw`(?:[A-Z][\w+#./-]*\s*){1,5}`;
const CERTIFICATE_NAMES = [
  new RegExp(String.raw`(${CAPITALS})[\s-]*[Cc]ertifi(?:ed|cations?|cates?)\b`),
  new RegExp(String.raw`\b[Cc]ertified\s+(${CAPITALS})`),
  new RegExp(String.raw`\b[Cc]ertifi(?:cations?|cates?)\s+(?:in|from|for|as)\s+(${CAPITALS})`),
];

/* ─────────────────────────────── figures ─────────────────────────────── */

const WORD_NUMBERS: Record<string, string> = {
  two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
  eleven: "11", twelve: "12", fifteen: "15", twenty: "20", fifty: "50", hundred: "100",
};
const PEOPLE = "engineers?|developers?|people|members?|persons?|designers?|reports";
const REACH = "users?|customers?|clients?|requests?|transactions?|downloads?|visitors?|orders?|countries";
const THINGS = "projects?|apps?|applications?|products?|services|websites?|sites?|features?|companies|teams";
const FIGURE = new RegExp(
  String.raw`([$€£₹]\s?)?(?<![\w.,/-])(\d+(?:[.,]\d+)*)(?:\s*\+)?(?:\s*(%|percent\b|x\b|k\b|m\b|bn\b|million\b|billion\b|thousand\b|lakhs?\b|crores?\b))?\+?(?:\s+(?:[a-z-]+\s+){0,2}?(${PEOPLE}|${REACH}|${THINGS})\b|-(?:person|member|engineer|developer))?`,
  "gi",
);
const UNITS: Record<string, string> = { percent: "%", thousand: "k", million: "m", billion: "bn" };

/** Every figure worth checking in `text`, as "40%", "$2m" or "12". */
function figuresIn(text: string): Array<{ key: string; shown: string; index: number }> {
  const digits = text.replace(/\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|fifty|hundred)\b/gi, (word) =>
    // Same length as the word, so positions still point into the original sentence.
    WORD_NUMBERS[word.toLowerCase()]!.padEnd(word.length),
  );
  const found = [];
  for (const hit of digits.matchAll(FIGURE)) {
    const value = hit[2]!.replace(/,/g, "");
    const unit = hit[3] ? (UNITS[hit[3].toLowerCase()] ?? hit[3].toLowerCase()) : "";
    const noun = hit[4] ?? "";
    const team = /\bteams? of\s*$/i.test(digits.slice(0, hit.index)) || /-(?:person|member|engineer|developer)$/i.test(hit[0]);
    const counted = team || (noun && !new RegExp(`^(?:${THINGS})$`, "i").test(noun)) || (noun && Number(value) >= 10);
    if (!hit[1] && !unit && !counted) continue;
    if (value === "100" && unit === "%") continue;
    found.push({ key: `${value}${unit}`, shown: text.slice(hit.index, hit.index + hit[0].length).trim(), index: hit.index });
  }
  return found;
}

/* ─────────────────────────────── the check ─────────────────────────────── */

/** Everything the letter claims about its writer that the CV does not show, in reading order by kind. */
export function findCvClaims(
  letter: string,
  basis: CvBasis,
  job: { company?: string; role?: string } = {},
): CvClaim[] {
  const found: CvClaim[] = findFabricatedSkills(letter, basis.text, job.company).map((item) => ({
    kind: "skill",
    claim: item.written,
    sentence: item.sentence,
  }));
  const add = (kind: CvClaim["kind"], claim: string, sentence: string) => {
    if (!found.some((item) => item.kind === kind && item.claim === claim)) found.push({ kind, claim, sentence: sentence.trim() });
  };

  const cv = basis.text;
  const cvTight = tight(cv);
  const cvFigures = new Set(figuresIn(`${cv}\n${basis.answers ?? ""}`.replace(/\s+/g, " ")).map((figure) => figure.key));
  const certificateLines = tight(cv.split("\n").filter((line) => /certif|licen[cs]e/i.test(line)).join(" "));
  const recipient = tight((job.company ?? "").replace(LEGAL_SUFFIX, ""));
  const stated = /(\d{1,2})\+?\s*years?\s+of\s+experience/i.exec(cv)?.[1];
  const years = Math.max(Number(stated ?? 0), basis.years ?? 0);

  for (const sentence of letterSentences(letter.replace(/^\s*(?:to|from|subject|cc|bcc|reply-to)\s*:.*$/gim, ""))) {
    if (/\bapplying for\b|\bapply for\b/i.test(sentence)) continue;

    for (const pattern of EMPLOYER_CLAIMS) {
      for (const hit of sentence.matchAll(pattern)) {
        // "at Acme and Globex" is two employers; "Ernst and Young" is one.
        const whole = hit[1]!.replace(/['’]s$/, "").trim();
        const known = (part: string) => cvTight.includes(tight(part.replace(LEGAL_SUFFIX, "")));
        const name = known(whole) ? undefined : whole.split(/\s+and\s+/).some(known) ? whole.split(/\s+and\s+/).find((part) => !known(part)) : whole;
        const bare = tight((name ?? "").replace(LEGAL_SUFFIX, ""));
        if (!name || bare.length < 2) continue;
        if (recipient && (recipient.includes(bare) || bare.includes(recipient))) continue;
        if (NOT_AN_EMPLOYER.test(name) || jobSkillsIn(name).size > 0 || GOOD_AT.test(sentence.slice(0, hit.index))) continue;
        // "At Google, I…" puts the name before the "I" it belongs to.
        const opens = /^\W*(?:While |During my time )?$/.test(sentence.slice(0, hit.index)) && /^,?\s+I\b/.test(sentence.slice(hit.index + hit[0].length));
        if (opens || saidOfWriter(sentence, hit.index + hit[0].length - hit[1]!.length)) add("employer", name, sentence);
      }
    }

    for (const [name, pattern] of DEGREES) {
      const hit = pattern.exec(sentence);
      if (hit && saidOfWriter(sentence, hit.index) && !pattern.test(cv)) add("degree", name, sentence);
    }
    const field = DEGREE_FIELD.exec(sentence);
    if (field && saidOfWriter(sentence, field.index) && !cvTight.includes(tight(field[1]!))) {
      add("degree", `a degree in ${field[1]}`, sentence);
    }

    const certificate = CERTIFICATE.exec(sentence);
    if (certificate && saidOfWriter(sentence, certificate.index)) {
      const name = CERTIFICATE_NAMES.map((pattern) => pattern.exec(sentence)?.[1])
        .find((value) => value && !/^(?:I|My|A|The)\s*$/.test(value))
        ?.replace(/^(?:I|My|A|An|The)\s+|[.\s]+$/g, "")
        .trim();
      const known = name
        ? name.split(/\s+/).some((word) => tight(word).length > 1 && certificateLines.includes(tight(word)))
        : certificateLines !== "";
      if (!known) add("certificate", name ? `${name} certification` : "a certification", sentence);
    }

    for (const figure of figuresIn(sentence)) {
      if (!cvFigures.has(figure.key) && saidOfWriter(sentence, figure.index)) add("figure", figure.shown, sentence);
    }

    // "10 years with React". The plain "10 years of experience" is findExperienceMismatch's, when the CV states a figure.
    for (const hit of sentence.matchAll(/\b(\d{1,2})\s*\+?\s*years?\b(?=\s*(?:of|in|with|using|as|building|working|developing)\b)/gi)) {
      const plainExperience = /^\s*of\s+(?:[a-z-]+\s+){0,2}experience\b/i.test(sentence.slice(hit.index + hit[0].length));
      if (plainExperience && stated) continue;
      if (Number(hit[1]) > Math.ceil(years) && saidOfWriter(sentence, hit.index)) add("years", hit[0].trim(), sentence);
    }
  }
  return found;
}

const NOUNS: Record<CvClaim["kind"], string> = {
  skill: "the skill", years: "the experience", employer: "the employer", degree: "the qualification",
  certificate: "the certificate", figure: "the figure",
};

/** One line for the person: what was claimed, and the sentence it is in. */
export function describeCvClaim(claim: CvClaim): string {
  return `${NOUNS[claim.kind]} ${JSON.stringify(claim.claim)}, which your CV does not show — "${claim.sentence.replace(/\s+/g, " ").slice(0, 160)}"`;
}

/** The first unsupported claim as a ready-to-print string, or undefined. */
export function findCvClaim(letter: string, basis: CvBasis, job?: { company?: string; role?: string }): string | undefined {
  const first = findCvClaims(letter, basis, job)[0];
  return first ? describeCvClaim(first) : undefined;
}
