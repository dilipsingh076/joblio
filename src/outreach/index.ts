import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { withFileLock, writeJsonAtomic } from "../atomic.js";
import { cooldownUntil, runningBatch } from "../batch.js";
import * as mail from "../mail.js";
import { knownDead } from "../emailcheck.js";
import { commitReservation, dailyLimit, releaseReservation, reserveSend, sentToday } from "../sendguard.js";
import { dataDir } from "../paths.js";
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

const file = () => join(dataDir(), "outreach.json");

async function load(): Promise<Saved> {
  try {
    return { attachCv: true, ...(JSON.parse(await readFile(file(), "utf8")) as Partial<Saved>) } as Saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { attachCv: true, contacts: [] };
    throw error;
  }
}

async function change(edit: (saved: Saved) => void): Promise<void> {
  await withFileLock(file(), async () => {
    const saved = await load();
    saved.contacts ??= [];
    edit(saved);
    await writeJsonAtomic(file(), saved);
  });
}

let run: { total: number; done: number; stop: boolean } | undefined;

export const sentContacts = async (): Promise<Contact[]> => ((await load()).contacts ?? []).filter((c) => c.sentAt);

/** Returns a sent outreach contact with the shared message filled in for them. */
export async function sentMessageFor(
  email: string,
): Promise<{ contact: Contact; subject: string; body: string } | undefined> {
  const saved = await load();
  const normalized = email.trim().toLowerCase();
  const contact = (saved.contacts ?? []).find(
    (c) => Boolean(c.sentAt) && c.email.trim().toLowerCase() === normalized,
  );
  if (!contact) return undefined;
  const message = saved.message ?? (await starterMessage());
  const filled = fill(message, contact);
  return { contact, subject: filled.subject, body: filled.body };
}

export async function markAnswered(replied: string[], bounced: string[]): Promise<void> {
  if (replied.length + bounced.length === 0) return;
  await change((saved) => {
    for (const contact of saved.contacts) {
      if (replied.includes(contact.email)) contact.status = "replied";
      else if (bounced.includes(contact.email) && contact.status !== "replied") contact.status = "bounced";
    }
  });
}

export async function state() {
  const saved = await load();
  return {
    contacts: (saved.contacts ?? []).map((c) => ({ ...c, deadAddress: c.sentAt ? undefined : knownDead(c.email) })),
    message: saved.message ?? (await starterMessage()),
    attachCv: saved.attachCv,
    running: run ? { total: run.total, done: run.done } : null,
    sendingArmed: mail.sendingAllowed(),
    delaySeconds: mail.sendDelaySeconds(),
    dailyLimit: dailyLimit(),
    sentToday: await sentToday(),
  };
}

export async function add(parsed: ParsedFile): Promise<{ added: number; alreadyListed: number }> {
  let added = 0;
  await change((saved) => {
    const known = new Set(saved.contacts.map((c) => c.email));
    for (const contact of parsed.contacts) {
      if (known.has(contact.email)) continue;
      saved.contacts.push({ ...contact, status: "pending" });
      added++;
    }
  });
  return { added, alreadyListed: parsed.contacts.length - added };
}

export async function remove(emails: string[]): Promise<void> {
  const wanted = new Set(emails);
  await change((saved) => {
    saved.contacts = saved.contacts.filter((c) => !wanted.has(c.email));
  });
}

export async function saveMessage(message: Message, attachCv: boolean): Promise<void> {
  await change((saved) => {
    saved.message = message;
    saved.attachCv = attachCv;
  });
}

/** Builds the real message, through the same checks an application goes through. */
export async function prepareFor(contact: ParsedContact, account = "1"): Promise<mail.PreparedMessage> {
  const saved = await load();
  const message = saved.message ?? (await starterMessage());
  const tag = unknownTag(message);
  if (tag) throw new OutreachError(`${tag} is not a tag — only {name} and {company} are filled in`);
  const { subject, body } = fill(message, contact);
  if (!saved.attachCv && /\battached\b|\bplease find (?:my )?(?:cv|resume)\b/i.test(body)) {
    throw new OutreachError("the message says something is attached, but “Attach my CV” is off");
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
    account,
  );
  return saved.attachCv ? prepared : { ...prepared, attachments: [] };
}

