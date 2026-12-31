import { readDraft } from "./draft/index.js";
import * as inbox from "./inbox.js";
import * as mail from "./mail.js";
import { readCompanyData, type CompanyConfig, type CompanyData } from "./profiles.js";
import {
  applicationBlock,
  commitReservation,
  dailyLimit,
  dailyLimitReason,
  releaseReservation,
  reserveSend,
  sentToday,
} from "./sendguard.js";
import * as store from "./store.js";
import * as suppression from "./suppression.js";
import type { Draft, JobRecord } from "./types.js";

export class CompanySendError extends Error {
  readonly status: number;
  readonly isDailyLimit: boolean;
  readonly isSmtpAuthError: boolean;

  constructor(
    message: string,
    options: { status?: number; isDailyLimit?: boolean; isSmtpAuthError?: boolean; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "CompanySendError";
    this.status = options.status ?? 400;
    this.isDailyLimit = options.isDailyLimit === true;
    this.isSmtpAuthError = options.isSmtpAuthError === true;
  }
}

export function isDailyLimitError(reason: string): boolean {
  return /today's limit of \d+ emails/i.test(reason);
}

const SMTP_AUTH_RE =
  /\b535\b|invalid login|authentication failed|bad credentials|username and password not accepted|auth(?:entication)?\s+(?:error|failed|rejected)/i;

export function isSmtpAuthFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth++) {
    if (typeof current === "object") {
      const rec = current as {
        code?: unknown;
        responseCode?: unknown;
        message?: unknown;
        cause?: unknown;
      };
      if (rec.code === "EAUTH" || rec.responseCode === 535) return true;
      if (typeof rec.message === "string" && SMTP_AUTH_RE.test(rec.message)) return true;
      current = rec.cause;
    } else if (typeof current === "string") {
      return SMTP_AUTH_RE.test(current);
    } else {
      break;
    }
  }
  return false;
}

export interface CompanySendPreparation {
  profileId: string;
  job: JobRecord;
  draft: Draft;
  company: CompanyConfig;
  facts: string;
  message: mail.PreparedMessage;
  previewHash: string;
  dailyLimit: number;
  sentToday: number;
}

export type PrepareCompanySendResult =
  | { ok: true; prepared: CompanySendPreparation }
  | { ok: false; status: number; reason: string };

/**
 * Shared preparation for both single company send and company batch send:
 * draft presence, company mailbox 2-5 validation, suppression, deliverability,
 * placeholders, opt-out line, claim guard, zero attachments, previewHash, and
 * mailbox daily usage.
 */
export async function prepareCompanySend(
  job: JobRecord,
  profileId: string,
  options: { companyData?: CompanyData; env?: NodeJS.ProcessEnv; draft?: Draft } = {},
): Promise<PrepareCompanySendResult> {
  const draft = options.draft ?? (await readDraft(job.id, profileId));
  if (!draft) {
    return { ok: false, status: 400, reason: "no draft yet — draft a pitch letter first" };
  }
  const { company, facts } = options.companyData ?? (await readCompanyData(profileId));
  const env = options.env ?? process.env;

  let message: mail.PreparedMessage;
  try {
    message = await mail.prepareCompany(job, draft, company, facts, env, profileId);
  } catch (error) {
    return { ok: false, status: 400, reason: (error as Error).message };
  }

  const previewHash = mail.messageHash(message, profileId, job.id);
  const limit = dailyLimit(env, message.account);
  const usedToday = await sentToday(message.account);

  return {
    ok: true,
    prepared: {
      profileId,
      job,
      draft,
      company,
      facts,
      message,
      previewHash,
      dailyLimit: limit,
      sentToday: usedToday,
    },
  };
}

/**
 * Verifies sending is armed for the company mailbox and inbox freshness passes
 * before any live send begins.
 */
