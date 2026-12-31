import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isHosted } from "../auth.js";
import { writeJsonAtomic, withFileLock } from "../atomic.js";
import { DEFAULT_PROFILE_ID } from "../db.js";
import { jobId } from "../id.js";
import { dataDirFor } from "../paths.js";
import {
  applyFilters,
  looksRemote,
  type FetchOptions,
  type JobSource,
  type SourceListing,
  type SourceResult,
} from "./types.js";

/**
 * Listings captured from job portals by the browser extension.
 *
 * Every other source pulls: we call somebody's API and they answer. This one is
 * pushed — the extension reads a page the user is already looking at, in their own
 * browser, under their own login, and posts the rows here. That is the only way to
 * reach LinkedIn and Indeed, which between them hold most of the market and publish
 * no free API.
 *
 * Putting the browser on the user's machine rather than on the server is the whole
 * point of the design. A server-side browser would mean users typing their LinkedIn
 * password into something we control, and their session cookies sitting on our disk;
 * one breach would hand over every account. Here we never see a credential, and the
 * traffic to LinkedIn comes from the user's own browser and session rather than from
 * a datacenter IP that gets challenged and then locked.
 *
 * Behind the shared JobSource interface, so imported rows go through exactly the
 * same dedupe, ranking, fit gate and preview-then-save path as the ATS boards. The
 * extension gets no privileged route into the tracker.
 */

const importFile = (profileId = DEFAULT_PROFILE_ID) => join(dataDirFor(profileId), "imported.json");

/** A captured listing is dropped after this. Postings close, and a stale row is not an opening. */
const MAX_AGE_DAYS = 21;

/** One page of results is ~25 rows. A cap that a real page cannot reach, so a bug cannot flood the store. */
const MAX_ROWS_PER_IMPORT = 200;

/** Beyond this the store is trimmed oldest-first. */
const MAX_STORED = 2000;

export const PORTALS = ["linkedin", "indeed"] as const;
export type Portal = (typeof PORTALS)[number];

const PORTAL_NAMES: Record<Portal, string> = {
  linkedin: "LinkedIn",
  indeed: "Indeed",
};

export interface ImportedListing {
  id: string;
  company: string;
  role: string;
  location?: string;
  remote: boolean;
  applyUrl?: string;
  excerpt: string;
  postedAt?: string;
  portal: Portal;
  /** When the extension captured it, which is what expiry is measured from. */
  importedAt: string;
}

/**
 * What the extension is allowed to send.
 *
 * Deliberately narrower than SourceListing. Notably absent: contactEmail. Every
 * field here was read out of a page's DOM, which is employer-written text we do not
 * control, and an address from that source must never become something the sender
 * will mail. Imported roles apply by link, always.
 */
export interface IncomingRow {
  company?: unknown;
  role?: unknown;
  location?: unknown;
  applyUrl?: unknown;
  excerpt?: unknown;
  postedAt?: unknown;
}

const LIMITS = { company: 120, role: 200, location: 120, excerpt: 1200 } as const;

function text(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  // Collapse whitespace: scraped cards arrive full of newlines and padding from
  // the page's layout, and "Senior\n  Engineer" must not read as a different role
  // from "Senior Engineer" when ids are derived from it.
  return value.replace(/\s+/g, " ").trim().slice(0, limit);
}

/**
 * Only ordinary web links survive.
 *
 * This value ends up as an href in the tracker UI and in the link queue, so a
 * `javascript:` or `data:` URL read off a page would be a script injection with a
 * user click behind it. An allowlist of two schemes is the whole check.
 */
function safeUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2000) return undefined;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/** A page's "3 days ago" is not a date. Only a real timestamp is kept. */
function safeDate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return undefined;
  // A posting dated in the future, or before this decade, is a parse error rather
  // than a fact about the job.
  const now = Date.now();
  if (ms > now + 86_400_000 || ms < Date.parse("2020-01-01")) return undefined;
  return new Date(ms).toISOString();
}

export interface ImportOutcome {
  /** Rows that are now in the store because of this call. */
  added: number;
  /** Rows that were already held, matched on id. */
  duplicates: number;
  /** Rows thrown away, with the reason, so a broken selector is visible rather than silent. */
  rejected: Array<{ reason: string; count: number }>;
  /** Everything currently held for this portal. */
  storedForPortal: number;
  total: number;
}

export function isPortal(value: unknown): value is Portal {
  return typeof value === "string" && (PORTALS as readonly string[]).includes(value);
}

async function readStore(profileId = DEFAULT_PROFILE_ID): Promise<ImportedListing[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(importFile(profileId), "utf8"));
    return Array.isArray(parsed) ? (parsed as ImportedListing[]) : [];
  } catch {
    return [];
  }
}

function isFresh(listing: ImportedListing, now: number): boolean {
  const age = (now - Date.parse(listing.importedAt)) / 86_400_000;
  return !Number.isFinite(age) || age <= MAX_AGE_DAYS;
}

/**
 * Validates and stores what the extension captured.
 *
 * Under the file lock, because the extension fires once per page and a user
 * scrolling quickly through search results produces overlapping calls — the same
 * read-modify-write race that lost 7 of 8 edits to the job store before atomic.ts.
 */
