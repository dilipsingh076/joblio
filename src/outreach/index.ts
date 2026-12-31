import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isHosted } from "../auth.js";
import { withFileLock, writeJsonAtomic } from "../atomic.js";
import { cooldownUntil, runningBatch } from "../batch.js";
import { DEFAULT_PROFILE_ID } from "../db.js";
import * as mail from "../mail.js";
import { defaultMailboxFor, findMailbox } from "../mailboxes.js";
import { knownDead } from "../emailcheck.js";
import { commitReservation, dailyLimit, releaseReservation, reserveSend, sentToday } from "../sendguard.js";
import { dataDirFor } from "../paths.js";
import { loadProfile } from "../profile.js";
import * as store from "../store.js";
import * as suppression from "../suppression.js";
import type { ParsedContact, ParsedFile } from "./contacts.js";
import { fill, starterMessage, unknownTag, type Message } from "./message.js";

/**
 * The outreach list and the paced sender.
 *
 * Kept apart from jobs.json on purpose: these are people, not openings, and a
 * contact in the job store would be scored, drafted and possibly sent by autopilot.
 * The sent-address ledger is shared, so nobody gets an application and a cold
 * message a day apart.
 */

export interface Contact extends ParsedContact {
  status: "pending" | "sent" | "failed" | "skipped" | "replied" | "bounced";
  detail?: string;
  sentAt?: string;
}

interface Saved {
  message?: Message;
  attachCv: boolean;
  contacts: Contact[];
}

export class OutreachError extends Error {}

const file = (profileId = DEFAULT_PROFILE_ID) => join(dataDirFor(profileId), "outreach.json");

async function load(profileId = DEFAULT_PROFILE_ID, from = file(profileId)): Promise<Saved> {
  try {
    return { attachCv: true, ...(JSON.parse(await readFile(from, "utf8")) as Partial<Saved>) } as Saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { attachCv: true, contacts: [] };
    throw error;
  }
}

async function change(edit: (saved: Saved) => void, profileId = DEFAULT_PROFILE_ID): Promise<void> {
  const target = file(profileId);
  await withFileLock(target, async () => {
    const saved = await load(profileId, target);
    saved.contacts ??= [];
    edit(saved);
    await writeJsonAtomic(target, saved);
  });
}

const runs = new Map<string, { total: number; done: number; stop: boolean }>();

export const sentContacts = async (profileId = DEFAULT_PROFILE_ID): Promise<Contact[]> =>
  ((await load(profileId)).contacts ?? []).filter((c) => c.sentAt);

/** Returns a sent outreach contact with the shared message filled in for them. */
export async function sentMessageFor(
  email: string,
  profileId = DEFAULT_PROFILE_ID,
): Promise<{ contact: Contact; subject: string; body: string } | undefined> {
  const saved = await load(profileId);
  const normalized = email.trim().toLowerCase();
  const contact = (saved.contacts ?? []).find(
    (c) => Boolean(c.sentAt) && c.email.trim().toLowerCase() === normalized,
  );
  if (!contact) return undefined;
  const message = saved.message ?? (await starterMessage(profileId));
  const filled = fill(message, contact);
  return { contact, subject: filled.subject, body: filled.body };
}

export async function markAnswered(
  replied: string[],
  bounced: string[],
  profileId = DEFAULT_PROFILE_ID,
): Promise<void> {
  if (replied.length + bounced.length === 0) return;
  await change((saved) => {
    for (const contact of saved.contacts) {
      if (replied.includes(contact.email)) contact.status = "replied";
      else if (bounced.includes(contact.email) && contact.status !== "replied") contact.status = "bounced";
    }
  }, profileId);
}

export async function state(profileId = DEFAULT_PROFILE_ID) {
  const saved = await load(profileId);
  const run = runs.get(profileId);
  const defaultAccount = defaultMailboxFor(profileId)?.id ?? "";
  return {
    contacts: (saved.contacts ?? []).map((c) => ({ ...c, deadAddress: c.sentAt ? undefined : knownDead(c.email) })),
    message: saved.message ?? (await starterMessage(profileId)),
    attachCv: saved.attachCv,
    running: run ? { total: run.total, done: run.done } : null,
    sendingArmed: Boolean(defaultAccount && mail.sendingAllowed(process.env, defaultAccount, profileId)),
    delaySeconds: mail.sendDelaySeconds(),
    dailyLimit: dailyLimit(process.env, defaultAccount || "1"),
    sentToday: await sentToday(defaultAccount || undefined, undefined, profileId),
  };
}