export async function ensureCompanySendReady(
  mailboxId: string,
  profileId: string,
  options: {
    env?: NodeJS.ProcessEnv;
    ensureFresh?: () => Promise<void>;
  } = {},
): Promise<void> {
  const env = options.env ?? process.env;
  if (!mail.sendingAllowed(env, mailboxId, profileId)) {
    throw new CompanySendError(
      `sending from mailbox ${mailboxId} is off — check ALLOW_SEND=1 and mailbox settings`,
      { status: 403 },
    );
  }
  try {
    if (options.ensureFresh) {
      await options.ensureFresh();
    } else {
      await inbox.ensureFresh(undefined, profileId);
    }
  } catch (error) {
    throw new CompanySendError(
      `could not check for replies and opt-outs first: ${(error as Error).message}`,
      { status: 409, cause: error },
    );
  }
}

export interface CompanyBlockCheck {
  reason: string;
  isDailyLimit: boolean;
}

/**
 * Checks suppression list, applicationBlock (already sent, bounced, cooldown),
 * and mailbox daily limit.
 */
export async function checkCompanySendBlock(
  job: JobRecord,
  message: Pick<mail.PreparedMessage, "to" | "account">,
  profileId: string,
  options: { allJobs?: JobRecord[]; env?: NodeJS.ProcessEnv; checkDailyLimit?: boolean } = {},
): Promise<CompanyBlockCheck | undefined> {
  const suppressed = suppression.blockReason(message.to);
  if (suppressed) return { reason: suppressed, isDailyLimit: false };

  const allJobs = options.allJobs ?? (await store.load(profileId));
  const appBlock = await applicationBlock(job, allJobs, profileId);
  if (appBlock) return { reason: appBlock, isDailyLimit: false };

  if (options.checkDailyLimit !== false) {
    const limitBlock = await dailyLimitReason(message.account, options.env ?? process.env);
    if (limitBlock) return { reason: limitBlock, isDailyLimit: true };
  }
  return undefined;
}

export interface CompanySendResult {
  messageId: string;
  sentAt: string;
  job: JobRecord;
}

/**
 * Atomically reserves a mailbox send slot, verifies previewHash if supplied,
 * sends strictly through `mail.sendCompany`, and commits or releases the
 * reservation.
 */
export async function reserveAndSendCompany(
  prepared: CompanySendPreparation,
  options: { env?: NodeJS.ProcessEnv; expectedPreviewHash?: string } = {},
): Promise<CompanySendResult> {
  const env = options.env ?? process.env;
  const { profileId, job, company, facts, message, previewHash } = prepared;

  if (options.expectedPreviewHash !== undefined && options.expectedPreviewHash !== previewHash) {
    throw new CompanySendError(
      "refused — draft or recipient changed after review; preview again before sending",
      { status: 409 },
    );
  }

  const limit = dailyLimit(env, message.account);
  const reservation = reserveSend({
    mailboxId: message.account,
    profileId,
    address: message.to,
    jobId: job.id,
    limit,
  });
  if (!reservation.ok) {
    throw new CompanySendError(reservation.reason, {
      status: 409,
      isDailyLimit: isDailyLimitError(reservation.reason),
    });
  }

  try {
    const messageId = await mail.sendCompany(message, company, facts, job, env, profileId);
    const sentAt = new Date().toISOString();
    commitReservation(reservation.reservation.id, sentAt);
    const updated = await store.update(
      job.id,
      {
        status: "SENT",
        sentAt,
        appliedVia: "mail",
        sentFrom: message.account,
        lastError: undefined,
      },
      profileId,
    );
    return { messageId, sentAt, job: updated };
  } catch (error) {
    const reason = (error as Error).message;
    releaseReservation(reservation.reservation.id, reason);
    await store.update(job.id, { lastError: reason }, profileId);
    throw new CompanySendError(reason, {
      status: 502,
      isSmtpAuthError: isSmtpAuthFailure(error),
      cause: error,
    });
  }
}