export async function importListings(
  portal: Portal,
  rows: unknown,
  profileId = DEFAULT_PROFILE_ID,
): Promise<ImportOutcome> {
  if (!Array.isArray(rows)) throw new Error("rows must be an array");
  if (rows.length > MAX_ROWS_PER_IMPORT) {
    throw new Error(`too many rows: ${rows.length} (limit ${MAX_ROWS_PER_IMPORT})`);
  }

  const reasons = new Map<string, number>();
  const reject = (reason: string) => reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  const file = importFile(profileId);

  return withFileLock(file, async () => {
    const now = Date.now();
    const stored = (await readStore(profileId)).filter((l) => isFresh(l, now));
    const byId = new Map(stored.map((l) => [l.id, l]));
    const before = byId.size;
    let duplicates = 0;

    for (const raw of rows) {
      if (typeof raw !== "object" || raw === null) {
        reject("not an object");
        continue;
      }
      const row = raw as IncomingRow;
      const company = text(row.company, LIMITS.company);
      const role = text(row.role, LIMITS.role);
      // Both are needed: the id is derived from them, and a row with neither is a
      // sign the page's markup changed rather than a job worth keeping.
      if (!company || !role) {
        reject(!company && !role ? "no company or role" : !company ? "no company" : "no role");
        continue;
      }

      const id = jobId(company, role);
      if (byId.has(id)) {
        duplicates++;
        continue;
      }

      const location = text(row.location, LIMITS.location);
      const excerpt = text(row.excerpt, LIMITS.excerpt);
      byId.set(id, {
        id,
        company,
        role,
        location: location || undefined,
        remote: looksRemote(location, role, excerpt),
        applyUrl: safeUrl(row.applyUrl),
        excerpt,
        postedAt: safeDate(row.postedAt),
        portal,
        importedAt: new Date(now).toISOString(),
      });
    }

    // Newest first, then trimmed, so the cap drops the oldest rather than whatever
    // happens to sit at the end of the file.
    const all = [...byId.values()]
      .sort((a, b) => Date.parse(b.importedAt) - Date.parse(a.importedAt))
      .slice(0, MAX_STORED);
    await writeJsonAtomic(file, all);

    return {
      added: byId.size - before,
      duplicates,
      rejected: [...reasons].map(([reason, count]) => ({ reason, count })),
      storedForPortal: all.filter((l) => l.portal === portal).length,
      total: all.length,
    };
  });
}

/** What is held right now, per portal — for the Sources screen and the extension popup. */
export async function importStatus(profileId = DEFAULT_PROFILE_ID): Promise<{
  total: number;
  perPortal: Array<{ portal: Portal; name: string; count: number; newest?: string }>;
}> {
  const now = Date.now();
  const stored = (await readStore(profileId)).filter((l) => isFresh(l, now));
  return {
    total: stored.length,
    perPortal: PORTALS.map((portal) => {
      const mine = stored.filter((l) => l.portal === portal);
      return {
        portal,
        name: PORTAL_NAMES[portal],
        count: mine.length,
        newest: mine[0]?.importedAt,
      };
    }),
  };
}

/** Forgets everything captured. The user's own data, so they can clear it. */
export async function clearImported(
  portal?: Portal,
  profileId = DEFAULT_PROFILE_ID,
): Promise<number> {
  const file = importFile(profileId);
  return withFileLock(file, async () => {
    const stored = await readStore(profileId);
    const keep = portal ? stored.filter((l) => l.portal !== portal) : [];
    await writeJsonAtomic(file, keep);
    return stored.length - keep.length;
  });
}

export const importedSource: JobSource = {
  key: "imported",
  label: "LinkedIn & Indeed (browser extension)",
  description:
    "Roles captured from job pages you visit, by the extension running in your own browser. " +
    "Nothing is scraped from a server and no login of yours is ever seen here — these portals " +
    "publish no free API, so this is the only way to reach them. They apply by link.",
  carriesEmail: false,
  freshDays: MAX_AGE_DAYS,

  async fetch(options: FetchOptions): Promise<SourceResult> {
    if (isHosted() && !options.profileId) {
      return { listings: [], notes: ["skipped in central hosted fetch (per-user source)"] };
    }
    const now = Date.now();
    const stored = (await readStore(options.profileId ?? DEFAULT_PROFILE_ID)).filter((l) => isFresh(l, now));

    const listings: SourceListing[] = stored.map((l) => ({
      id: l.id,
      company: l.company,
      role: l.role,
      location: l.location,
      remote: l.remote,
      // No contactEmail, ever. See IncomingRow.
      applyUrl: l.applyUrl,
      sourceKey: `imported:${l.portal}`,
      sourceName: PORTAL_NAMES[l.portal],
      sourceUrl: l.applyUrl ?? "",
      excerpt: l.excerpt,
      // The capture time, not the posting date, is what freshness is judged on:
      // the portals show "3 days ago" rather than a date, so postedAt is usually absent.
      postedAt: l.postedAt ?? l.importedAt,
    }));

    const notes: string[] = [];
    if (stored.length === 0) {
      notes.push(
        "nothing captured yet — install the extension in extension/, then open a LinkedIn or " +
          "Indeed job search and the roles on the page will appear here",
      );
    } else {
      const counts = PORTALS.map((p) => ({ p, n: stored.filter((l) => l.portal === p).length }))
        .filter((c) => c.n > 0)
        .map((c) => `${PORTAL_NAMES[c.p]} ${c.n}`);
      notes.push(`${counts.join(", ")} — captured in your browser, kept for ${MAX_AGE_DAYS} days`);
    }

    return { listings: applyFilters(listings, options), notes };
  },
};
