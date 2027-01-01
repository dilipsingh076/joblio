import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isHosted } from "./auth.js";
import { database } from "./db.js";
import { checkAddress } from "./emailcheck.js";
import { extractEmails } from "./email-extract.js";
import { listProfiles } from "./profiles.js";
import { SAVED_TEXT_LIMIT, toText } from "./sources/types.js";
import * as store from "./store.js";
import type { JobRecord } from "./types.js";

/**
 * Checks jobs' apply links and removes dead or repeatedly blocked postings.
 *
 * - Alive (2xx/3xx after redirects): resets `linkFailures` to 0 and records `linkCheckedAt`. A job saved with
 *   only a feed's summary also gets the full description from the page just loaded.
 * - DEAD (404/410 or DNS ENOTFOUND, confirmed by a second probe after ~2.5 s): removed immediately
 *   across both profiles (remembered so it is not re-fetched).
 * - BLOCKED (401/403/429/451/5xx, 999, timeout or connection error after the same retry): adds one
 *   strike (`linkFailures += 1`); removed on the second consecutive strike.
 * - Bot-hostile boards (linkedin.com, indeed.com, indeed.ae and subdomains) are only removed when
 *   DEAD (404/410); a BLOCKED result there never counts as a strike.
 * - Jobs with status SENT, REPLIED, or REJECTED in any profile are never checked or auto-removed.
 *
 * CLI usage: tsx src/linkcheck.ts <report.json> [--apply]
 *            tsx src/linkcheck.ts --fill   (once: full descriptions for every job saved with only a summary)
 */

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const PROFILES = ["me", "coretechmx-solutions"] as const;
const PROTECTED_STATUSES = new Set(["SENT", "REPLIED", "REJECTED"]);
const BOT_HOSTILE_DOMAINS = ["linkedin.com", "indeed.com", "indeed.ae"] as const;

const CONCURRENCY = 8;
const TIMEOUT_MS = 15_000;
const DAY_MS = 86_400_000;
const RECHECK_AFTER_MS = 3 * DAY_MS;
const HOST_DELAY_MS = 3_000;
const RETRY_DELAY_MS = 2_500;
const MAX_URLS_PER_RUN = 400;

const CLOSED_RE =
  /no longer (accepting|available|open)|position (has been|is) (filled|closed)|job (is )?(closed|expired|no longer)|this (job|role|position|posting) (has expired|is closed|is no longer)|page (you are looking for )?(not found|doesn.t exist)/i;
const JUNK_LOCAL_RE = /^(no-?reply|do-?not-?reply|donotreply|privacy|abuse|postmaster|webmaster|sentry|support-?noreply)/i;
const JUNK_DOMAIN_RE = /(sentry|wixpress|example\.|schema\.org|w3\.org|googleapis|gstatic|cloudfront|greenhouse\.io|lever\.co|ashbyhq|workable\.com|linkedin\.com|indeed\.com|gravatar)/i;
/** Only addresses that plausibly take applications: hiring mailboxes or a named person, never support/legal/sales. */
const HIRING_LOCAL_RE = /(career|job|recruit|hiring|hire|talent|people|\bhr\b|^hr|resume|apply|application|work|join|team)/i;
const NOT_HIRING_RE = /(support|sales|help|security|privacy|legal|dpo|abuse|accommodat|supplier|press|media|billing|invoice|report|import|deals|info@|general|contact|hello|errors?|admin|marketing|partner)/i;

type Verdict = "alive" | "dead" | "blocked";

export interface FetchPageResult {
  status: number;
  body?: string;
  contentType?: string;
  errorCode?: string;
}

export type FetchPageFn = (url: string) => Promise<FetchPageResult | undefined>;

