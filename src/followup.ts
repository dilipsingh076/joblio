import { AiQuotaError } from "./ai.js";
import { DEFAULT_PROFILE_ID } from "./db.js";
import { experienceFigure } from "./cvfacts.js";
import { chatJson, DEFAULT_MODEL, OllamaError } from "./draft/ollama.js";
import { polishText } from "./draft/polish.js";
import { findPlaceholder } from "./placeholders.js";
import { findWritingFault } from "./draft/writing.js";
import { loadProfile } from "./profile.js";
import { followUpBlock, unsettledSends } from "./sendguard.js";
import * as store from "./store.js";
import type { JobRecord } from "./types.js";

/**
 * The nudge after silence.
 *
 * An application that gets no answer is not a closed door — a short follow-up is
 * the cheapest thing in a job hunt and the one nobody remembers to do. This is
 * the part of the process the app could not help with at all: it sent 42
 * applications and then had nothing more to offer.
 *
 * The rules are deliberately strict, because a follow-up that annoys is worse
 * than none:
 *
 *   - one per application, ever;
 *   - only after the wait has actually elapsed;
 *   - never to an address that replied, or that bounced;
 *   - never a second one to the same address in the same run.
 */

export function waitDays(env = process.env): number {
  const raw = Number(env.FOLLOW_UP_AFTER_DAYS ?? 7);
  return Number.isFinite(raw) && raw >= 1 ? raw : 7;
}

/**
 * Why this application must not get a follow-up now, or undefined when it is due one.
 * The one rule for the due list, the bulk run and the button on a single job.
 */
export function notDueReason(job: JobRecord, jobs: JobRecord[], now = Date.now()): string | undefined {
  if (!job.sentAt) return "nothing has been sent for this job yet";
  if (!job.contactEmail) return "this job has no email address";
  // A link application has no recipient, so there is nobody to nudge.
  if (job.appliedVia === "link") return "this was applied for on a website, so there is no one to email";
  if (job.optedOutAt) return "this contact asked not to be emailed";
  if (job.repliedAt || job.status === "REPLIED") return `${job.contactEmail} has already replied`;
  if (job.status === "REJECTED") return "this application was rejected";
  const blocked = followUpBlock(job, jobs);
  if (blocked) return blocked;
  const due = Date.parse(job.sentAt) + waitDays() * 86_400_000;
  if (!(now >= due)) {
    return Number.isFinite(due)
      ? `too soon for a follow-up — due on ${new Date(due).toISOString().slice(0, 10)}`
      : "the date it was sent is not known";
  }
  return undefined;
}

export interface FollowUpCandidate {
  job: JobRecord;
  /** Whole days since the application went out. */
  daysWaiting: number;
}