export async function add(
  parsed: ParsedFile,
  profileId = DEFAULT_PROFILE_ID,
): Promise<{ added: number; alreadyListed: number }> {
  let added = 0;
  await change((saved) => {
    const known = new Set(saved.contacts.map((c) => c.email));
    for (const contact of parsed.contacts) {
      if (known.has(contact.email)) continue;
      saved.contacts.push({ ...contact, status: "pending" });
      added++;
    }
  }, profileId);
  return { added, alreadyListed: parsed.contacts.length - added };
}

export async function remove(emails: string[], profileId = DEFAULT_PROFILE_ID): Promise<void> {
  const wanted = new Set(emails);
  await change((saved) => {
    saved.contacts = saved.contacts.filter((c) => !wanted.has(c.email));
  }, profileId);
}

export async function saveMessage(
  message: Message,
  attachCv: boolean,
  profileId = DEFAULT_PROFILE_ID,
): Promise<void> {
  await change((saved) => {
    saved.message = message;
    saved.attachCv = attachCv;
  }, profileId);
}

/** Builds the real message, through the same checks an application goes through. */
export async function prepareFor(
  contact: ParsedContact,
  account?: string,
  profileId = DEFAULT_PROFILE_ID,
): Promise<mail.PreparedMessage> {
  const saved = await load(profileId);
  const message = saved.message ?? (await starterMessage(profileId));
  const tag = unknownTag(message);
  if (tag) throw new OutreachError(`${tag} is not a tag — only {name} and {company} are filled in`);
  const { subject, body } = fill(message, contact);
  if (!saved.attachCv && /\battached\b|\bplease find (?:my )?(?:cv|resume)\b/i.test(body)) {
    throw new OutreachError("the message says something is attached, but “Attach my CV” is off");
  }
  const resolvedAccount =
    account?.trim() || defaultMailboxFor(profileId)?.id;
  if (!resolvedAccount) {
    throw new OutreachError("No mailbox configured — add one in Profile → Mailboxes.");
  }
  const prepared = await mail.prepare(
    {
      id: "outreach",
      company: contact.company ?? "",
      role: "Outreach",
      contactEmail: contact.email,
      status: "NEW",
      addedAt: new Date().toISOString(),
    },
    { subject, emailBody: body, coverLetter: "", generatedBy: "template", generatedAt: new Date().toISOString() },
    resolvedAccount,
    profileId,
  );
  return saved.attachCv ? prepared : { ...prepared, attachments: [] };
}

/** Sends the filled-in message to your own address. */
export async function sendTest(
  email?: string,
  account?: string,
  profileId = DEFAULT_PROFILE_ID,
): Promise<string> {
  const { contacts } = await load(profileId);
  const contact = contacts.find((c) => c.email === email) ?? contacts[0] ?? { email: "", name: "Asha", company: "Acme" };
  const resolvedAccount =
    account?.trim() || defaultMailboxFor(profileId)?.id;
  const fallbackFrom = resolvedAccount
    ? findMailbox(profileId, resolvedAccount)?.from
    : undefined;
  const own = (await loadProfile(profileId)).sender.email || fallbackFrom || "";
  if (!own) throw new OutreachError("No sender email found — configure your profile or add a mailbox in Profile → Mailboxes.");
  const suppressed = suppression.blockReason(own);
  if (suppressed) throw new OutreachError(suppressed);
  const prepared = await prepareFor({ ...contact, email: own }, resolvedAccount, profileId);
  await mail.send(prepared, process.env, profileId);
  return own;
}

