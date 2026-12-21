/**
 * Pure helpers for detecting and tracking new inbox replies in the browser.
 */

export const REPLY_SCAN_INTERVAL_MS = 10 * 60_000;
export const REPLY_INITIAL_SCAN_DELAY_MS = 15_000;
export const SEEN_REPLIES_STORAGE_KEY = "joblio-seen-replies";

export interface ReplyMatchLike {
  jobId: string;
  role: string;
  address: string;
  kind: "reply" | "bounce";
  subject: string;
  from: string;
  date: string;
  uid: number;
  replyKind?: string;
}

export interface ProfileRepliesBatch<T extends ReplyMatchLike = ReplyMatchLike> {
  profileId: string;
  replies: T[];
}

export interface NewReplyEntry<T extends ReplyMatchLike = ReplyMatchLike> {
  profileId: string;
  match: T;
  key: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Stable dedupe key scoped by profile + job id + message uid (or date fallback). */
export function replyKey(
  profileId: string,
  match: Pick<ReplyMatchLike, "jobId" | "uid" | "date">,
): string {
  const messageId =
    Number.isInteger(match.uid) && match.uid > 0 ? `uid:${match.uid}` : `date:${match.date}`;
  return `${profileId}::${match.jobId}::${messageId}`;
}

/** Ignores bounces and automatic acknowledgements. */
export function isNotifiableReply(
  match: Pick<ReplyMatchLike, "kind" | "replyKind">,
): boolean {
  return match.kind === "reply" && match.replyKind !== "automatic";
}

/**
 * Compares scan results against the previously recorded seen-reply set.
 * When `seenKeys` is `null` (first run), records keys and returns zero notifications.
 */
export function collectNewReplies<T extends ReplyMatchLike>(
  batches: readonly ProfileRepliesBatch<T>[],
  seenKeys: ReadonlySet<string> | null,
): { newReplies: NewReplyEntry<T>[]; nextSeenKeys: Set<string>; isFirstRun: boolean } {
  const isFirstRun = seenKeys === null;
  const nextSeenKeys = new Set<string>(seenKeys ?? []);
  const newReplies: NewReplyEntry<T>[] = [];

  for (const batch of batches) {
    for (const match of batch.replies) {
      if (!isNotifiableReply(match)) continue;
      const key = replyKey(batch.profileId, match);
      if (nextSeenKeys.has(key)) continue;
      nextSeenKeys.add(key);
      if (!isFirstRun) {
        newReplies.push({ profileId: batch.profileId, match, key });
      }
    }
  }

  return { newReplies, nextSeenKeys, isFirstRun };
}

/** Best display name for "Reply from <company>". */
export function replyCompanyName(
  match: Pick<ReplyMatchLike, "role" | "from" | "address">,
  company?: string,
): string {
  const trimmedCompany = company?.trim();
  if (trimmedCompany) return trimmedCompany;
  return match.role?.trim() || match.from?.trim() || match.address?.trim() || "Unknown";
}

/** Prefixes the page title with the unread reply count when > 0. */
export function formatUnreadTitle(baseTitle: string, unreadCount: number): string {
  return unreadCount > 0 ? `(${unreadCount}) ${baseTitle}` : baseTitle;
}

/** Returns `null` if no baseline has been saved yet (first run). */
export function loadSeenReplies(storage: Pick<StorageLike, "getItem"> | undefined): Set<string> | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SEEN_REPLIES_STORAGE_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return new Set(parsed.filter((item): item is string => typeof item === "string"));
  } catch {
    return null;
  }
}

export function saveSeenReplies(
  keys: ReadonlySet<string>,
  storage: Pick<StorageLike, "setItem"> | undefined,
): void {
  if (!storage) return;
  try {
    storage.setItem(SEEN_REPLIES_STORAGE_KEY, JSON.stringify([...keys]));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}
