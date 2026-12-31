/**
 * A reply sent from the personal mailbox, inside an existing conversation.
 * One message per explicit, confirmed request; nothing here is ever automatic.
 */
import { DEFAULT_PROFILE_ID } from "./db.js";
import * as mail from "./mail.js";
import { defaultMailboxFor, findMailbox, isDbMailboxId } from "./mailboxes.js";
import { loadProfile } from "./profile.js";
import { replyTarget } from "./replies.js";
import { commitReservation, dailyLimit, releaseReservation, reserveSend } from "./sendguard.js";
import * as store from "./store.js";

export class ReplyError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "ReplyError";
  }
}

export async function sendPersonalReply(input: {
  jobId: string;
  subject: string;
  body: string;
  confirm: boolean;
  profileId?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ to: string; messageId: string }> {
  const env = input.env ?? process.env;
  const profileId = input.profileId ?? DEFAULT_PROFILE_ID;
  if (input.confirm !== true) throw new ReplyError("Confirm the exact message before sending.");
  const job = await store.get(input.jobId, profileId);
  if (!job) throw new ReplyError("Job not found.", 404);
  if (!job.sentAt || !job.replyAt) throw new ReplyError("There is no reply to answer yet.");
  if (job.optedOutAt) throw new ReplyError("This contact asked not to be mailed.", 409);
  const to = replyTarget(job);
  if (!to) throw new ReplyError("This job has no email address.");
  const subject = input.subject.trim();
  const text = input.body.trim();
  if (!subject || !text) throw new ReplyError("Subject and message are required.");
  if (/[\r\n]/.test(subject)) throw new ReplyError("The subject must be one line.");
  mail.assertSafeAddress(to, "recipient");

  const validSentFrom =
    job.sentFrom && (/^[1-5]$/.test(job.sentFrom) || isDbMailboxId(job.sentFrom))
      ? job.sentFrom
      : undefined;
  const account = validSentFrom ?? defaultMailboxFor(profileId, env)?.id;
  if (!account) throw new ReplyError("No mailbox configured — add one in Profile → Mailboxes.");
  const sender = findMailbox(profileId, account, env);
  if (!sender || sender.problem) {
    throw new ReplyError(
      sender?.problem ?? `Mailbox "${account}" could not be resolved — add a mailbox in Profile → Mailboxes.`,
    );
  }
  if (!mail.sendingAllowed(env, sender.id, profileId)) throw new ReplyError("Sending is off (ALLOW_SEND).", 403);

  const reservation = reserveSend({
    mailboxId: sender.id,
    profileId,
    address: to,
    jobId: job.id,
    limit: dailyLimit(env, sender.id),
    skipCooldown: true,
  });
  if (!reservation.ok) throw new ReplyError(reservation.reason, 409);

  try {
    const name = (await loadProfile(profileId)).sender.name.replace(/["\r\n]/g, "");
    const messageId = await mail.send(
      {
        account: sender.id,
        profileId,
        from: name ? `"${name}" <${sender.from}>` : sender.from,
        to,
        subject,
        text,
        attachments: [],
      } as mail.PreparedMessage,
      env,
      profileId,
    );
    commitReservation(reservation.reservation.id, new Date().toISOString());
    return { to, messageId };
  } catch (error) {
    releaseReservation(reservation.reservation.id, (error as Error).message);
    throw new ReplyError((error as Error).message, 502);
  }
}
