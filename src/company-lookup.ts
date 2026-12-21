import { extractEmails } from "./email-extract.js";
import { hiringEmailsFromPage } from "./hiring-email.js";

/**
 * Finds a company's own website, careers page, contact page, and hiring emails
 * from a job post without touching the network directly.
 */

export type PageFetcher = (
  url: string,
) => Promise<{ status: number; body: string; finalUrl?: string } | undefined>;

export interface CompanyJobInput {
  company: string;
  applyUrl?: string;
  raw?: string;
  notes?: string;
}

export interface CompanyLookup {
  website: string;
  careersUrl?: string;
  contactUrl?: string;
  emails: string[];
  how: string;
}

export interface CareerAndContactLinks {
  careers?: string;
  contact?: string;
  other: string[];
}

interface WebsiteCandidate {
  origin: string;
  source: "post" | "email" | "guess";
}

const MAX_CANDIDATES = 6;
const MAX_FETCHES = 6;
const MAX_OTHER_LINKS = 3;
const MAX_OTHER_FETCHES = 2;
const VISIBLE_TEXT_LIMIT = 3000;

const BOARD_DOMAINS = [
  "linkedin.com",
  "indeed.com",
  "indeed.ae",
  "ycombinator.com",
  "news.ycombinator.com",
  "ashbyhq.com",
  "lever.co",
  "greenhouse.io",
  "workable.com",
  "jobicy.com",
  "join.com",
  "notion.com",
  "notion.so",
  "google.com",
  "github.com",
  "twitter.com",
  "x.com",
  "facebook.com",
  "medium.com",
  "substack.com",
  "bit.ly",
  "remotive.com",
  "remoteok.com",
  "weworkremotely.com",
  "wellfound.com",
  "angel.co",
  "builtin.com",
  "glassdoor.com",
  "ziprecruiter.com",
  "dice.com",
  "monster.com",
  "otta.com",
  "welcometothejungle.com",
  "smartrecruiters.com",
  "recruitee.com",
  "breezy.hr",
  "bamboohr.com",
  "myworkdayjobs.com",
  "teamtailor.com",
  "personio.de",
  "personio.com",
];

const FREE_MAIL_DOMAINS = new Set([
  "gmail.com",
  "outlook.com",
  "yahoo.com",
  "hotmail.com",
  "icloud.com",
  "proton.me",
  "protonmail.com",
]);

const GUESS_TLDS = ["com", "ai", "io", "co"] as const;

const GENERIC_COMPANY_RE =
  /\b(?:startup|start-up|stealth|confidential|small|early[\s-]?stage|company|firm)\b/i;

const LEGAL_SUFFIX_END_RE =
  /(?:^|[\s,./&-]+)(?:k\.k\.?|corporation|inc\.?|llc\.?|ltd\.?|gmbh\.?|corp\.?|co\.?|kk\.?|ag\.?|sa\.?|plc\.?|pvt\.?)\s*$/i;

const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const TRAILING_URL_PUNCT_RE = /[.,;:!?)>\]]+$/;

const ANCHOR_RE = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
const HREF_RE = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i;
const IGNORED_SCHEME_RE = /^(?:mailto|tel|javascript|data|ftp|blob):/i;
const IGNORED_FILE_EXT_RE =
  /\.(?:pdf|png|jpe?g|gif|webp|svg|ico|css|js|mjs|json|xml|zip|gz|tar|mp4|mp3|wav|woff2?|ttf|eot|csv|docx?|xlsx?|pptx?)$/i;

const CAREERS_RE = /\b(?:careers?|jobs?|join\s+us|work\s+with\s+us|hiring|open\s+roles?)\b/i;
const CONTACT_RE = /\b(?:contact(?:\s+us)?|get\s+in\s+touch)\b/i;
const OTHER_RE = /\b(?:about|team|company)\b/i;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  quot: '"',
  nbsp: " ",
  lt: "<",
  gt: ">",
};

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
}

function matchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function isBoardHost(host: string): boolean {
  return BOARD_DOMAINS.some((domain) => matchesDomain(host, domain));
}

function isFreeMailHost(host: string): boolean {
  for (const domain of FREE_MAIL_DOMAINS) {
    if (matchesDomain(host, domain)) return true;
  }
  return false;
}

function safeOrigin(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (!parsed.hostname.includes(".") || parsed.username || parsed.password) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function stripLegalSuffixes(name: string): string {
  let result = name.trim().toLowerCase();
  for (let prev = ""; result !== prev; ) {
    prev = result;
    result = result.replace(/[.,;:\s]+$/, "").trim();
    result = result.replace(LEGAL_SUFFIX_END_RE, "").trim();
  }
  return result;
}

function normalizeWords(value: string): string {
  return value
    .toLowerCase()
    .replace(/['’]/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (whole, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/&#(\d+);/g, (whole, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(
      /&(amp|apos|quot|nbsp|lt|gt);/gi,
      (whole, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? whole,
    );
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, " ");
}

function extractVisibleText(html: string): string {
  const withoutNoise = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  return decodeHtmlEntities(stripTags(withoutNoise)).replace(/\s+/g, " ").trim();
}

function extractOgSiteName(html: string): string {
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    if (!/\b(?:property|name)\s*=\s*["']?og:site_name["']?(?=[\s/>])/i.test(tag)) continue;
    const contentMatch = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const value = contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3];
    if (value) return decodeHtmlEntities(value);
  }
  return "";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeUrlKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = "";
    const normalizedPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : parsed.pathname;
    return `${parsed.origin.toLowerCase()}${normalizedPath}${parsed.search}`;
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

function collectWebsiteCandidates(job: CompanyJobInput): WebsiteCandidate[] {
  const candidates: WebsiteCandidate[] = [];
  const seenHosts = new Set<string>();

  const add = (origin: string | undefined, source: WebsiteCandidate["source"]): void => {
    if (!origin || candidates.length >= MAX_CANDIDATES) return;
    let host: string;
    try {
      host = normalizeHost(new URL(origin).hostname);
    } catch {
      return;
    }
    if (!host || !host.includes(".") || isBoardHost(host) || isFreeMailHost(host) || seenHosts.has(host)) {
      return;
    }
    seenHosts.add(host);
    candidates.push({ origin, source });
  };

  const fields = [job.raw, job.notes, job.applyUrl].filter((value): value is string => Boolean(value));

  for (const field of fields) {
    URL_RE.lastIndex = 0;
    for (const match of field.matchAll(URL_RE)) {
      const index = match.index ?? 0;
      const prefix = field.slice(Math.max(0, index - 7), index).toLowerCase();
      if (prefix === "mailto:") continue;
      const cleaned = match[0].replace(TRAILING_URL_PUNCT_RE, "");
      add(safeOrigin(cleaned), "post");
    }
  }

  for (const field of fields) {
    for (const email of extractEmails(field)) {
      const domain = email.split("@")[1]?.toLowerCase();
      if (!domain) continue;
      add(`https://${domain}`, "email");
    }
  }

  if (candidates.length < MAX_CANDIDATES && !GENERIC_COMPANY_RE.test(job.company)) {
    const slug = stripLegalSuffixes(job.company).replace(/[^a-z0-9]/g, "");
    if (slug.length >= 3) {
      for (const tld of GUESS_TLDS) {
        add(`https://${slug}.${tld}`, "guess");
      }
    }
  }

  return candidates.slice(0, MAX_CANDIDATES);
}

/**
 * Returns ordered candidate website origins (e.g. "https://acme.com") to try for a job post.
 * Post URLs come first, then non-free email domains, then guesses derived from the company name.
 */
export function findWebsiteCandidates(job: CompanyJobInput): string[] {
  return collectWebsiteCandidates(job).map((candidate) => candidate.origin);
}

/**
 * True only when the page's <title>, og:site_name, or first 3000 characters of visible text
 * contain the normalized company name (case-insensitive, punctuation and legal suffixes ignored).
 */
export function pageMentionsCompany(body: string, company: string): boolean {
  const normalizedCompany = normalizeWords(stripLegalSuffixes(company));
  if (!normalizedCompany || normalizedCompany.length < 2) return false;

  const companyRe = new RegExp(`\\b${escapeRegExp(normalizedCompany)}\\b`, "i");
  const titleMatch = body.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1] ? decodeHtmlEntities(stripTags(titleMatch[1])) : "";
  const siteName = extractOgSiteName(body);
  const visiblePrefix = extractVisibleText(body).slice(0, VISIBLE_TEXT_LIMIT);

  return [title, siteName, visiblePrefix].some((part) => companyRe.test(normalizeWords(part)));
}

/**
 * Parses same-site <a href> links from HTML and selects careers, contact, and up to 3 other
 * pages (about/team/company) that may list a hiring email.
 */
export function findCareerAndContactLinks(html: string, baseUrl: string): CareerAndContactLinks {
  const result: CareerAndContactLinks = { other: [] };
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return result;
  }

  const baseHost = normalizeHost(base.hostname);
  const baseKey = normalizeUrlKey(base.href);
  const seen = new Set<string>([baseKey]);

  ANCHOR_RE.lastIndex = 0;
  for (const match of html.matchAll(ANCHOR_RE)) {
    const attrs = match[1] ?? "";
    const rawText = match[2] ?? "";
    const hrefMatch = attrs.match(HREF_RE);
    const rawHref = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "").trim();
    const href = decodeHtmlEntities(rawHref);

    if (!href || href.startsWith("#") || IGNORED_SCHEME_RE.test(href)) continue;

    let target: URL;
    try {
      target = new URL(href, base);
    } catch {
      continue;
    }

    if (target.protocol !== "http:" && target.protocol !== "https:") continue;
    if (normalizeHost(target.hostname) !== baseHost) continue;
    if (IGNORED_FILE_EXT_RE.test(target.pathname)) continue;

    target.hash = "";
    const key = normalizeUrlKey(target.href);
    if (seen.has(key)) continue;

    const text = decodeHtmlEntities(stripTags(rawText)).replace(/\s+/g, " ").trim();
    let decodedPath = target.pathname;
    try {
      decodedPath = decodeURIComponent(target.pathname);
    } catch {
      // Keep raw pathname if percent-encoding is malformed.
    }
    const haystack = `${text} ${decodedPath.replace(/[-_/]+/g, " ")}`;

    if (!result.careers && CAREERS_RE.test(haystack)) {
      result.careers = target.href;
      seen.add(key);
    } else if (!result.contact && CONTACT_RE.test(haystack)) {
      result.contact = target.href;
      seen.add(key);
    } else if (result.other.length < MAX_OTHER_LINKS && OTHER_RE.test(haystack)) {
      result.other.push(target.href);
      seen.add(key);
    }
  }

  return result;
}

