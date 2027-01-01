import { DEFAULT_PROFILE_ID } from "./db.js";
import { normalizePhone, whatsappLink } from "./phone.js";
import { loadProfile } from "./profile.js";
import { findProfileClaim } from "./claims.js";
import { cvRecord } from "./cvdata.js";
import { findPlaceholder } from "./placeholders.js";
import { jobLabel, type Draft, type JobRecord } from "./types.js";

/**
 * Two ways to get a WhatsApp message out, because they have very different
 * constraints:
 *
 *  1. `link` — a wa.me click-to-chat URL with the text pre-filled. You press
 *     send in WhatsApp. Works immediately, needs no account, and stays inside
 *     WhatsApp's rules for contacting someone who has not messaged you first.
 *     This is the default.
 *
 *  2. `twilio` — a real API send. Only when TWILIO_* is configured. Note the
 *     platform rule this cannot get around: business-initiated messages to a
 *     number that has not messaged you within the last 24 hours must use a
 *     pre-approved template. A free-form cover-letter message to a cold
 *     recruiter number will be rejected by Meta, not by this code. Useful when
 *     the recruiter has already replied to you, or via an approved template.
 */

export class WhatsAppError extends Error {
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = "WhatsAppError";
  }
}

export interface TwilioConfig {
  accountSid: string;
  authToken: string;
  /** Sender in WhatsApp form, e.g. "whatsapp:+14155238886". */
  from: string;
}

export function readTwilioConfig(env: NodeJS.ProcessEnv = process.env): TwilioConfig | undefined {
  const accountSid = env.TWILIO_ACCOUNT_SID;
  const authToken = env.TWILIO_AUTH_TOKEN;
  const rawFrom = env.TWILIO_WHATSAPP_FROM;
  if (!accountSid || !authToken || !rawFrom) return undefined;
  const from = rawFrom.startsWith("whatsapp:") ? rawFrom : `whatsapp:${rawFrom}`;
  return { accountSid, authToken, from };
}

export function apiSendingAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return readTwilioConfig(env) !== undefined;
}

export interface PreparedWhatsApp {
  to: string;
  message: string;
  /** Click-to-chat URL — always present, always safe to open. */
  link: string;
}

/** Builds and validates the message without contacting anything. */
export async function prepare(
  job: JobRecord,
  draft: Draft,
  profileId = DEFAULT_PROFILE_ID,
): Promise<PreparedWhatsApp> {
  if (!job.contactPhone) {
    throw new WhatsAppError(`"${jobLabel(job)}" has no phone number`);
  }
  const phone = normalizePhone(job.contactPhone);
  if (!phone) {
    throw new WhatsAppError(`not a usable phone number: ${JSON.stringify(job.contactPhone)}`);
  }
  const message = draft.whatsappMessage?.trim();
  if (!message) {
    throw new WhatsAppError("this draft has no WhatsApp message — redraft to generate one");
  }
  const placeholder = findPlaceholder(message);
  if (placeholder) {
    throw new WhatsAppError(
      `message still contains an unfilled placeholder ${JSON.stringify(placeholder)}`,
    );
  }

  const claim = findProfileClaim(message, await loadProfile(profileId), await cvRecord(profileId), job);
  if (claim) {
    throw new WhatsAppError(
      `message claims ${claim} — your CV and standing answers do not state it`,
    );
  }

  return { to: phone.e164, message, link: whatsappLink(phone.e164, message) };
}

export function renderPreview(prepared: PreparedWhatsApp): string {
  return [`To: ${prepared.to}`, "", prepared.message].join("\n");
}

/**
 * Sends via Twilio's REST API. Uses fetch directly — the request is one form
 * POST, so the SDK would be a dependency for nothing.
 */
export async function sendViaTwilio(prepared: PreparedWhatsApp): Promise<string> {
  const config = readTwilioConfig();
  if (!config) {
    throw new WhatsAppError(
      "Twilio is not configured — set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_WHATSAPP_FROM, or use the WhatsApp link instead",
    );
  }

  const body = new URLSearchParams({
    From: config.from,
    To: `whatsapp:${prepared.to}`,
    Body: prepared.message,
  });

  let response: Response;
  try {
    response = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(config.accountSid)}/Messages.json`,
      {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString("base64")}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body,
      },
    );
  } catch (error) {
    throw new WhatsAppError(`could not reach Twilio: ${(error as Error).message}`, { cause: error });
  }

  const payload = (await response.json().catch(() => ({}))) as {
    sid?: string;
    message?: string;
    code?: number;
  };

  if (!response.ok) {
    // 63016 is the one that bites: free-form message outside the 24h window.
    const hint =
      payload.code === 63016
        ? " — this is the template rule: free-form messages are only allowed within 24h of them messaging you. Use the WhatsApp link instead."
        : "";
    throw new WhatsAppError(
      `Twilio rejected the message (${response.status}${payload.code ? ` code ${payload.code}` : ""}): ${payload.message ?? "no detail"}${hint}`,
    );
  }

  return payload.sid ?? "sent";
}