/** Sends the filled-in message to your own address. */
export async function sendTest(email?: string, account = "1"): Promise<string> {
  const { contacts } = await load();
  const contact = contacts.find((c) => c.email === email) ?? contacts[0] ?? { email: "", name: "Asha", company: "Acme" };
  const own = (await loadProfile()).sender.email || mail.readSmtpConfig().user;
  const suppressed = suppression.blockReason(own);
  if (suppressed) throw new OutreachError(suppressed);
  const prepared = await prepareFor({ ...contact, email: own }, account);
  await mail.send(prepared);
  return own;
}

export async function start(emails: string[], account = "1"): Promise<void> {
  if (run) throw new OutreachError("an outreach run is already going — stop it first");
  if (runningBatch()?.kind === "send") throw new OutreachError("applications are being sent — wait for that to finish");
  if (!mail.sendingAllowed(process.env, account)) throw new OutreachError("sending from that account is off — check ALLOW_SEND and its SMTP settings in .env");

  // Claimed before the first await, so a double-click cannot start two runs.
  run = { total: 0, done: 0, stop: false };
  try {
    const wanted = new Set(emails);
    const eligible = (await load()).contacts.filter((c) => wanted.has(c.email) && !c.sentAt && c.status !== "bounced");
    const queue = eligible.filter((c) => !suppression.isSuppressed(c.email));
    if (queue.length === 0) {
      const blocked = eligible.find((c) => suppression.isSuppressed(c.email));
      if (blocked) throw new OutreachError(suppression.blockReason(blocked.email)!);
      throw new OutreachError("nothing selected to send");
    }
    // A fault in the message is the same for everyone, so report it now.
    await prepareFor(queue[0]!, account);
    await mail.verifyConnection(account);
    run.total = queue.length;
    void work(queue, account);
  } catch (error) {
    run = undefined;
    throw error;
  }
}

export function stop(): void {
  if (run) run.stop = true;
}

async function mark(email: string, patch: Partial<Contact>): Promise<void> {
  await change((saved) => {
    const contact = saved.contacts.find((c) => c.email === email);
    if (contact) Object.assign(contact, { detail: undefined }, patch);
  });
}

async function work(queue: Contact[], account: string): Promise<void> {
  const current = run!;
  try {
    for (const contact of queue) {
      if (current.stop) break;
      if ((await sentToday(account)) >= dailyLimit(process.env, account)) break;
      // Removed from the list while the run was going.
      if (!(await load()).contacts.some((c) => c.email === contact.email)) continue;

      let sent = false;
      try {
        const suppressed = suppression.blockReason(contact.email);
        if (suppressed) {
          await mark(contact.email, { status: "skipped", detail: suppressed });
        } else {
          const until = await cooldownUntil(await store.load(), contact.email);
          if (until) {
            await mark(contact.email, { status: "skipped", detail: `already emailed recently — free again ${until.slice(0, 10)}` });
          } else {
            const prepared = await prepareFor(contact, account);
            const reservation = reserveSend({
              mailboxId: prepared.account,
              profileId: "me",
              address: prepared.to,
              limit: dailyLimit(process.env, prepared.account),
            });
            if (!reservation.ok) {
              await mark(contact.email, { status: "skipped", detail: reservation.reason });
            } else {
              try {
                await mail.send(prepared);
              } catch (error) {
                releaseReservation(reservation.reservation.id, (error as Error).message);
                throw error;
              }
              const sentAt = new Date().toISOString();
              commitReservation(reservation.reservation.id, sentAt);
              sent = true;
              await mark(contact.email, { status: "sent", sentAt });
            }
          }
        }
      } catch (error) {
        await mark(contact.email, { status: "failed", detail: (error as Error).message });
      }
      current.done++;

      // Only a real send needs pacing. Waited in short steps so Stop is quick.
      const until = Date.now() + (sent && current.done < current.total ? mail.sendDelaySeconds() * 1000 : 0);
      while (!current.stop && Date.now() < until) await new Promise((r) => setTimeout(r, 500));
    }
  } catch (error) {
    console.error("[outreach] run stopped:", error);
  } finally {
    run = undefined;
  }
}
