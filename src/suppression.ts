import { database } from "./db.js";

/**
 * Shared suppression list across EVERY profile (`me` and all company profiles).
 *
 * Anyone who asks to stop / unsubscribe, or who is added by hand, is recorded here
 * and must never be emailed again by any profile or any send path.
 * Append-only on purpose: an opt-out is permanent.
 */

export interface SuppressionEntry {
  address: string;
  reason: string;
  source: string;
  profileId?: string;
  addedAt: string;
}

const ADDRESS_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

export function normalizeAddress(address: string | undefined): string {
  return (address ?? "").trim().toLowerCase();
}

function toEntry(row: Record<string, unknown>): SuppressionEntry {
  return {
    address: row.address as string,
    reason: row.reason as string,
    source: row.source as string,
    ...(typeof row.profile_id === "string" && row.profile_id ? { profileId: row.profile_id } : {}),
    addedAt: row.added_at as string,
  };
}

/** Returns the suppression entry for an address, if present. */
export function get(address: string | undefined): SuppressionEntry | undefined {
  const key = normalizeAddress(address);
  if (!key) return undefined;
  const row = database()
    .prepare("SELECT address, reason, source, profile_id, added_at FROM suppressed_addresses WHERE address = ?")
    .get(key);
  return row ? toEntry(row) : undefined;
}

/** True when this address must never be emailed again by any profile. */
export function isSuppressed(address: string | undefined): boolean {
  return get(address) !== undefined;
}

/** Human-readable refusal message when an address is suppressed, or undefined if allowed. */
export function blockReason(address: string | undefined): string | undefined {
  const entry = get(address);
  if (!entry) return undefined;
  return `${entry.address} is on the suppression list (${entry.reason}) — refusing to send`;
}

/** Lists suppressed addresses, newest first. Optionally scoped to one profile (for hosted UI display). */
export function list(profileId?: string): SuppressionEntry[] {
  if (profileId !== undefined) {
    return database()
      .prepare(
        "SELECT address, reason, source, profile_id, added_at FROM suppressed_addresses WHERE profile_id = ? ORDER BY added_at DESC, address ASC",
      )
      .all(profileId)
      .map(toEntry);
  }
  return database()
    .prepare("SELECT address, reason, source, profile_id, added_at FROM suppressed_addresses ORDER BY added_at DESC, address ASC")
    .all()
    .map(toEntry);
}

/** Blocks an address whose mail bounced for good, for every profile, even after its job is deleted. */
export function addBounced(address: string, at: string, profileId?: string): void {
  try {
    add({ address, reason: `mail bounced on ${at.slice(0, 10)}`, source: "bounce", profileId });
  } catch {
    // Not a real address, so nothing can be sent to it anyway.
  }
}

/**
 * Adds an address to the shared suppression list.
 * Idempotent: an existing entry keeps its original reason, source, and timestamp.
 */
export function add(input: {
  address: string;
  reason?: string;
  source?: string;
  profileId?: string;
  at?: string;
}): { entry: SuppressionEntry; added: boolean } {
  const raw = input.address ?? "";
  if (/[\r\n\0]/.test(raw)) {
    throw new Error("Suppression address contains a line break or null byte.");
  }
  const address = normalizeAddress(raw);
  if (!ADDRESS_RE.test(address)) {
    throw new Error(`Invalid email address for suppression list: ${JSON.stringify(raw)}`);
  }

  const reason = (input.reason ?? "").trim().slice(0, 300) || "Added by hand";
  const source = (input.source ?? "").trim().slice(0, 80) || "manual";
  const profileId = input.profileId?.trim() || null;
  const addedAt = input.at ?? new Date().toISOString();

  const res = database()
    .prepare(
      `INSERT OR IGNORE INTO suppressed_addresses (address, reason, source, profile_id, added_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(address, reason, source, profileId, addedAt);

  const entry = get(address)!;
  return { entry, added: Number(res.changes) > 0 };
}
