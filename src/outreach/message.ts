import { DEFAULT_PROFILE_ID } from "../db.js";
import { findProfileClaim } from "../claims.js";
import { cvRecord } from "../cvdata.js";
import { experienceFigure } from "../cvfacts.js";
import { chatJson, OllamaError } from "../draft/ollama.js";
import { findPlaceholder } from "../placeholders.js";
import { loadProfile } from "../profile.js";
import type { ParsedContact } from "./contacts.js";

/**
 * One message, written once and filled in per contact.
 *
 * Writing a letter per person with a local model takes seconds each and nobody
 * reads two hundred of them before they go. One message with {name} and {company}
 * in it can actually be checked.
 */
export interface Message {
  subject: string;
  body: string;
}

export function firstName(name: string | undefined): string | undefined {
  const words = (name ?? "").replace(/^(?:mr|mrs|ms|miss|dr)\.?\s+/i, "").split(/[\s,]+/);
  const first = words[0] ?? "";
  if (first.length < 2) return undefined;
  // "ASHA" and "asha" both read as a mail merge.
  return first === first.toUpperCase() || first === first.toLowerCase()
    ? first[0]!.toUpperCase() + first.slice(1).toLowerCase()
    : first;
}

export function fill(message: Message, contact: ParsedContact): Message {
  const values: Record<string, string> = {
    name: firstName(contact.name) ?? "there",
    company: contact.company ?? "your company",
  };
  const apply = (text: string) =>
    text.replace(/\{\s*(name|company)\s*\}/gi, (_, key: string) => values[key.toLowerCase()]!);
  return { subject: apply(message.subject), body: apply(message.body) };
}

/** A tag that would reach the reader as typed, e.g. {role} or {first_name}. */
export function unknownTag(message: Message): string | undefined {
  const text = `${message.subject}\n${message.body}`.replace(/\{\s*(?:name|company)\s*\}/gi, "");
  return text.match(/\{[A-Za-z_ ]*\}/)?.[0];
}

/** A starting point that states nothing the profile does not. */
export async function starterMessage(profileId = DEFAULT_PROFILE_ID): Promise<Message> {
  const { sender, cv, cvAttachment } = await loadProfile(profileId);
  const years = experienceFigure(cv);
  const signature = [sender.name, sender.phone, ...Object.values(sender.links ?? {})].filter(Boolean);
  return {
    subject: `Exploring opportunities at {company} — ${sender.name}`,
    body: [
      "Hi {name},",
      `I am reaching out to ask whether {company} has any openings that my background could suit.` +
        (years ? ` I have ${years} years of experience.` : ""),
      `${cvAttachment ? "I have attached my CV. " : ""}Would you be open to a short conversation, or could you point me to the right person?`,
      `Best regards,\n${signature.join("\n")}`,
    ].join("\n\n"),
  };
}

const SCHEMA = {
  type: "object",
  properties: { subject: { type: "string" }, body: { type: "string" } },
  required: ["subject", "body"],
} as const;

export async function writeMessage(
  instructions: string,
  profileId = DEFAULT_PROFILE_ID,
): Promise<Message> {
  const loaded = await loadProfile(profileId);
  const record = await cvRecord(profileId);
  const profile = { ...loaded, cv: record.text };
  const system = [
    "You write one short outreach email from a job seeker to a recruiter or hiring contact they have not met.",
    "The same email goes to many people, so write {name} where their first name goes and {company} for their company.",
    "Rules:",
    "- Use only facts from the CV below. Never invent an employer, tool, number, date or availability.",
    "- 70 to 130 words. British spelling. No flattery, no exclamation marks, no bracketed placeholders.",
    "- Start with 'Hi {name},'. Ask for a short conversation or the right person to speak to.",
    `- Sign off with: ${profile.sender.name}${profile.sender.phone ? `, ${profile.sender.phone}` : ""}`,
    "",
    "CV:",
    profile.cv,
  ].join("\n");
  const user = instructions.trim()
    ? `Write the email. The sender asks: ${instructions.trim().slice(0, 600)}`
    : "Write the email.";

  let last: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const result = await chatJson(system, user, SCHEMA, { profileId });
      const message = {
        subject: String(result.subject ?? "").replace(/\s+/g, " ").trim(),
        body: String(result.body ?? "").trim(),
      };
      const filled = fill(message, { email: "" });
      const fault =
        !message.subject || !message.body
          ? "it was empty"
          : (unknownTag(message) ??
            findPlaceholder(filled.subject, filled.body) ??
            findProfileClaim(`${filled.subject}\n${filled.body}`, profile, record));
      if (fault) throw new OllamaError(`the message was rejected: ${fault}`, { retryable: true });
      return message;
    } catch (error) {
      last = error;
      if (!(error instanceof OllamaError && error.retryable)) throw error;
    }
  }
  throw last;
}
