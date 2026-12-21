import { checkAddress } from "./emailcheck.js";
import { extractEmails } from "./email-extract.js";

/**
 * Picks an address that plausibly takes job applications out of a web page.
 * Hiring mailboxes (careers@, jobs@, recruiting@, hr@, talent@…) or a named person are accepted;
 * support, sales, security, legal, accessibility and tracking addresses are not.
 */

const JUNK_LOCAL_RE = /^(no-?reply|do-?not-?reply|donotreply|privacy|abuse|postmaster|webmaster|sentry|support-?noreply)/i;
const JUNK_DOMAIN_RE = /(sentry|wixpress|example\.|schema\.org|w3\.org|googleapis|gstatic|cloudfront|greenhouse\.io|lever\.co|ashbyhq|workable\.com|linkedin\.com|indeed\.com|gravatar)/i;
const HIRING_LOCAL_RE = /(career|job|recruit|hiring|hire|talent|people|\bhr\b|^hr|resume|apply|application|work|join)/i;
const NOT_HIRING_RE = /(support|sales|help|security|privacy|legal|dpo|abuse|accommodat|accessib|supplier|press|media|billing|invoice|report|import|deals|info@|general|contact|hello|errors?|admin|marketing|partner|fraud|feedback|^team$)/i;

/** True for an address that should never be used to apply. */
export function isHiringAddress(email: string): boolean {
  const [local, domain] = email.toLowerCase().split("@");
  if (!local || !domain) return false;
  if (JUNK_LOCAL_RE.test(local) || JUNK_DOMAIN_RE.test(domain) || /^[0-9a-f]{16,}$/.test(local) || /^errors?\./.test(domain)) return false;
  return HIRING_LOCAL_RE.test(local) && !NOT_HIRING_RE.test(local);
}

/** Hiring-quality, deliverable addresses found in a page, best first (company's own domain first). */
export async function hiringEmailsFromPage(body: string, company: string): Promise<string[]> {
  const found = extractEmails(body, body.replace(/<[^>]+>/g, " "))
    .map((e) => e.toLowerCase())
    .filter(isHiringAddress);
  const token = company.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 6);
  found.sort((a, b) => Number(b.includes(token)) - Number(a.includes(token)));
  const good: string[] = [];
  for (const email of new Set(found)) {
    const result = await checkAddress(email);
    if (result === "ok" || result === "unknown") good.push(email);
  }
  return good;
}
