import { KNOWN_SKILLS } from "./enhance.js";

/**
 * Claim guard for company pitch letters.
 *
 * Unlike `shared/claims.ts` (which checks a candidate's letter against their CV
 * and `answers.md`), this checks a company pitch letter strictly against
 * `company.json` and `facts.md`. It guards against stating unbacked:
 *   - technologies
 *   - years in business / experience or founding years
 *   - team size / headcount
 *   - clients / client counts / prestige badges
 *   - results / metrics / percentages / currency figures
 *   - private lead notes or source text quoted as a claim
 */

export interface CompanyFactsInput {
  name?: string;
  website?: string;
  linkedin?: string;
  senderName?: string;
  senderEmail?: string;
  address?: string;
  teamSize?: string;
  services?: string[];
  industries?: string[];
  tech?: string[];
  projects?: Array<{ name?: string; description?: string; tech?: string; url?: string }>;
  targetCountries?: string[];
}

export interface CompanyLeadPrivacyInput {
  kind?: string;
  company?: string;
  role?: string;
  contactName?: string;
  notes?: string;
  source?: string;
  raw?: string;
}

export type CompanyClaimKind =
  | "technology"
  | "years"
  | "team_size"
  | "clients"
  | "results"
  | "private_note";

export interface CompanyClaimIssue {
  kind: CompanyClaimKind;
  detail: string;
  sentence: string;
}

const NUMBER_WORDS: Record<string, string> = {
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  eleven: "11",
  twelve: "12",
  fifteen: "15",
  twenty: "20",
};

const SKILL_ALIASES: Record<string, string[]> = {
  "node": ["node.js", "nodejs"],
  "node.js": ["node", "nodejs"],
  "react": ["react.js", "reactjs"],
  "react.js": ["react", "reactjs"],
  "vue": ["vue.js", "vuejs"],
  "next.js": ["nextjs"],
  "nest.js": ["nestjs"],
  "express": ["express.js", "expressjs"],
  "postgres": ["postgresql"],
  "postgresql": ["postgres"],
  "go": ["golang"],
  "golang": ["go"],
  "kubernetes": ["k8s"],
  "k8s": ["kubernetes"],
  "html5": ["html"],
  "css3": ["css"],
  "websocket": ["websockets"],
  "websockets": ["websocket"],
  "micro-frontends": ["micro frontends", "microfrontends"],
  "ci/cd": ["cicd"],
  "tailwind": ["tailwindcss"],
};

const COMPANY_SKILLS = [...KNOWN_SKILLS, "k8s"];

const AMBIGUOUS_SKILLS = new Set([
  "rest",
  "go",
  "less",
  "spring",
  "spark",
  "swift",
  "dart",
  "bash",
  "helm",
]);

const GENERIC_SOURCES = new Set([
  "manual",
  "csv",
  "hn",
  "web",
  "direct",
  "email",
  "referral",
  "lead",
  "pasted-list",
]);

const HEADER_LINE_RE = /^\s*(?:to|from|cc|bcc|reply-to|attachments?|date)\s*:/i;

const COMPANY_ABILITY_RE =
  /\b(?:we|our|i|us)\b|\b(?:build|built|building|offer|offers|deliver|delivered|delivering|develop|developed|speciali[sz]e|stack|expertise|experience|skills?|services?|projects?|engineers?|developers?|powered by|using|worked with|integrated|migrated)\b/i;

const PRESTIGE_RE =
  /\b(?:fortune\s*500|fortune\s*100|y\s*combinator|yc[- ]backed|iso\s*\d{4,5}|soc\s*2|hipaa[- ]compliant|pci[- ]dss|gdpr[- ]compliant|award[- ]winning|google\s+partner|aws\s+(?:advanced|select|premier)\s+partner|microsoft\s+gold\s+partner|top[- ]rated\s+(?:agency|company))\b/gi;

// Match lead-in words in any case, then match the client name case-sensitively
// via NAMED_CLIENT_NAME_RE so sentence-start lead-ins are caught without flagging
// lowercase prose words as client names.
const NAMED_CLIENT_RE =
  /\b(?:clients?\s+include|worked\s+(?:with|for)|built\s+(?:platforms?|apps?|software|products?|systems?)\s+for|partnered\s+with|trusted\s+by|delivered\s+(?:projects?\s+)?for|served)\s+/gi;

