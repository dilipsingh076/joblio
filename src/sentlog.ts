import { isHosted } from "./auth.js";
import { database } from "./db.js";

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

async function read(profileId?: string): Promise<SentEntry[]> {
  if (isHosted() && profileId) {
    return database()
      .prepare(
        `SELECT address, MAX(COALESCE(sent_at, created_at)) AS last_sent_at, COUNT(*) AS count
         FROM send_events
         WHERE profile_id = ? AND status = 'sent'
         GROUP BY address`,
      )
      .all(profileId)
      .map((row) => ({
        address: row.address as string,
        lastSentAt: row.last_sent_at as string,
        count: Number(row.count),
      }));
  }
  return database()
    .prepare("SELECT address, last_sent_at, count FROM sent_addresses")
    .all()
    .map((row) => ({ address: row.address as string, lastSentAt: row.last_sent_at as string, count: Number(row.count) }));
}

/** Records a send. Called after the message is accepted, never before. */
export async function record(address: string, at = new Date().toISOString()): Promise<void> {
  const id = key(address);
  if (!id) return;
  // Keep the later time: a backfill must not move a real send backwards.
  database()
    .prepare(
      `INSERT INTO sent_addresses VALUES (?,?,1) ON CONFLICT(address) DO UPDATE SET
         last_sent_at = max(last_sent_at, excluded.last_sent_at), count = count + 1`,
    )
    .run(id, at);
}

/** When this address was last written to, if ever. */
export async function lastSentTo(address: string, profileId?: string): Promise<string | undefined> {
  if (isHosted() && profileId) {
    const row = database()
      .prepare(
        `SELECT MAX(COALESCE(sent_at, created_at)) AS last_sent_at
         FROM send_events
         WHERE profile_id = ? AND address = ? AND status IN ('reserved', 'sent')`,
      )
      .get(profileId, key(address));
    const val = row?.last_sent_at;
    return typeof val === "string" && val ? val : undefined;
  }
  const row = database().prepare("SELECT last_sent_at FROM sent_addresses WHERE address = ?").get(key(address));
  return row?.last_sent_at as string | undefined;
}

/** The whole ledger, for the cooldown check and for showing what is on record. */
export async function all(profileId?: string): Promise<SentEntry[]> {
  return read(profileId);
}

/**
 * Adds addresses the ledger missed. Only ever adds, and never moves a timestamp,
 * so running it twice is harmless.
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

  const insert = database().prepare("INSERT OR IGNORE INTO sent_addresses VALUES (?,?,1)");
  let added = 0;
  for (const [address, lastSentAt] of wanted) added += Number(insert.run(address, lastSentAt).changes);
  return added;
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
  const { dataDir } = await import("./paths.js");
  const dir = dataDir();

  const candidates: string[] = [];
  try {
    for (const name of await readdir(dir)) {
      // The live store, its rotated backups, and any dated export kept by hand.
      if (/^jobs.*\.(json|bak|migrated)$/i.test(name)) candidates.push(join(dir, name));
    }
  } catch {
    // No data directory: nothing to rebuild from.
  }

  // The shape backfill() takes: present-but-undefined rather than optional.
  const sends: Array<{ address: string | undefined; sentAt: string | undefined }> = [];
  const scanned: string[] = [];
  for (const row of database()
    .prepare(
      "SELECT j.email, a.sent_at FROM applications a JOIN jobs j ON j.id = a.job_id WHERE a.sent_at IS NOT NULL",
    )
    .all()) {
    sends.push({ address: row.email as string, sentAt: row.sent_at as string });
  }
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
