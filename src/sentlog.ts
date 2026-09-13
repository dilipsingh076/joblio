import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { withFileLock, writeJsonAtomic } from "./atomic.js";
import { dataDir } from "./paths.js";

/**
 * Every address this app has written to, kept apart from the job records.
 *
 * The duplicate-send guard used to read `sentAt` off the job rows, which quietly tied a
 * safety property to whether the row still existed. Deleting a batch of jobs — a
 * reasonable, ordinary thing to do while tidying up out-of-field roles — silently
 * removed the app's memory of having already applied, and 15 recruiters became eligible
 * for a second letter about a job they had already been written to about.
 *
 * That happened here, twice: the rows were deleted, restoring them was not wanted, and
 * the protection should never have depended on them in the first place. Tidying your
 * job list is not the same as saying "write to these people again".
 *
 * So this is a one-way ledger. Nothing removes an entry, it holds no job id and no role,
 * and it is not a copy of anything in the tracker — only the address and when it was
 * last written to. Deleting a job now loses the job, as it should, and keeps the promise
 * not to pester the person.
 */

/**
 * Resolved per call, not once at import.
 *
 * The ledger is the one file a test must never write to for real, and a constant here made that
 * impossible to arrange — see the note on `dataDir()`.
 */
const logFile = (): string => join(dataDir(), "sent-addresses.json");

export interface SentEntry {
  /** Lower-cased, so a recruiter is one recruiter regardless of how it was typed. */
  address: string;
  /** ISO timestamp of the most recent send to this address. */
  lastSentAt: string;
  /** How many times in total. Useful when judging whether to nudge again. */
  count: number;
}

function key(address: string): string {
  return address.trim().toLowerCase();
}

async function read(): Promise<SentEntry[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(logFile(), "utf8"));
    return Array.isArray(parsed) ? (parsed as SentEntry[]) : [];
  } catch {
    return [];
  }
}

/** Records a send. Called after the message is accepted, never before. */
export async function record(address: string, at = new Date().toISOString()): Promise<void> {
  const id = key(address);
  if (!id) return;
  await withFileLock(logFile(), async () => {
    const entries = await read();
    const existing = entries.find((e) => e.address === id);
    if (existing) {
      // Keep the later of the two: a backfill must not move a real send backwards.
      if (Date.parse(at) > Date.parse(existing.lastSentAt)) existing.lastSentAt = at;
      existing.count++;
    } else {
      entries.push({ address: id, lastSentAt: at, count: 1 });
    }
    await writeJsonAtomic(logFile(), entries);
  });
}

/** When this address was last written to, if ever. */
export async function lastSentTo(address: string): Promise<string | undefined> {
  const id = key(address);
  const entries = await read();
  return entries.find((e) => e.address === id)?.lastSentAt;
}

/** The whole ledger, for the cooldown check and for showing what is on record. */
export async function all(): Promise<SentEntry[]> {
  return read();
}

/**
 * Adds addresses the ledger missed.
 *
 * The ledger starts empty on an existing installation, so without this the guard would
 * have no memory of any application sent before it existed. Only ever adds, and never
 * moves a timestamp later, so running it twice is harmless.
 */
export async function backfill(
  sends: Array<{ address: string | undefined; sentAt: string | undefined }>,
): Promise<number> {
  const wanted = new Map<string, string>();
  for (const send of sends) {
    if (!send.address || !send.sentAt) continue;
    const id = key(send.address);
    const existing = wanted.get(id);
    if (!existing || Date.parse(send.sentAt) > Date.parse(existing)) wanted.set(id, send.sentAt);
  }

  return withFileLock(logFile(), async () => {
    const entries = await read();
    const known = new Set(entries.map((e) => e.address));
    let added = 0;
    for (const [address, lastSentAt] of wanted) {
      if (known.has(address)) continue;
      entries.push({ address, lastSentAt, count: 1 });
      added++;
    }
    if (added > 0) await writeJsonAtomic(logFile(), entries);
    return added;
  });
}

/**
 * Rebuilds the ledger from whatever job history can be found.
 *
 * This file is the only thing standing between you and writing to the same recruiter twice,
 * and it is a plain JSON file with no transactions behind it. If it is ever lost or corrupted,
 * the safe answer is not an empty ledger — an empty ledger silently re-opens every recruiter
 * you have ever written to.
 *
 * So: reconstruct it from every `sentAt` on record, across the live tracker and any backups or
 * exports sitting beside it. Over-inclusive on purpose. A false entry costs one held-back
 * application that can be sent a week later; a missing one costs a duplicate landing in a
 * recruiter's inbox.
 */
export async function repair(): Promise<{
  scanned: string[];
  sends: number;
  addresses: number;
  restored: number;
}> {
  const { readdir, readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { DATA_DIR } = await import("./paths.js");

  const candidates: string[] = [];
  try {
    for (const name of await readdir(DATA_DIR)) {
      // The live store, its rotated backups, and any dated export kept by hand.
      if (/^jobs.*\.(json|bak)$/i.test(name)) candidates.push(join(DATA_DIR, name));
    }
  } catch {
    // No data directory: nothing to rebuild from.
  }

  // The shape backfill() takes: present-but-undefined rather than optional.
  const sends: Array<{ address: string | undefined; sentAt: string | undefined }> = [];
  const scanned: string[] = [];
  for (const path of candidates) {
    try {
      const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
      const rows = Array.isArray(parsed) ? parsed : [];
      let found = 0;
      for (const row of rows as Array<{ sentAt?: string; contactEmail?: string }>) {
        if (row?.sentAt && row?.contactEmail) {
          sends.push({ address: row.contactEmail, sentAt: row.sentAt });
          found++;
        }
      }
      if (found > 0) scanned.push(`${path.split("/").pop()} (${found})`);
    } catch {
      // An unreadable or unrelated file is skipped rather than failing the repair.
    }
  }

  const restored = await backfill(sends);
  return {
    scanned,
    sends: sends.length,
    addresses: (await all()).length,
    restored,
  };
}
