import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { withFileLock, writeJsonAtomic } from "../atomic.js";
import { isHosted } from "../auth.js";
import { dataDir } from "../paths.js";

/**
 * What keeps the LinkedIn account safe: a send gate, budgets, and a ledger.
 *
 * Your LinkedIn account is the most valuable thing in a job search, and LinkedIn restricts accounts
 * that behave like software. So every action here is counted, capped well below LinkedIn's own
 * limits, and written down before the next one may happen.
 *
 * - Nothing is sent unless LINKEDIN_ALLOW_SEND=1, the same way ALLOW_SEND gates email.
 * - Invites, messages, searches and profile views each have a daily budget; invites also a weekly one.
 *   LinkedIn's weekly invite cap is about 100 on a free account; the default here is 60.
 * - A person is invited at most once, ever. A cold message to the same person waits a cooldown.
 * - A send whose result is unknown (timeout, dropped connection) counts as sent. Retrying it could
 *   send the same invite or message twice, which is worse than missing one.
 */

const FILE = () => join(dataDir(), "linkedin-log.json");

export type ActionKind = "invite" | "message" | "search" | "profile_view";

export interface LogEntry {
  at: string;
  kind: ActionKind;
  memberId?: string;
  name?: string;
  jobId?: string;
  text?: string;
  /** "sent", or "uncertain" when LinkedIn did not confirm and the action may have happened. */
  outcome?: "sent" | "uncertain";
}

export class LinkedInLimitError extends Error {}

function num(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function limits() {
  return {
    invitesPerDay: num("LINKEDIN_INVITES_PER_DAY", 10),
    invitesPerWeek: num("LINKEDIN_INVITES_PER_WEEK", 60),
    messagesPerDay: num("LINKEDIN_MESSAGES_PER_DAY", 15),
    searchesPerDay: num("LINKEDIN_SEARCHES_PER_DAY", 20),
    profileViewsPerDay: num("LINKEDIN_PROFILE_VIEWS_PER_DAY", 40),
    /** Free accounts get 200 characters in an invite note, Premium 300. */
    noteMaxChars: num("LINKEDIN_NOTE_MAX_CHARS", 200),
    messageMaxChars: num("LINKEDIN_MESSAGE_MAX_CHARS", 1000),
    messageCooldownDays: num("LINKEDIN_MESSAGE_COOLDOWN_DAYS", 7),
  };
}

export function sendingAllowed(): boolean {
  if (isHosted()) return false;
  return process.env.LINKEDIN_ALLOW_SEND?.trim() === "1";
}

async function readLog(): Promise<LogEntry[]> {
  const raw = await readFile(FILE(), "utf8").catch(() => undefined);
  if (!raw) return [];
  const parsed = JSON.parse(raw) as unknown;
  return Array.isArray(parsed) ? (parsed as LogEntry[]) : [];
}

const DAY = 24 * 60 * 60 * 1000;

function countSince(log: LogEntry[], kind: ActionKind, ms: number, now: number): number {
  return log.filter((entry) => entry.kind === kind && now - Date.parse(entry.at) < ms).length;
}

export async function usage(now = Date.now()) {
  const log = await readLog();
  const max = limits();
  return {
    invitesToday: countSince(log, "invite", DAY, now),
    invitesThisWeek: countSince(log, "invite", 7 * DAY, now),
    messagesToday: countSince(log, "message", DAY, now),
    searchesToday: countSince(log, "search", DAY, now),
    profileViewsToday: countSince(log, "profile_view", DAY, now),
    limits: max,
    sendingAllowed: sendingAllowed(),
  };
}

/** Refuses with the reason when this action would break a rule. Reads only. */
export async function check(kind: ActionKind, memberId?: string, now = Date.now()): Promise<void> {
  if (isHosted()) {
    throw new LinkedInLimitError("LinkedIn integration is disabled in hosted mode.");
  }
  const log = await readLog();
  const max = limits();

  if ((kind === "invite" || kind === "message") && !sendingAllowed()) {
    throw new LinkedInLimitError(
      "Sending on LinkedIn is off. Review what would be sent, then set LINKEDIN_ALLOW_SEND=1 in .env.",
    );
  }

  const over = (used: number, cap: number, what: string) => {
    if (used >= cap) throw new LinkedInLimitError(`${what} limit reached (${used}/${cap}). Try again later.`);
  };

  if (kind === "invite") {
    over(countSince(log, "invite", DAY, now), max.invitesPerDay, "Daily invite");
    over(countSince(log, "invite", 7 * DAY, now), max.invitesPerWeek, "Weekly invite");
    const earlier = memberId && log.find((entry) => entry.kind === "invite" && entry.memberId === memberId);
    if (earlier) {
      throw new LinkedInLimitError(
        `Already invited ${earlier.name ?? "this person"} on ${earlier.at.slice(0, 10)}` +
          (earlier.outcome === "uncertain" ? " (LinkedIn did not confirm that one; check your Sent invitations)." : "."),
      );
    }
  }
  if (kind === "message") {
    over(countSince(log, "message", DAY, now), max.messagesPerDay, "Daily message");
    const recent =
      memberId &&
      log.find(
        (entry) =>
          entry.kind === "message" &&
          entry.memberId === memberId &&
          now - Date.parse(entry.at) < max.messageCooldownDays * DAY,
      );
    if (recent) {
      throw new LinkedInLimitError(
        `Messaged ${recent.name ?? "this person"} on ${recent.at.slice(0, 10)}. ` +
          `Wait ${max.messageCooldownDays} days; to answer a reply, use LinkedIn itself.`,
      );
    }
  }
  if (kind === "search") over(countSince(log, "search", DAY, now), max.searchesPerDay, "Daily LinkedIn search");
  if (kind === "profile_view") over(countSince(log, "profile_view", DAY, now), max.profileViewsPerDay, "Daily profile view");
}

export async function record(entry: Omit<LogEntry, "at">): Promise<void> {
  await withFileLock(FILE(), async () => {
    const log = await readLog();
    log.push({ at: new Date().toISOString(), ...entry });
    // A year of history is plenty for the once-ever invite rule and keeps the file small.
    const cutoff = Date.now() - 365 * DAY;
    await writeJsonAtomic(FILE(), log.filter((item) => Date.parse(item.at) >= cutoff));
  });
}

export async function history(kind?: ActionKind): Promise<LogEntry[]> {
  const log = await readLog();
  return (kind ? log.filter((entry) => entry.kind === kind) : log).reverse();
}