export async function start(
  emails: string[],
  account?: string,
  profileId = DEFAULT_PROFILE_ID,
): Promise<void> {
  if (runs.get(profileId)) throw new OutreachError("an outreach run is already going — stop it first");
  if (runningBatch(profileId)?.kind === "send") throw new OutreachError("applications are being sent — wait for that to finish");
  const resolvedAccount =
    account?.trim() || defaultMailboxFor(profileId)?.id;
  if (!resolvedAccount || !mail.sendingAllowed(process.env, resolvedAccount, profileId)) {
    throw new OutreachError(
      "sending from that account is off — add a mailbox in Profile → Mailboxes and ensure ALLOW_SEND=1",
    );
  }

  // Claimed before the first await, so a double-click cannot start two runs.
  const current = { total: 0, done: 0, stop: false };
  runs.set(profileId, current);
  try {
    const wanted = new Set(emails);
    const eligible = (await load(profileId)).contacts.filter((c) => wanted.has(c.email) && !c.sentAt && c.status !== "bounced");
    const queue = eligible.filter((c) => !suppression.isSuppressed(c.email));
    if (queue.length === 0) {
      const blocked = eligible.find((c) => suppression.isSuppressed(c.email));
      if (blocked) throw new OutreachError(suppression.blockReason(blocked.email)!);
      throw new OutreachError("nothing selected to send");
    }
    // A fault in the message is the same for everyone, so report it now.
    await prepareFor(queue[0]!, resolvedAccount, profileId);
    await mail.verifyConnection(resolvedAccount, process.env, profileId);
    current.total = queue.length;
    void work(queue, resolvedAccount, profileId, current);
  } catch (error) {
    runs.delete(profileId);
    throw error;
  }
}

export function stop(profileId = DEFAULT_PROFILE_ID): void {
  const current = runs.get(profileId);
  if (current) current.stop = true;
}

async function mark(email: string, patch: Partial<Contact>, profileId = DEFAULT_PROFILE_ID): Promise<void> {
  await change((saved) => {
    const contact = saved.contacts.find((c) => c.email === email);
    if (contact) Object.assign(contact, { detail: undefined }, patch);
  }, profileId);
}

async function work(
  queue: Contact[],
  account: string,
  profileId: string,
  current: { total: number; done: number; stop: boolean },
): Promise<void> {
  try {
    for (const contact of queue) {
      if (current.stop) break;
      if ((await sentToday(account, undefined, profileId)) >= dailyLimit(process.env, account)) break;
      // Removed from the list while the run was going.
      if (!(await load(profileId)).contacts.some((c) => c.email === contact.email)) continue;

      let sent = false;
      try {
        const suppressed = suppression.blockReason(contact.email);
        if (suppressed) {
          await mark(contact.email, { status: "skipped", detail: suppressed }, profileId);
        } else {
          const until = await cooldownUntil(await store.load(profileId), contact.email, profileId);
          if (until) {
            await mark(contact.email, { status: "skipped", detail: `already emailed recently — free again ${until.slice(0, 10)}` }, profileId);
          } else {
            const prepared = await prepareFor(contact, account, profileId);
            const reservation = reserveSend({
              mailboxId: prepared.account,
              profileId,
              address: prepared.to,
              limit: dailyLimit(process.env, prepared.account),
            });
            if (!reservation.ok) {
              await mark(contact.email, { status: "skipped", detail: reservation.reason }, profileId);
            } else {
              try {
                await mail.send(prepared, process.env, profileId);
              } catch (error) {
                releaseReservation(reservation.reservation.id, (error as Error).message);
                throw error;
              }
              const sentAt = new Date().toISOString();
              commitReservation(reservation.reservation.id, sentAt);
              sent = true;
              await mark(contact.email, { status: "sent", sentAt }, profileId);
            }
          }
        }
      } catch (error) {
        await mark(contact.email, { status: "failed", detail: (error as Error).message }, profileId);
      }
      current.done++;

      // Only a real send needs pacing. Waited in short steps so Stop is quick.
      const until = Date.now() + (sent && current.done < current.total ? mail.sendDelaySeconds() * 1000 : 0);
      while (!current.stop && Date.now() < until) await new Promise((r) => setTimeout(r, 500));
    }
  } catch (error) {
    console.error("[outreach] run stopped:", error);
  } finally {
    if (runs.get(profileId) === current) runs.delete(profileId);
  }
}