const NAMED_CLIENT_NAME_RE =
  /^[A-Z][A-Za-z0-9&.'-]*(?:\s+[A-Z][A-Za-z0-9&.'-]*){0,3}/;

const YEARS_DURATION_RE =
  /\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty)\s*\+?\s*years?(?:['’]?\s*(?:of\s+)?(?:[a-z-]+\s+){0,2}(?:experience|history|in\s+business|operating|building|delivering)|\s+old)\b/gi;

const YEARS_PLUS_RE =
  /\b(?:over|more than|nearly|almost|around)?\s*(\d{1,2})\+\s*years?\b|\b(?:over|more than|nearly|almost|around)\s+(\d{1,2})\s+years?\b/gi;

const FOUNDED_YEAR_RE =
  /\b(?:founded|established|incorporated|started|operating|in business)\s+(?:in\s+|since\s+)?((?:19|20)\d{2})\b|\bsince\s+((?:19|20)\d{2})\b/gi;

const TEAM_OF_RE =
  /\b(?:team|staff|company|agency|group)\s+of\s+(\d{1,4})\+?(?:\s+[a-z-]+){0,2}\b/gi;

const HEADCOUNT_RE =
  /\b(\d{1,4})\+?\s*(?:engineers?|developers?|programmers?|designers?|architects?|qa\s+engineers?|testers?|staff|employees?|specialists?|consultants?|team\s+members?|people)\b/gi;

const TEAM_SIZE_PHRASE_RE =
  /\bour team size is\s+([^.\n!?;]+)|\bteam size\s*:\s*([^.\n!?;]+)/gi;

const CLIENT_COUNT_RE =
  /\b(\d{1,5})\+?\s*(?:clients?|customers?|brands?|enterprises?|startups?|companies|businesses|projects?\s+delivered|apps?\s+shipped|launches?)\b/gi;

const PERCENT_RE = /\b(\d+(?:\.\d+)?)\s*%/g;

const MULTIPLIER_RE =
  /\b(\d+(?:\.\d+)?)\s*x\s+(?:faster|cheaper|more|better|growth|roi|increase|reduction|improvement|speed)\b/gi;

const CURRENCY_RE =
  /(?:[$€£₹]\s*\d[\d,.]*(?:\s*(?:k|m|b|million|billion|thousand))?|\b(?:USD|EUR|GBP|INR|AED)\s*\d[\d,.]*(?:\s*(?:k|m|b|million|billion|thousand))?|\b\d[\d,.]*\s*(?:USD|EUR|GBP|INR|AED)\b)/gi;

const OPT_OUT_LINE_RE =
  /\b(?:not\s+(?:email|contact|follow\s*up|message)\s+you\s+again|prefer\s+not\s+to\s+(?:receive|hear)|unsubscribe|opt[- ]out|remove\s+(?:you|me)\s+from)\b/i;

function normText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function normTight(value: string): string {
  return value.toLowerCase().replace(/[\s._\u2010-\u2015-]+/g, "");
}

function normAlphaWords(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function boundaryRe(term: string, flags = "i"): RegExp {
  // A "." is part of a term only when followed by a letter or digit (e.g. node.js, .net),
  // so a sentence-ending full stop still acts as a boundary on both letter and corpus sides.
  const alnum = flags.includes("i") ? "a-z0-9" : "a-zA-Z0-9";
  const cls = `${alnum}+#`;
  return new RegExp(
    `(?:^|[^${cls}.]|\\.(?![${alnum}]))${escapeRe(term)}(?:$|[^${cls}.]|\\.(?![${alnum}]))`,
    flags,
  );
}

const HTML_ENTITY_MAP: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
  hellip: "...",
  bull: "•",
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, entity: string) => {
    if (entity[0] === "#") {
      const isHex = entity[1]?.toLowerCase() === "x";
      const code = isHex
        ? parseInt(entity.slice(2), 16)
        : parseInt(entity.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole;
      return String.fromCodePoint(code);
    }
    return HTML_ENTITY_MAP[entity.toLowerCase()] ?? whole;
  });
}

function stripHtmlTags(text: string): string {
  return text
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote|section|article|ul|ol)>/gi, "\n")
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\/?>/g, " ");
}