export interface LinkCheckOptions {
  fetchPage?: FetchPageFn;
  now?: () => number;
  apply?: boolean;
  /** Gap in ms between sequential requests to the same host (default 3000 ms). */
  delayMs?: number;
  /** Wait in ms before confirming a dead/blocked verdict with a second probe (default 2500 ms). */
  retryDelayMs?: number;
  /** Optional report JSON path used by the CLI entry point. */
  reportPath?: string;
}

export interface LinkCheckResult {
  checked: number;
  removed: number;
  struck: number;
  skipped: number;
}

interface Entry {
  job: JobRecord;
  profile: string;
}

interface Row {
  id: string;
  company: string;
  title: string;
  url: string;
  verdict: Verdict;
  reason: string;
  closedWording?: boolean;
  foundEmail?: string;
  applied: boolean;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export function isBotHostileHost(url: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  return BOT_HOSTILE_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

async function defaultFetchPage(url: string): Promise<FetchPageResult | undefined> {
  try {
    const response = await fetch(url, {
      headers: { "user-agent": UA, accept: "text/html,*/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const contentType = response.headers.get("content-type") ?? "";
    if (response.ok && /html|text/i.test(contentType)) {
      const body = (await response.text()).slice(0, 600_000);
      return { status: response.status, contentType, body };
    }
    return { status: response.status, contentType };
  } catch (error) {
    const causeCode = String((error as { cause?: { code?: string } } | null)?.cause?.code ?? "");
    const errCode = String((error as { code?: string } | null)?.code ?? "");
    const code = causeCode || errCode;
    if (code === "ENOTFOUND") return { status: 0, errorCode: "ENOTFOUND" };
    return undefined;
  }
}

async function singleProbe(
  url: string,
  fetchPage: FetchPageFn,
): Promise<{ verdict: Verdict; reason: string; body?: string; isHttpDead?: boolean }> {
  try {
    const response = await fetchPage(url);
    if (!response) return { verdict: "blocked", reason: "no answer" };
    if (response.errorCode === "ENOTFOUND") {
      return { verdict: "dead", reason: "domain does not exist", isHttpDead: false };
    }
    const { status, contentType, body } = response;
    if (status === 404 || status === 410) {
      return { verdict: "dead", reason: `HTTP ${status}`, isHttpDead: true };
    }
    if (status >= 200 && status < 400) {
      if (contentType && !/html|text/i.test(contentType)) {
        return { verdict: "alive", reason: `HTTP ${status} (${contentType.split(";")[0]})` };
      }
      return { verdict: "alive", reason: `HTTP ${status}`, body };
    }
    return {
      verdict: "blocked",
      reason: status > 0 ? `HTTP ${status}` : response.errorCode || "no answer",
    };
  } catch (error) {
    const causeCode = String((error as { cause?: { code?: string } } | null)?.cause?.code ?? "");
    const errCode = String((error as { code?: string } | null)?.code ?? "");
    const code = causeCode || errCode;
    if (code === "ENOTFOUND") return { verdict: "dead", reason: "domain does not exist", isHttpDead: false };
    return { verdict: "blocked", reason: code || "no answer" };
  }
}

async function probe(
  url: string,
  fetchPage: FetchPageFn,
  retryDelayMs: number,
): Promise<{ verdict: Verdict; reason: string; body?: string; isHttpDead?: boolean }> {
  const first = await singleProbe(url, fetchPage);
  if (first.verdict === "alive") return first;

  await sleep(retryDelayMs);
  const second = await singleProbe(url, fetchPage);
  if (second.verdict === "alive") return second;
  if (first.verdict === "dead" && second.verdict === "dead") {
    return {
      verdict: "dead",
      reason: second.reason,
      isHttpDead: Boolean(first.isHttpDead && second.isHttpDead),
    };
  }
  return { verdict: "blocked", reason: second.reason };
}

async function pickEmail(body: string, company: string): Promise<string | undefined> {
  const found = extractEmails(body, body.replace(/<[^>]+>/g, " "))
    .map((e) => e.toLowerCase())
    .filter((e) => {
      const [local, domain] = e.split("@") as [string, string];
      if (JUNK_LOCAL_RE.test(local) || JUNK_DOMAIN_RE.test(domain) || /^[0-9a-f]{16,}$/.test(local) || /^errors?\./.test(domain)) return false;
      return HIRING_LOCAL_RE.test(local) && !NOT_HIRING_RE.test(local);
    });
  const token = company.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 6);
  // An address on the company's own domain is the most likely real contact.
  found.sort((a, b) => Number(b.includes(token)) - Number(a.includes(token)));
  for (const email of found) {
    const result = await checkAddress(email);
    if (result === "ok" || result === "unknown") return email;
  }
  return undefined;
}

/** Shorter than this, a saved post is a feed's summary: too little to match skills or years on. */
const SUMMARY_LENGTH = 600;

/** The description in a page's own JobPosting data, when the page is about exactly one job. */
export function postingDescription(body: string): string | undefined {
  const postings: string[] = [];
  for (const [, json] of body.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let data: unknown;
    try {
      data = JSON.parse(json!);
    } catch {
      continue;
    }
    const graph = (data as { "@graph"?: unknown } | null)?.["@graph"];
    for (const node of Array.isArray(data) ? data : Array.isArray(graph) ? graph : [data]) {
      const { "@type": type, description } = (node ?? {}) as { "@type"?: unknown; description?: unknown };
      if (type === "JobPosting" && typeof description === "string") postings.push(description);
    }
  }
  return postings.length === 1 ? toText(postings[0]!).slice(0, SAVED_TEXT_LIMIT) : undefined;
}

export interface FillResult {
  short: number;
  filled: number;
  /** The page did not answer, or does not describe exactly one job. Left as it is. */
  unread: number;
}

/**
 * Reads the page of every open job saved with only a feed's summary, now rather than over several daily link
 * checks. It only adds text: a page that is gone or refuses is left for the link check to judge.
 */
export async function fillShortDescriptions(
  options: { fetchPage?: FetchPageFn; delayMs?: number; onProgress?: (done: number, total: number) => void } = {},
): Promise<FillResult> {
  const fetchPage = options.fetchPage ?? defaultFetchPage;
  const delayMs = options.delayMs ?? HOST_DELAY_MS;
  const applied = protectedJobIds();
  const byHost = new Map<string, Map<string, Entry>>();
  for (const { id: profile } of listProfiles()) {
    for (const job of await store.load(profile, { shared: true })) {
      if (applied.has(job.id) || (job.raw?.length ?? 0) >= SUMMARY_LENGTH) continue;
      const url = job.applyUrl?.trim() ?? "";
      if (!/^https?:\/\//i.test(url) || !URL.canParse(url) || isBotHostileHost(url)) continue;
      const host = new URL(url).host.toLowerCase();
      if (!byHost.has(host)) byHost.set(host, new Map());
      byHost.get(host)!.set(job.id, { job, profile });
    }
  }
  const total = [...byHost.values()].reduce((sum, entries) => sum + entries.size, 0);
  const result: FillResult = { short: total, filled: 0, unread: 0 };
  let done = 0;
  await Promise.all(
    [...byHost.values()].map(async (entries) => {
      let refusals = 0;
      for (const { job, profile } of entries.values()) {
        // A site that keeps refusing is asking to be left alone.
        const page = refusals < 3 ? await singleProbe(job.applyUrl!, fetchPage) : undefined;
        refusals = page?.verdict === "blocked" ? refusals + 1 : page ? 0 : refusals;
        const full = page?.body ? postingDescription(page.body) : undefined;
        if (full && full.length > (job.raw?.length ?? 0)) {
          await store.update(job.id, { raw: full }, profile);
          result.filled++;
        } else {
          result.unread++;
        }
        options.onProgress?.(++done, total);
        if (page && delayMs > 0) await sleep(delayMs);
      }
    }),
  );
  return result;
}

function protectedJobIds(): Set<string> {
  const db = database();
  const rows = db
    .prepare("SELECT DISTINCT job_id FROM applications WHERE status IN ('SENT', 'REPLIED', 'REJECTED')")
    .all();
  return new Set(rows.map((row) => row.job_id as string));
}

function checkedTimestamp(job: JobRecord): number {
  if (!job.linkCheckedAt) return -Infinity;
  const ms = Date.parse(job.linkCheckedAt);
  return Number.isFinite(ms) ? ms : -Infinity;
}

export async function runLinkCheck(options: LinkCheckOptions = {}): Promise<LinkCheckResult> {
  const fetchPage = options.fetchPage ?? defaultFetchPage;
  const nowMs = (options.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const apply = options.apply === true;
  const hostDelayMs = options.delayMs ?? HOST_DELAY_MS;
  const retryDelayMs =
    options.retryDelayMs ??
    (options.delayMs === undefined ? RETRY_DELAY_MS : Math.min(options.delayMs, RETRY_DELAY_MS));
  const reportPath = options.reportPath;

  const allProfiles = listProfiles().map((p) => p.id);
  const existingProfileIds = new Set(allProfiles);
  const targetProfiles = isHosted() ? allProfiles : PROFILES.filter((p) => existingProfileIds.has(p));
  const protectedIds = protectedJobIds();

  const seen = new Map<string, Entry>();
  for (const profile of targetProfiles) {
    for (const job of await store.load(profile, { shared: true })) {
      if (!seen.has(job.id)) seen.set(job.id, { job, profile });
      if (PROTECTED_STATUSES.has(job.status)) protectedIds.add(job.id);
    }
  }

  let skipped = 0;
  const eligible: Entry[] = [];
  for (const entry of seen.values()) {
    const rawUrl = entry.job.applyUrl?.trim() ?? "";
    if (!/^https?:\/\//i.test(rawUrl)) continue;
    try {
      new URL(rawUrl);
    } catch {
      continue;
    }
    if (protectedIds.has(entry.job.id)) {
      skipped++;
      continue;
    }
    const lastMs = checkedTimestamp(entry.job);
    if (Number.isFinite(lastMs) && nowMs - lastMs <= RECHECK_AFTER_MS) {
      skipped++;
      continue;
    }
    eligible.push(entry);
  }

  eligible.sort((a, b) => checkedTimestamp(a.job) - checkedTimestamp(b.job));
  const todo = eligible.slice(0, MAX_URLS_PER_RUN);
  if (eligible.length > MAX_URLS_PER_RUN) {
    skipped += eligible.length - MAX_URLS_PER_RUN;
  }

  if (reportPath) console.log(`checking ${todo.length} links`);

  const byHost = new Map<string, Entry[]>();
  for (const entry of todo) {
    const host = new URL(entry.job.applyUrl!).host.toLowerCase();
    const list = byHost.get(host);
    if (list) list.push(entry);
    else byHost.set(host, [entry]);
  }

  const hostGroups = [...byHost.values()];
  const rows: Row[] = [];
  const toRemoveIds: string[] = [];
  const removeSet = new Set<string>();
  let checked = 0;
  let struck = 0;
  let nextHost = 0;

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, hostGroups.length) }, async () => {
      while (nextHost < hostGroups.length) {
        const group = hostGroups[nextHost++]!;
        for (let i = 0; i < group.length; i++) {
          if (i > 0 && hostDelayMs > 0) await sleep(hostDelayMs);
          const entry = group[i]!;
          const { job } = entry;
          const url = job.applyUrl!;
          const result = await probe(url, fetchPage, retryDelayMs);
          checked++;

          const botHostile = isBotHostileHost(url);
          const removableDead = result.verdict === "dead" && (!botHostile || Boolean(result.isHttpDead));

          if (result.verdict === "alive") {
            if (apply) {
              const saved = job.raw?.length ?? 0;
              const full = saved < SUMMARY_LENGTH && result.body ? postingDescription(result.body) : undefined;
              await store.update(
                job.id,
                { linkCheckedAt: nowIso, linkFailures: 0, ...(full && full.length > saved ? { raw: full } : {}) },
                entry.profile,
              );
            }
          } else if (removableDead) {
            toRemoveIds.push(job.id);
            removeSet.add(job.id);
          } else if (botHostile) {
            // Bot-hostile big boards never accumulate strikes from blocked/transient errors.
            if (apply) {
              await store.update(job.id, { linkCheckedAt: nowIso }, entry.profile);
            }
          } else {
            const nextFailures = (job.linkFailures ?? 0) + 1;
            if (nextFailures >= 2) {
              toRemoveIds.push(job.id);
              removeSet.add(job.id);
            } else {
              struck++;
              if (apply) {
                await store.update(job.id, { linkCheckedAt: nowIso, linkFailures: nextFailures }, entry.profile);
              }
            }
          }

          if (reportPath) {
            const row: Row = {
              id: job.id,
              company: job.company,
              title: job.role,
              url,
              verdict: result.verdict,
              reason: result.reason,
              applied: false,
            };
            if (result.body) {
              row.closedWording = CLOSED_RE.test(result.body.replace(/<[^>]+>/g, " ").slice(0, 20_000));
              if (!job.contactEmail?.trim()) row.foundEmail = await pickEmail(result.body, job.company);
            }
            rows.push(row);
            if (rows.length % 50 === 0) console.log(`  ${rows.length}/${todo.length}`);
          }
        }
      }
    }),
  );

  let removed = 0;
  if (toRemoveIds.length > 0) {
    if (apply) {
      // Re-check protected statuses right before deletion so concurrent Inbox activity is never lost.
      const stillProtected = protectedJobIds();
      const removableIds = toRemoveIds.filter((id) => !stillProtected.has(id));
      removed = removableIds.length;
      if (removableIds.length > 0) {
        for (const profile of targetProfiles) {
          await store.remove(removableIds, {}, profile);
        }
      }
    } else {
      removed = toRemoveIds.length;
    }
  }

  if (reportPath) {
    const aliveCount = rows.filter((r) => r.verdict === "alive").length;
    const deadCount = rows.filter((r) => r.verdict === "dead").length;
    const blockedCount = rows.filter((r) => r.verdict === "blocked").length;
    const closedCount = rows.filter((r) => r.closedWording).length;
    const withEmail = rows.filter((r) => r.foundEmail);
    console.log(
      `alive ${aliveCount}, dead ${deadCount} (removable ${removed}), blocked ${blockedCount}, ` +
        `closed-wording ${closedCount}, emails found ${withEmail.length}`,
    );
    await writeFile(reportPath, JSON.stringify(rows, null, 2));
    if (apply) {
      for (const row of withEmail) {
        const entry = seen.get(row.id);
        if (entry && !removeSet.has(row.id)) {
          await store.update(row.id, { contactEmail: row.foundEmail }, entry.profile);
        }
      }
      console.log(`applied: ${withEmail.length} emails saved, ${removed} dead/blocked jobs removed`);
    }
  }

  return { checked, removed, struck, skipped };
}

async function main(): Promise<void> {
  if (process.argv.includes("--fill")) {
    const onProgress = (done: number, total: number) => {
      if (done % 50 === 0 || done === total) console.log(`  ${done}/${total}`);
    };
    const { short, filled, unread } = await fillShortDescriptions({ onProgress });
    console.log(`${short} short posts: ${filled} filled, ${unread} left as they were`);
    return;
  }
  const reportPath = process.argv[2];
  const apply = process.argv.includes("--apply");
  if (!reportPath) throw new Error("usage: tsx src/linkcheck.ts <report.json> [--apply]");
  await runLinkCheck({ apply, reportPath });
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