function domainRank(email: string, companyHost: string): number {
  const domain = email.split("@")[1]?.toLowerCase() ?? "";
  const normalized = normalizeHost(domain);
  if (normalized === companyHost) return 2;
  if (normalized.endsWith(`.${companyHost}`)) return 1;
  return 0;
}

function sortAndDedupeEmails(emails: string[], website: string): string[] {
  let companyHost = "";
  try {
    companyHost = normalizeHost(new URL(website).hostname);
  } catch {
    // Keep insertion order when website cannot be parsed.
  }
  const unique = [...new Set(emails.map((email) => email.toLowerCase()))];
  if (!companyHost) return unique;
  return unique
    .map((email, index) => ({ email, index, rank: domainRank(email, companyHost) }))
    .sort((a, b) => b.rank - a.rank || a.index - b.index)
    .map((entry) => entry.email);
}

/**
 * Walks candidate websites via the injected PageFetcher, verifies guessed domains against
 * the company name, fetches careers/contact/about pages (max 6 fetches total), and returns
 * hiring-quality deliverable emails found across those pages.
 */
export async function lookupCompany(
  job: CompanyJobInput,
  fetchPage: PageFetcher,
): Promise<CompanyLookup | undefined> {
  const candidates = collectWebsiteCandidates(job);
  let fetchCount = 0;
  const fetchedKeys = new Set<string>();

  const safeFetch = async (
    url: string,
  ): Promise<{ status: number; body: string; finalUrl?: string } | undefined> => {
    const key = normalizeUrlKey(url);
    if (fetchCount >= MAX_FETCHES || fetchedKeys.has(key)) return undefined;
    fetchedKeys.add(key);
    fetchCount++;
    try {
      return await fetchPage(url);
    } catch {
      return undefined;
    }
  };

  let website: string | undefined;
  let acceptedBaseUrl: string | undefined;
  let homeBody = "";
  let how = "";

  for (const candidate of candidates) {
    if (fetchCount >= MAX_FETCHES) break;
    const response = await safeFetch(candidate.origin);
    if (!response || response.status !== 200) continue;
    // Links inside a post are often articles or other firms' pages, so only an email domain is trusted without the name check.
    const slug = stripLegalSuffixes(job.company).replace(/[^a-z0-9]/g, "");
    const hostHasName = candidate.source === "post" && slug.length >= 3 && normalizeHost(new URL(candidate.origin).hostname).includes(slug);
    if (candidate.source !== "email" && !hostHasName && !pageMentionsCompany(response.body, job.company)) continue;

    acceptedBaseUrl = response.finalUrl ?? candidate.origin;
    website = safeOrigin(acceptedBaseUrl) ?? candidate.origin;
    homeBody = response.body;

    if (candidate.source === "post") {
      how = "website from the post text";
    } else if (candidate.source === "email") {
      how = "website from email domain in the post";
    } else {
      const host = normalizeHost(new URL(candidate.origin).hostname);
      how = `guessed ${host}, name matched`;
    }
    break;
  }

  if (!website || !acceptedBaseUrl) return undefined;

  const links = findCareerAndContactLinks(homeBody, acceptedBaseUrl);
  const emails: string[] = [...(await hiringEmailsFromPage(homeBody, job.company))];

  const followUps: Array<{ kind: "careers" | "contact" | "other"; url: string }> = [];
  if (links.careers) {
    followUps.push({ kind: "careers", url: links.careers });
  } else {
    followUps.push({ kind: "careers", url: new URL("/careers", website).href });
    followUps.push({ kind: "careers", url: new URL("/jobs", website).href });
  }

  if (links.contact) {
    followUps.push({ kind: "contact", url: links.contact });
  } else {
    followUps.push({ kind: "contact", url: new URL("/contact", website).href });
  }

  for (const url of links.other.slice(0, MAX_OTHER_FETCHES)) {
    followUps.push({ kind: "other", url });
  }

  let careersUrl: string | undefined;
  let contactUrl: string | undefined;

  for (const task of followUps) {
    if (fetchCount >= MAX_FETCHES) break;
    if (task.kind === "careers" && careersUrl) continue;
    if (task.kind === "contact" && contactUrl) continue;

    const response = await safeFetch(task.url);
    if (!response || response.status !== 200) continue;

    const resolvedUrl = response.finalUrl ?? task.url;
    if (task.kind === "careers" && !careersUrl) careersUrl = resolvedUrl;
    if (task.kind === "contact" && !contactUrl) contactUrl = resolvedUrl;

    emails.push(...(await hiringEmailsFromPage(response.body, job.company)));
  }

  const result: CompanyLookup = {
    website,
    emails: sortAndDedupeEmails(emails, website),
    how,
  };
  if (careersUrl) result.careersUrl = careersUrl;
  if (contactUrl) result.contactUrl = contactUrl;
  return result;
}