/** Strips HTML tags and decodes HTML entities from public post text while preserving line breaks and bullets. */
export function cleanPostText(raw: string): string {
  if (!raw) return "";
  const firstPass = decodeHtmlEntities(stripHtmlTags(raw));
  const secondPass = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\/?>/.test(firstPass)
    ? stripHtmlTags(firstPass)
    : firstPass;
  return secondPass
    .replace(/\u00a0/g, " ")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Normalizes text for case- and whitespace-insensitive verbatim substring checks. */
export function normVerbatim(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

/** True only when `phrase` appears verbatim (case/whitespace-insensitive, boundary-safe) in `cleanedPost`. */
export function appearsVerbatimInPost(phrase: string, cleanedPost: string): boolean {
  const needle = normVerbatim(phrase);
  const haystack = normVerbatim(cleanedPost);
  if (!needle || needle.length < 3 || !haystack) return false;

  const first = needle[0] ?? "";
  const last = needle[needle.length - 1] ?? "";
  const startWordChar = /[a-z0-9]/.test(first);
  const endWordChar = /[a-z0-9]/.test(last);

  let fromIndex = 0;
  while (fromIndex <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, fromIndex);
    if (idx === -1) return false;
    const before = idx > 0 ? haystack[idx - 1] ?? "" : "";
    const after = idx + needle.length < haystack.length ? haystack[idx + needle.length] ?? "" : "";
    const beforePrev = idx >= 2 ? haystack[idx - 2] ?? "" : "";
    const afterNext = idx + needle.length + 1 < haystack.length ? haystack[idx + needle.length + 1] ?? "" : "";
    const leftOk = !startWordChar || (!/[a-z0-9+#]/.test(before) && !(before === "." && /[a-z0-9]/.test(beforePrev)));
    const rightOk = !endWordChar || (!/[a-z0-9+#]/.test(after) && !(after === "." && /[a-z0-9]/.test(afterNext)));
    if (leftOk && rightOk) return true;
    fromIndex = idx + 1;
  }
  return false;
}

const POST_ATTRIBUTION_RE =
  /\b(?:your\s+(?:post|listing|job(?:\s+post(?:ing)?)?|note|description|brief|ad|requirements?)|the\s+(?:post|listing|job(?:\s+post(?:ing)?)?)|you(?:'re|\s+are)?\s+(?:mention(?:ed|ing)?|list(?:ed|ing)?|ask(?:ed|ing)?|look(?:ed|ing)?\s+for|need(?:ed|ing)?|build(?:ing)?|seek(?:ing)?|want(?:ed|ing)?|describ(?:ed|ing)?|stat(?:ed|ing)?|not(?:ed|ing)?|outlin(?:ed|ing)?)|what\s+(?:stood\s+out|we\s+(?:saw|noticed))|stood\s+out)\b/i;

const POST_LIST_HEADER_RE =
  /(?:^|[.!?]\s+)[^.!?]*(?:your\s+(?:post|listing|job(?:\s+post(?:ing)?)?|requirements?)|the\s+(?:post|listing|job(?:\s+post(?:ing)?)?)|you(?:'re|\s+are)?\s+(?:highlighted|listed|mentioned|asked\s+for|looking\s+for|need)|stood\s+out\s+in\s+your\s+post)[^.!?]*[:：]\s*$/i;

const LEADING_REQ_REF_RE =
  /^\s*(?:[-*•]\s*)?(?:for|on|regarding|around|for\s+your\s+requirement(?:\s+of)?|to\s+address|to\s+support|toward|towards)\s*$/i;

const COMPANY_CLAIM_BEFORE_QUOTE_RE =
  /\b(?:we|our(?:\s+team)?|i|us)\s+(?:are|is|'re|have|has|'ve|build|built|building|offer|offers|deliver|delivered|delivering|develop|developed|speciali[sz]e|speciali[sz]ing|use|used|using|work|worked|working|bring|provide|know|run|deploy|support|help|can\s+(?:build|help|deliver|provide|support|offer|work|use|deploy|run)|do|did|wrote|ship|shipped|create|created|handle|handled|manage|managed|focus|focused)\b|\b(?:experts?\s+in|experienced\s+(?:in|with)|proficient\s+(?:in|with)|skilled\s+(?:in|with)|background\s+in|stack\s+includes|experience\s+(?:with|in)|expertise\s+(?:with|in)|years?\s+(?:of|with)|clients?\s+include|trusted\s+by|partnered\s+with|worked\s+(?:with|for)|served)\b/i;

const BULLET_LINE_RE = /^\s*[-*•]\s+/;
const STANDALONE_QUOTED_BULLET_RE = /^\s*[-*•]\s*["“]([^"”\n]{3,220})["”][.,;]?\s*$/;
const QUOTED_SPAN_RE = /["“]([^"”\n]{3,220})["”]/g;

interface SentenceEntry {
  text: string;
  inPostQuoteList: boolean;
}

function splitLinesAndSentences(text: string): SentenceEntry[] {
  const out: SentenceEntry[] = [];
  let inPostQuoteList = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      inPostQuoteList = false;
      continue;
    }
    if (HEADER_LINE_RE.test(line)) {
      inPostQuoteList = false;
      continue;
    }
    const withoutSubject = line.replace(/^subject\s*:\s*/i, "").trim();
    if (!withoutSubject) {
      inPostQuoteList = false;
      continue;
    }

    const isBullet = BULLET_LINE_RE.test(withoutSubject);
    const quoteListHere = isBullet && inPostQuoteList;

    const parts = withoutSubject.match(/(?:[^.!?]|[.!?](?=[^\s.!?]))+[.!?]*/g) ?? [withoutSubject];
    for (const part of parts) {
      const cleaned = part.replace(/\s+/g, " ").trim();
      if (cleaned) out.push({ text: cleaned, inPostQuoteList: quoteListHere });
    }

    if (POST_LIST_HEADER_RE.test(withoutSubject)) {
      inPostQuoteList = true;
    } else if (!isBullet) {
      inPostQuoteList = false;
    }
  }
  return out;
}

function localClauseBefore(before: string): string {
  const parts = before.split(/(?:;|—|–| - |,\s+(?:and|but|while|whereas)\b|,\s+(?=(?:we|our|i)\b))/i);
  return parts[parts.length - 1] ?? before;
}

/**
 * Removes double-quoted phrases that are both verified verbatim in the lead's
 * cleaned public post text (`raw` + `role`) AND strictly attributed as their
 * requirement — never inside a claim about the sending company.
 */
function stripVerifiedPostQuotes(
  sentence: string,
  verifiedPostCorpus: string,
  inPostQuoteList: boolean,
): string {
  if (!verifiedPostCorpus) return sentence;
  if (inPostQuoteList) {
    const bulletMatch = STANDALONE_QUOTED_BULLET_RE.exec(sentence);
    if (bulletMatch?.[1] && appearsVerbatimInPost(bulletMatch[1], verifiedPostCorpus)) {
      return "";
    }
  }

  return sentence.replace(QUOTED_SPAN_RE, (full, inner: string, offset: number) => {
    if (!appearsVerbatimInPost(inner, verifiedPostCorpus)) return full;
    const before = sentence.slice(0, offset);
    const localBefore = localClauseBefore(before);
    if (COMPANY_CLAIM_BEFORE_QUOTE_RE.test(localBefore)) return full;
    if (LEADING_REQ_REF_RE.test(localBefore)) return " ";
    if (POST_ATTRIBUTION_RE.test(before)) return " ";
    return full;
  });
}

/** Combined facts corpus built strictly from `company.json` and `facts.md`. */
export function companyFactsCorpus(company: CompanyFactsInput, facts: string): string {
  const projectLines = (company.projects ?? []).map((p) =>
    [p.name, p.description, p.tech, p.url].filter(Boolean).join(" "),
  );
  return [
    company.name,
    company.website,
    company.linkedin,
    company.senderName,
    company.senderEmail,
    company.address,
    company.teamSize,
    ...(company.services ?? []),
    ...(company.industries ?? []),
    ...(company.tech ?? []),
    ...(company.targetCountries ?? []),
    ...projectLines,
    facts,
  ]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n");
}

function termInCorpus(skill: string, corpusLower: string, corpusTight: string): boolean {
  const candidates = [skill, ...(SKILL_ALIASES[skill] ?? [])];
  for (const candidate of candidates) {
    if (boundaryRe(candidate).test(corpusLower)) return true;
    const tight = normTight(candidate);
    if (tight.length >= 4 && corpusTight.includes(tight)) return true;
  }
  return false;
}

function stripExact(text: string, values: Array<string | undefined>): string {
  let result = text;
  for (const raw of values) {
    const value = raw?.trim();
    if (!value || value.length < 2) continue;
    result = result.replace(new RegExp(escapeRe(value), "gi"), " ");
  }
  return result;
}

function numberWordValue(raw: string): string {
  const lower = raw.toLowerCase();
  return NUMBER_WORDS[lower] ?? lower;
}

function corpusHasYears(value: string, corpusLower: string): boolean {
  if (new RegExp(`\\b${escapeRe(value)}\\s*\\+?\\s*years?\\b`, "i").test(corpusLower)) return true;
  for (const [word, digit] of Object.entries(NUMBER_WORDS)) {
    if (digit === value && new RegExp(`\\b${word}\\s+years?\\b`, "i").test(corpusLower)) return true;
  }
  return false;
}

function corpusHasHeadcount(value: string, companyTeamSize: string, corpusLower: string): boolean {
  if (companyTeamSize && new RegExp(`\\b${escapeRe(value)}\\b`).test(companyTeamSize)) return true;
  return new RegExp(
    `\\b${escapeRe(value)}\\s*\\+?\\s*(?:engineers?|developers?|programmers?|designers?|architects?|qa|testers?|staff|employees?|specialists?|consultants?|team\\s+members?|people|person)\\b|` +
      `\\b(?:team|staff|company|agency|group)\\s+(?:size\\s*[:\\s]+|of\\s+)${escapeRe(value)}\\b`,
    "i",
  ).test(corpusLower);
}

function corpusHasClientCount(value: string, corpusLower: string): boolean {
  return new RegExp(
    `\\b${escapeRe(value)}\\s*\\+?\\s*(?:clients?|customers?|brands?|enterprises?|startups?|companies|businesses|projects?|apps?|launches?)\\b`,
    "i",
  ).test(corpusLower);
}

function pushUnique(
  found: CompanyClaimIssue[],
  seen: Set<string>,
  issue: CompanyClaimIssue,
): void {
  const key = `${issue.kind}:${issue.detail.toLowerCase()}`;
  if (seen.has(key)) return;
  seen.add(key);
  found.push(issue);
}

/** True when the draft contains a plain opt-out sentence. */
export function hasOptOutLine(text: string): boolean {
  return OPT_OUT_LINE_RE.test(text);
}

/**
 * Checks a company pitch draft (or manually edited pitch) against `company.json`
 * and `facts.md`. Lead source/note text is checked for accidental verbatim quoting.
 */
export function findCompanyUnsupportedClaims(
  text: string,
  company: CompanyFactsInput,
  facts: string,
  lead?: CompanyLeadPrivacyInput,
): CompanyClaimIssue[] {
  const corpus = companyFactsCorpus(company, facts);
  const corpusLower = corpus.toLowerCase();
  const corpusNorm = normText(corpus);
  const corpusTight = normTight(corpus);
  const corpusCompact = corpusLower.replace(/\s+/g, "");
  const teamSizeNorm = normText(company.teamSize ?? "");
  const found: CompanyClaimIssue[] = [];
  const seen = new Set<string>();

  const knownSkillSet = new Set(COMPANY_SKILLS.map((s) => s.toLowerCase()));
  const allowedLeadPublic = [lead?.role, lead?.company, lead?.contactName];
  const verifiedPostCorpus = cleanPostText(
    [lead?.raw, lead?.role].filter((v): v is string => typeof v === "string" && v.trim().length > 0).join("\n"),
  );

  const sentences = splitLinesAndSentences(text);

  for (const entry of sentences) {
    const sentence = entry.text;
    const claimSentence = stripVerifiedPostQuotes(sentence, verifiedPostCorpus, entry.inPostQuoteList);

    // 1. Technologies not in company.json or facts.md
    const techSurface = stripExact(claimSentence, allowedLeadPublic);
    const roleStripped = stripExact(claimSentence, [lead?.role]);
    const techLower = techSurface.toLowerCase();
    for (const skill of COMPANY_SKILLS) {
      if (!boundaryRe(skill).test(techLower)) continue;
      if (termInCorpus(skill, corpusLower, corpusTight)) continue;

      if (AMBIGUOUS_SKILLS.has(skill)) {
        if (skill === "rest" && /\b(?:the\s+)?rest\s+of\b/i.test(techSurface)) continue;
        if (skill === "less" && /\b(?:less\s+than|no\s+less|or\s+less|more\s+or\s+less)\b/i.test(techSurface)) continue;
        if (skill === "go" && /\b(?:to\s+go|go\s+ahead|go\s+back|let'?s\s+go|go\s+on|go\s+through)\b/i.test(techSurface)) continue;
        const capitalized =
          skill === "rest"
            ? /\bREST\b/.test(techSurface)
            : boundaryRe(skill.charAt(0).toUpperCase() + skill.slice(1), "").test(techSurface);
        if (!capitalized && !COMPANY_ABILITY_RE.test(techSurface)) continue;
      }

      pushUnique(found, seen, {
        kind: "technology",
        detail: skill,
        sentence,
      });
    }

    // 2. Years of experience / operating history / founding year
    for (const match of roleStripped.matchAll(YEARS_DURATION_RE)) {
      const value = numberWordValue(match[1]!);
      if (!corpusHasYears(value, corpusLower)) {
        pushUnique(found, seen, {
          kind: "years",
          detail: match[0].trim(),
          sentence,
        });
      }
    }
    for (const match of roleStripped.matchAll(YEARS_PLUS_RE)) {
      const value = match[1] ?? match[2] ?? "";
      if (value && !corpusHasYears(value, corpusLower)) {
        pushUnique(found, seen, {
          kind: "years",
          detail: match[0].trim(),
          sentence,
        });
      }
    }
    for (const match of roleStripped.matchAll(FOUNDED_YEAR_RE)) {
      const year = match[1] ?? match[2] ?? "";
      if (year && !new RegExp(`\\b${escapeRe(year)}\\b`).test(corpusLower)) {
        pushUnique(found, seen, {
          kind: "years",
          detail: match[0].trim(),
          sentence,
        });
      }
    }

    // 3. Team size / headcount
    for (const match of roleStripped.matchAll(TEAM_SIZE_PHRASE_RE)) {
      const claimed = normText(match[1] ?? match[2] ?? "");
      if (!claimed) continue;
      if (claimed !== teamSizeNorm && !corpusNorm.includes(claimed)) {
        pushUnique(found, seen, {
          kind: "team_size",
          detail: match[0].trim(),
          sentence,
        });
      }
    }
    for (const match of roleStripped.matchAll(TEAM_OF_RE)) {
      const value = match[1]!;
      if (!corpusHasHeadcount(value, company.teamSize ?? "", corpusLower)) {
        pushUnique(found, seen, {
          kind: "team_size",
          detail: match[0].trim(),
          sentence,
        });
      }
    }
    for (const match of roleStripped.matchAll(HEADCOUNT_RE)) {
      const value = match[1]!;
      if (!corpusHasHeadcount(value, company.teamSize ?? "", corpusLower)) {
        pushUnique(found, seen, {
          kind: "team_size",
          detail: match[0].trim(),
          sentence,
        });
      }
    }

    // 4. Client counts, prestige claims, and named client references
    for (const match of roleStripped.matchAll(CLIENT_COUNT_RE)) {
      const value = match[1]!;
      if (!corpusHasClientCount(value, corpusLower)) {
        pushUnique(found, seen, {
          kind: "clients",
          detail: match[0].trim(),
          sentence,
        });
      }
    }
    for (const match of roleStripped.matchAll(PRESTIGE_RE)) {
      const badge = normText(match[0]);
      if (!corpusNorm.includes(badge)) {
        pushUnique(found, seen, {
          kind: "clients",
          detail: match[0].trim(),
          sentence,
        });
      }
    }
    for (const match of claimSentence.matchAll(NAMED_CLIENT_RE)) {
      const start = (match.index ?? 0) + match[0].length;
      const nameMatch = NAMED_CLIENT_NAME_RE.exec(claimSentence.slice(start));
      if (!nameMatch) continue;
      const name = nameMatch[0].trim();
      const nameNorm = normText(name);
      if (!nameNorm || knownSkillSet.has(nameNorm)) continue;
      if (corpusNorm.includes(nameNorm)) continue;
      pushUnique(found, seen, {
        kind: "clients",
        detail: `${match[0]}${name}`.trim(),
        sentence,
      });
    }

    // 5. Results / metrics / percentages / currency figures
    for (const match of roleStripped.matchAll(PERCENT_RE)) {
      const token = `${match[1]}%`;
      if (!new RegExp(`(?:^|[^\\d.])${escapeRe(token)}`).test(corpusCompact)) {
        pushUnique(found, seen, {
          kind: "results",
          detail: match[0].trim(),
          sentence,
        });
      }
    }
    for (const match of roleStripped.matchAll(MULTIPLIER_RE)) {
      const token = `${match[1]}x`.toLowerCase();
      if (!new RegExp(`(?:^|[^\\d.])${escapeRe(token)}(?![a-z0-9])`).test(corpusCompact)) {
        pushUnique(found, seen, {
          kind: "results",
          detail: match[0].trim(),
          sentence,
        });
      }
    }
    for (const match of roleStripped.matchAll(CURRENCY_RE)) {
      const compact = match[0].toLowerCase().replace(/[\s,]+/g, "");
      if (!new RegExp(`(?:^|[^a-z0-9])${escapeRe(compact)}(?![\\d.kmb])`).test(corpusCompact.replace(/,/g, ""))) {
        pushUnique(found, seen, {
          kind: "results",
          detail: match[0].trim(),
          sentence,
        });
      }
    }
  }

  // 6. Private lead note / source text must not be quoted as a claim.
  // Only a manual lead's own note/source (`kind === "lead"`) is private — fetched jobs
  // store public metadata in `notes` and a source key in `source`. Even for manual leads,
  // words/phrases from the public role, company, contact name, or cleaned post text must
  // never trigger `private_note`.
  const isManualLead = lead?.kind === "lead";
  if (isManualLead) {
    const letterAlpha = ` ${normAlphaWords(text).join(" ")} `;
    const letterLower = text.toLowerCase();
    const publicLeadTexts = [...allowedLeadPublic, verifiedPostCorpus]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    const publicLeadNormTexts = publicLeadTexts.map((v) => normText(v));
    const publicLeadAlphaTexts = publicLeadTexts
      .map((v) => normAlphaWords(v).join(" "))
      .filter(Boolean)
      .map((v) => ` ${v} `);
    const inPublicLead = (phraseAlpha: string): boolean =>
      Boolean(phraseAlpha) && publicLeadAlphaTexts.some((pub) => pub.includes(` ${phraseAlpha} `));

    if (lead.notes?.trim()) {
      const noteWords = normAlphaWords(lead.notes);
      const corpusAlpha = ` ${normAlphaWords(corpus).join(" ")} `;
      let matchedNote = false;
      if (noteWords.length >= 4) {
        for (let i = 0; i <= noteWords.length - 4; i++) {
          const phrase = noteWords.slice(i, i + 4).join(" ");
          if (phrase.length < 16) continue;
          if (corpusAlpha.includes(` ${phrase} `)) continue;
          if (inPublicLead(phrase)) continue;
          if (letterAlpha.includes(` ${phrase} `)) {
            pushUnique(found, seen, {
              kind: "private_note",
              detail: `quotes private lead note ("${phrase}")`,
              sentence: phrase,
            });
            matchedNote = true;
            break;
          }
        }
      }
      if (!matchedNote) {
        const single = normText(lead.notes);
        const singleAlpha = normAlphaWords(single).join(" ");
        if (
          single.length >= 16 &&
          !corpusNorm.includes(single) &&
          !publicLeadNormTexts.some((pub) => pub.includes(single)) &&
          !inPublicLead(singleAlpha) &&
          letterLower.includes(single)
        ) {
          pushUnique(found, seen, {
            kind: "private_note",
            detail: "quotes private lead note",
            sentence: single.slice(0, 120),
          });
        }
      }
    }

    if (lead.source?.trim()) {
      const source = lead.source.trim();
      const sourceNorm = normText(source);
      if (
        sourceNorm.length >= 6 &&
        !GENERIC_SOURCES.has(sourceNorm) &&
        !corpusNorm.includes(sourceNorm) &&
        !publicLeadNormTexts.some((pub) => pub.includes(sourceNorm)) &&
        boundaryRe(source).test(text)
      ) {
        pushUnique(found, seen, {
          kind: "private_note",
          detail: `quotes private lead source ("${source}")`,
          sentence: source,
        });
      }
    }
  }

  return found;
}

/** Human-readable summary of claim guard issues. */
export function formatCompanyClaimErrors(issues: CompanyClaimIssue[]): string {
  const parts = issues.map((issue) => `${issue.kind}: ${issue.detail}`);
  return `Pitch contains statements not backed by company.json or facts.md (${parts.join("; ")}).`;
}
