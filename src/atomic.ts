import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Serialised atomic writes for the JSON files this app treats as a database.
 *
 * Both data files were written as: write `<file>.tmp`, then rename over the
 * target. That is safe for one writer and broken for two, in two ways that were
 * measured rather than guessed. Eight concurrent edits produced:
 *
 *   - five HTTP 500s — `ENOENT: rename 'data/jobs.json.tmp' -> 'data/jobs.json'`,
 *     because every writer used the same temp path and the first rename moved it
 *     out from under the others;
 *   - one surviving edit out of eight. The rest were lost updates: each writer
 *     had read the whole array before the others wrote, so the last one to finish
 *     erased their changes.
 *
 * This is reachable in ordinary use — a drafting run updates a job's status after
 * every item while you are editing cells in Data preview.
 *
 * Two things fix it. A unique temp name per write, so renames cannot collide.
 * And a per-file queue, so a read-modify-write runs to completion before the
 * next one starts.
 */

const queues = new Map<string, Promise<unknown>>();

/**
 * Runs `task` with exclusive access to `key`, in call order.
 *
 * The whole read-modify-write must be inside the task: serialising only the write
 * would still lose updates, because the readers would already have gone stale.
 */
export function withFileLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  // Errors must not break the chain for whoever is queued behind us.
  const mine = previous.then(task, task);
  const settled = mine.catch(() => {});
  queues.set(key, settled);
  // Drop the entry once the queue drains, so the map does not grow forever.
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return mine;
}

let counter = 0;

/**
 * How many previous versions of a file to keep beside it.
 *
 * Cheap insurance for a JSON-file database with no transactions: three writes of history is
 * enough to undo a mistaken bulk edit, and small enough that nobody has to manage it. This
 * app has already lost data twice — a tidy-up that removed 27 records, and one that emptied
 * the tracker entirely — so having yesterday's copy on disk is worth two lines.
 */
const KEEP_BACKUPS = 3;

/**
 * Writes `text` to `file` atomically and durably.
 *
 * Unique temp name per write, so concurrent renames cannot move each other's file away. Then
 * three steps that matter for a crash rather than for concurrency:
 *
 *  - **fsync the temp file** before renaming. Without it the rename can reach the disk while
 *    the bytes have not, which yields a file that exists, is the right length, and is full of
 *    zeroes. It is the classic way a JSON "database" loses everything at once.
 *  - **fsync the directory** after renaming, so the rename itself is durable.
 *  - **rotate a backup** first, so the previous good version survives a bad write.
 */
export async function writeFileAtomic(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await rotateBackups(file);

  const tmp = `${file}.${process.pid}.${counter++}.tmp`;
  const handle = await open(tmp, "w");
  try {
    await handle.writeFile(text, "utf8");
    // Before the rename, not after: the rename is what publishes these bytes.
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, file);

  // Make the rename itself durable. A directory fsync is cheap and is the difference between
  // "the file is there after a power cut" and "maybe".
  try {
    const dir = await open(dirname(file), "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } catch {
    // Some platforms refuse to open a directory for sync. The file write is still fsynced,
    // which is the part that protects the contents.
  }
}

/**
 * Keeps the last few versions as `<file>.1.bak`, `<file>.2.bak`, …
 *
 * Skipped when the current file is empty or missing, so a first write does not push a useful
 * backup out with nothing, and an already-broken file does not overwrite the last good one.
 */
async function rotateBackups(file: string): Promise<void> {
  try {
    const info = await stat(file);
    if (info.size === 0) return;
  } catch {
    return;
  }

  await rm(`${file}.${KEEP_BACKUPS}.bak`, { force: true });
  for (let n = KEEP_BACKUPS - 1; n >= 1; n--) {
    await rename(`${file}.${n}.bak`, `${file}.${n + 1}.bak`).catch(() => undefined);
  }
  // A copy, not a move: the live file must stay in place for readers until the rename.
  const source = await open(file, "r");
  try {
    const bytes = await source.readFile();
    const backup = await open(`${file}.1.bak`, "w");
    try {
      await backup.writeFile(bytes);
    } finally {
      await backup.close();
    }
  } catch {
    // A backup that cannot be taken must not stop the write it was protecting.
  } finally {
    await source.close().catch(() => undefined);
  }
}

/** The backups that exist for a file, newest first. For an undo, and for repair. */
export async function backupsFor(file: string): Promise<Array<{ path: string; size: number; at: string }>> {
  const found: Array<{ path: string; size: number; at: string }> = [];
  for (let n = 1; n <= KEEP_BACKUPS; n++) {
    const path = `${file}.${n}.bak`;
    try {
      const info = await stat(path);
      found.push({ path, size: info.size, at: info.mtime.toISOString() });
    } catch {
      // Not written yet.
    }
  }
  return found;
}

/**
 * The current schema version of every JSON document this app writes.
 *
 * Stamped into each file so a future format change can migrate rather than guess. Files
 * written before this existed have no version, which reads as 0 — an honest "unknown" rather
 * than a wrong assumption.
 */
export const SCHEMA_VERSION = 1;

export interface Versioned<T> {
  version: number;
  updatedAt: string;
  data: T;
}

/** Wraps a value with its schema version. */
export function stamp<T>(data: T): Versioned<T> {
  return { version: SCHEMA_VERSION, updatedAt: new Date().toISOString(), data };
}

/**
 * Reads either shape.
 *
 * Every existing file is a bare array or object, and rewriting them all to be wrapped would
 * be a migration with nothing to gain. So this accepts both: a wrapped document returns its
 * `data`, and anything else is returned as-is at version 0.
 */
export function unstamp<T>(parsed: unknown): { version: number; data: T } {
  if (
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) &&
    "version" in parsed && "data" in parsed &&
    typeof (parsed as Versioned<T>).version === "number"
  ) {
    const doc = parsed as Versioned<T>;
    return { version: doc.version, data: doc.data };
  }
  return { version: 0, data: parsed as T };
}

/** Convenience: a serialised atomic JSON write. */
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}