/** Applications that are due a nudge, oldest first. */
export async function candidates(
  now = Date.now(),
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<FollowUpCandidate[]> {
  const jobs = await store.load(profileId);
  const seen = new Set<string>();
  const unsettled = unsettledSends(profileId);
  return jobs
    // One that may already have gone out waits for you to say so, on the job itself.
    .filter((job) => notDueReason(job, jobs, now) === undefined && unsettled.get(job.id)?.purpose !== "followup")
    .map((job) => ({
      job,
      daysWaiting: Math.floor((now - Date.parse(job.sentAt!)) / 86_400_000),
    }))
    .sort((a, b) => b.daysWaiting - a.daysWaiting)
    .filter(({ job }) => {
      // One per address per run, same reason the first application is capped.
      const key = job.contactEmail!.trim().toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** How long a nudge waits when it is not due yet, for the UI to explain itself. */
export async function nextDue(
  now = Date.now(),
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<{ role: string; inDays: number } | undefined> {
  const jobs = await store.load(profileId);
  const wait = waitDays();
  const soonest = jobs
    .filter((j) => j.sentAt && j.contactEmail && !j.followUpSentAt && !j.repliedAt && !j.bouncedAt && !j.optedOutAt)
    .map((j) => ({ job: j, due: Date.parse(j.sentAt!) + wait * 86_400_000 }))
    .filter((x) => x.due > now)
    .sort((a, b) => a.due - b.due)[0];
  if (!soonest) return undefined;
  return {
    role: soonest.job.role,
    inDays: Math.max(1, Math.ceil((soonest.due - now) / 86_400_000)),
  };
}

/**
 * Phrasings that reverse who wrote to whom, or pad the note out.
 *
 * The whole premise is that nothing has arrived, so a follow-up thanking them for
 * their message is not a small slip — it is the one fact the reader knows is wrong.
 */
const INVERTED =
  /\byour (?:email|message|letter|reply|response)\b|\bwas received on\b|\bthank you for (?:your|getting)\b|\bhope (?:this|you|all)\b.{0,20}\bwell\b/i;

const SCHEMA = {
  type: "object",
  properties: { body: { type: "string", maxLength: 900 } },
  required: ["body"],
} as const;

export interface FollowUp {
  subject: string;
  body: string;
}

/**
 * Writes the nudge.
 *
 * Short on purpose — 60 to 90 words. A follow-up that restates the whole
 * application wastes the reader's time twice, so this one refers to the original
 * and asks a single question.
 */
export function useModel(env = process.env): boolean {
  return (env.FOLLOW_UP_MODEL ?? "0").trim() === "1";
}

export async function compose(
  job: JobRecord,
  daysWaiting: number,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<FollowUp> {
  const profile = await loadProfile(profileId);
  const figure = experienceFigure(profile.cv);
  const sender = profile.sender;

  // The template writes this one, unless asked otherwise.
  //
  // A 60-word "is this still open?" note is formulaic by nature — there is nothing
  // in it a model can add that a sentence with the day count in it does not already
  // say. Measured, qwen2.5:3b wrote 34-41 words against a 60-word ask on every
  // attempt, so each nudge burned three generations and then fell back to this
  // template anyway: about 20s each, or 14 minutes across 42 applications.
  // FOLLOW_UP_MODEL=1 tries the model first and keeps this as the floor.
  if (!useModel()) {
    return {
      subject: `Following up: ${job.role} — ${sender.name}`,
      body: template(job, daysWaiting, sender.name),
    };
  }

  const system = [
    // The direction of the exchange has to be stated outright. Left to itself the
    // model wrote "Your email regarding my application was received on…", which
    // reverses who wrote to whom — the recruiter has sent nothing, which is the
    // entire reason for the message.
    "You are the candidate. You sent a job application and have had NO reply.",
    "You are writing to the employer to ask about it. They have not written to you.",
    "",
    "Hard rules:",
    "- 60 to 90 words. One short paragraph, then a sign-off.",
    "- Say how long ago you applied using the number of days given. Never write a date, and never " +
      "write a bracketed placeholder of any kind.",
    "- Ask one question: whether the role is still open, or whether anything else is needed.",
    "- Use only facts given below. Never invent a requirement, a tool or a date.",
    "- No flattery, no 'I hope this finds you well', no apology for writing, no exclamation marks.",
    "- British spelling. Sign off as the candidate.",
    "",
    `Candidate: ${sender.name}${figure ? `, ${figure} years of experience` : ""}`,
    `Contact: ${sender.email}${sender.phone ? ` / ${sender.phone}` : ""}`,
  ].join("\n");

  const user = [
    `Role applied for: ${job.role}`,
    job.company ? `Company: ${job.company}` : "Company: not given — address the hiring team.",
    `The application was sent ${daysWaiting} days ago and has had no reply.`,
    `Greeting: use "${job.contactName?.trim() || "Hiring Team"}".`,
    "Write the body only. No subject line.",
  ].join("\n");

  const writing = { role: job.role, cv: profile.cv, hasListingDetails: false };
  let last: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const result = await chatJson(system, user, SCHEMA, { profileId });
      const body = polishText(String(result.body ?? "").trim());
      const words = body.trim().split(/\s+/).length;
      // The floor matches the ask. A 40-word floor against a 60-word instruction
      // accepted 47-word notes that read as curt.
      if (words < 55 || words > 130) {
        throw new OllamaError(`the follow-up was ${words} words (want 60-90)`, { retryable: true });
      }
      const placeholder = findPlaceholder(body);
      if (placeholder) {
        throw new OllamaError(`it left a placeholder ${JSON.stringify(placeholder)}`, { retryable: true });
      }
      const inverted = body.match(INVERTED);
      if (inverted) {
        throw new OllamaError(
          `it has the direction backwards (${JSON.stringify(inverted[0])}) — the employer has not written`,
          { retryable: true },
        );
      }
      const fault = findWritingFault(writing, body);
      if (fault) throw new OllamaError(`the follow-up was rejected because ${fault}`, { retryable: true });
      return { subject: `Following up: ${job.role} — ${sender.name}`, body: withSignOff(body, sender.name) };
    } catch (error) {
      if (error instanceof AiQuotaError) throw error;
      last = error;
      const retryable = error instanceof OllamaError && error.retryable;
      if (!retryable || attempt === 3) break;
      console.warn(`  follow-up attempt ${attempt}: ${(error as Error).message}; retrying`);
    }
  }
  // A template fallback, so a model that will not cooperate cannot block the nudge.
  return {
    subject: `Following up: ${job.role} — ${sender.name}`,
    body: template(job, daysWaiting, sender.name),
  };
}

function withSignOff(body: string, name: string): string {
  if (/(?:Best regards|Kind regards|Regards|Sincerely)\b/i.test(body)) return body;
  return `${body.trimEnd()}\n\nBest regards,\n${name}`;
}

function template(job: JobRecord, daysWaiting: number, name: string): string {
  const greeting = job.contactName?.trim() || "Hiring Team";
  return [
    `Dear ${greeting},`,
    "",
    `I applied for the ${job.role} role ${daysWaiting} days ago and wanted to check whether the ` +
      `position is still open, and whether there is anything further you need from me.`,
    "",
    `My CV is attached again for convenience. I would be glad to talk it through.`,
    "",
    "Best regards,",
    name,
  ].join("\n");
}
