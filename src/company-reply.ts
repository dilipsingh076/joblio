/**
 * Follow-ups and replies sent from a company profile's own mailbox.
 * One message per explicit, confirmed request; nothing here is ever automatic.
 */
import { OPT_OUT_LINE } from "./draft/pitch.js";
import { candidates, waitDays, type FollowUpCandidate } from "./followup.js";
import * as mail from "./mail.js";
import { replyTarget } from "./replies.js";
import { readCompanyData } from "./profiles.js";
import { commitReservation, dailyLimit, releaseReservation, reserveSend } from "./sendguard.js";
import * as store from "./store.js";
import type { JobRecord } from "./types.js";
import { companyFollowUpMessage } from "../shared/company-followup.js";

export class CompanyReplyError extends Error {
  constructor(message: string, readonly status = 400, cause?: unknown) {
    super(message);
    this.name = "CompanyReplyError";
    if (cause !== undefined) this.cause = cause;
  }
}

export type CompanyMessageKind = "followup" | "reply";

/** Who the message goes to, or why it must not be sent. */
export function companyMessageTarget(job: JobRecord, kind: CompanyMessageKind, now = Date.now()): string {
  if (!job.sentAt) throw new CompanyReplyError("Nothing has been sent for this job from this profile.");
  if (job.optedOutAt) throw new CompanyReplyError("This contact asked not to be mailed.", 409);
  if (kind === "reply") {
    const to = replyTarget(job);
    if (!job.replyAt || !to) throw new CompanyReplyError("There is no reply to answer yet.");
    return to;
  }
  if (!job.contactEmail) throw new CompanyReplyError("This job has no email address.");
  if (job.replyAt) throw new CompanyReplyError("They already replied. Answer that reply instead.", 409);
  if (job.bouncedAt) throw new CompanyReplyError("The first mail bounced, so a follow-up cannot arrive.", 409);
  if (job.followUpSentAt) throw new CompanyReplyError("A follow-up has already gone out.", 409);
  const due = Date.parse(job.sentAt) + waitDays() * 86_400_000;
  if (now < due) {
    throw new CompanyReplyError(`Too soon for a follow-up. Due on ${new Date(due).toISOString().slice(0, 10)}.`, 409);
  }
  return job.contactEmail;
}

/** The exact text of a follow-up, including the opt-out line every one of them ends with. */
export function companyFollowUpText(job: JobRecord, companyName: string): { subject: string; body: string } {
  const { subject, body } = companyFollowUpMessage(job, companyName);
  return { subject, body: `${body}\n\n${OPT_OUT_LINE}` };
}

/** Company pitches that are due a follow-up, oldest first, one per address. */
export async function companyFollowUpsDue(profileId: string, now = Date.now()): Promise<FollowUpCandidate[]> {
  return (await candidates(now, profileId)).filter(({ job }) => {
    try {
      companyMessageTarget(job, "followup", now);
      return true;
    } catch {
      return false;
    }
  });
}

export async function sendCompanyMessage(input: {
  profileId: string;
  jobId: string;
  kind: CompanyMessageKind;
  subject: string;
  body: string;
  confirm: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<{ to: string; messageId: string }> {
  const env = input.env ?? process.env;
  if (input.confirm !== true) throw new CompanyReplyError("Confirm the exact message before sending.");
  const job = await store.get(input.jobId, input.profileId);
  if (!job) throw new CompanyReplyError("Job not found in this profile.", 404);
  const to = companyMessageTarget(job, input.kind);
  const subject = input.subject.trim();
  const body = input.body.trim();
  if (!subject || !body) throw new CompanyReplyError("Subject and message are required.");

  const { company } = await readCompanyData(input.profileId);
  const mailbox = mail.companyMailboxStatus(company.mailboxId, env, input.profileId);
  if (!mailbox.ok || !mailbox.id) throw new CompanyReplyError(mailbox.problem ?? "Company mailbox is not configured.");
  if (!mail.sendingAllowed(env, mailbox.id, input.profileId)) throw new CompanyReplyError("Sending is off (ALLOW_SEND).", 403);

  const reservation = reserveSend({
    mailboxId: mailbox.id,
    profileId: input.profileId,
    address: to,
    jobId: job.id,
    limit: dailyLimit(env, mailbox.id),
    skipCooldown: true,
  });
  if (!reservation.ok) throw new CompanyReplyError(reservation.reason, 409);

  try {
    const messageId = await mail.sendCompanyText(
      {
        mailboxId: mailbox.id,
        displayName: company.name,
        to,
        subject,
        text: input.kind === "followup" && !body.includes(OPT_OUT_LINE) ? `${body}\n\n${OPT_OUT_LINE}` : body,
        profileId: input.profileId,
      },
      env,
    );
    const sentAt = new Date().toISOString();
    commitReservation(reservation.reservation.id, sentAt);
    if (input.kind === "followup") await store.update(job.id, { followUpSentAt: sentAt }, input.profileId);
    return { to, messageId };
  } catch (error) {
    releaseReservation(reservation.reservation.id, (error as Error).message);
    throw new CompanyReplyError((error as Error).message, 502, error);
  }
}
