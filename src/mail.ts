import { createHash } from "node:crypto";
import { checkAddress, describe as describeCheck, type MailCheck } from "./emailcheck.js";
import { basename } from "node:path";
import { PassThrough } from "node:stream";
import nodemailer, { type SendMailOptions, type Transporter } from "nodemailer";
import { answersForJob, describeCvClaim, findCvClaims, findExperienceMismatch, findUnsupportedClaim } from "./claims.js";
import { cvRecord } from "./cvdata.js";
import {
  findCompanyUnsupportedClaims,
  formatCompanyClaimErrors,
  hasOptOutLine,
} from "../shared/company-claims.js";
import { isHosted } from "./auth.js";
import { DEFAULT_PROFILE_ID } from "./db.js";
import { withSendSlot } from "./limits.js";
import {
  defaultMailboxFor,
  envAccountSlice,
  envCredentialProblem,
  envSmtpAccounts,
  findMailbox,
  isDbMailboxId,
  placeholderEnvCredentials,
  readEnvSmtpConfig,
  redactSecrets,
  resolveMailboxes,
  smtpConfigFor,
  type DecryptedSmtpMailbox,
} from "./mailboxes.js";
import { findPlaceholder } from "./placeholders.js";
import { loadProfile, sendingGaps } from "./profile.js";
import type { CompanyConfig } from "./profiles.js";
import * as suppression from "./suppression.js";
import { jobLabel, type Draft, type JobRecord } from "./types.js";

export { findPlaceholder } from "./placeholders.js";

export class SendError extends Error {
  /** The server had the whole letter but never answered: it may have been delivered. */
  readonly maybeSent: boolean;
  constructor(message: string, options: { cause?: unknown; maybeSent?: boolean } = {}) {
    super(message, { cause: options.cause });
    this.name = "SendError";
    this.maybeSent = options.maybeSent === true;
  }
}

/**
 * Recipient addresses come out of a transcribed video, i.e. untrusted text.
 * A CR/LF or a comma smuggled into an address is a header-injection vector, so
 * validate strictly here rather than trusting the address as parsed.
 */
const ADDRESS_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

export function assertSafeAddress(address: string, label = "address"): string {
  const trimmed = address.trim();
  if (/[\r\n\0]/.test(address)) {
    throw new SendError(`${label} contains a line break or null byte — refusing to send`);
  }
  if (!ADDRESS_RE.test(trimmed)) {
    throw new SendError(`${label} is not a single valid email address: ${JSON.stringify(address)}`);
  }
  return trimmed;
}

/** "Dilip Singh - CV.pdf", falling back to the file's own name. */
export function attachmentName(senderName: string, path: string): string {
  const original = basename(path);
  const extension = original.includes(".") ? original.slice(original.lastIndexOf(".")) : "";
  const safe = senderName.replace(/[^\p{L}\p{N} .'-]/gu, "").trim();
  return safe ? `${safe} - CV${extension}` : original;
}

function assertSafeHeaderValue(value: string, label: string): string {
  if (typeof value !== "string") {
    throw new SendError(`${label} is missing or not a string — refusing to send`);
  }
  if (/[\r\n\0]/.test(value)) {
    throw new SendError(`${label} contains a line break — refusing to send`);
  }
  return value;
}

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
}

/**
 * Gmail app passwords are 16 letters, usually shown in four groups of four.
 * People routinely paste their account password, or something else entirely —
 * saying so here is far more useful than the opaque 535 auth failure Gmail
 * returns.
 */
export function appPasswordProblem(host: string, pass: string): string | undefined {
  if (!/gmail\.com|googlemail\.com/i.test(host)) return undefined;
  const compact = pass.replace(/\s+/g, "");
  if (/^[a-z]{16}$/i.test(compact)) return undefined;
  const shape = /^\d+$/.test(compact) ? `${compact.length} digits` : `${compact.length} characters`;
  return (
    `SMTP_PASS does not look like a Gmail app password (got ${shape}; expected 16 letters). ` +
    `Your normal account password will not work. Turn on 2-Step Verification, then create one at ` +
    `https://myaccount.google.com/apppasswords and paste it into .env`
  );
}

/** Which of the SMTP values are still the template's. */
export function placeholderCredentials(env: NodeJS.ProcessEnv = process.env): string[] {
  return placeholderEnvCredentials(env);
}

/**
 * Whether the credentials are real enough to try, and why not if they are not.
 *
 * Deliberately not a hard refusal to start. Drafting letters, working the link queue and
 * tracking applications all need no mail at all, and a tracker that will not boot because
 * SMTP is unset would be worse than one that simply cannot send. So this disarms sending and
 * says so loudly; ALLOW_SEND already has to be set on top.
 */
export function credentialProblem(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return envCredentialProblem(env);
}

/**
 * Extra mailboxes. The first is SMTP_*, the rest SMTP2_* to SMTP5_*, so an
 * existing .env keeps working unchanged.
 */
export function accountEnv(id: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  try {
    return envAccountSlice(id, env);
  } catch (error) {
    throw new SendError((error as Error).message, { cause: error });
  }
}

/** True only for dedicated company mailboxes (`2`–`5` in local mode, or `db:<id>`). Mailbox `1` is reserved for `me`. */
export function isCompanyMailboxId(id: string | undefined): boolean {
  const trimmed = (id ?? "").trim();
  return /^[2-5]$/.test(trimmed) || isDbMailboxId(trimmed);
}

/**
 * Validates that a company mailbox id is explicitly set, is not the personal
 * default (`1`), and refers to a valid dedicated mailbox (`2`–`5` or `db:<id>`).
 */
export function assertCompanyMailboxId(id: string | undefined): string {
  const trimmed = (id ?? "").trim();
  if (!trimmed) {
    throw new SendError("Company mailbox is not set in company.json (select a mailbox or set mailboxId to 2–5).");
  }
  if (trimmed === "1") {
    throw new SendError(
      "Company mail cannot use mailbox 1 (the personal default). Choose a dedicated company mailbox (2–5 or a saved mailbox).",
    );
  }
  if (!/^[2-5]$/.test(trimmed) && !isDbMailboxId(trimmed)) {
    throw new SendError(
      `Invalid company mailbox id ${JSON.stringify(trimmed)} — select a saved mailbox or set mailboxId to 2–5 in company.json.`,
    );
  }
  return trimmed;
}

export interface CompanyMailboxStatus {
  ok: boolean;
  id?: string;
  from?: string;
  host?: string;
  replyTo?: string;
  problem?: string;
}

/**
 * Checks whether a company's configured mailbox is valid and ready to send.
 * Resolves legacy ids (`2`–`5`) through `mailbox_aliases` first, and never
 * falls back to mailbox 1 or any other account.
 */
export function companyMailboxStatus(
  mailboxId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  profileId: string = DEFAULT_PROFILE_ID,
): CompanyMailboxStatus {
  let id: string;
  try {
    id = assertCompanyMailboxId(mailboxId);
  } catch (error) {
    return { ok: false, problem: (error as Error).message };
  }
  const found = findMailbox(profileId, id, env);
  if (!found) {
    if (isDbMailboxId(id)) {
      return { ok: false, id, problem: `Mailbox ${id} was not found in this profile.` };
    }
    if (isHosted(env)) {
      return {
        ok: false,
        id,
        problem: "Company mail in hosted mode must use a saved mailbox from Profile → Mailboxes.",
      };
    }
    const prefix = id === "1" ? "SMTP" : `SMTP${id}`;
    return {
      ok: false,
      id,
      problem:
        `Mailbox ${id} is not configured: set ${prefix}_HOST, ${prefix}_USER and ${prefix}_PASS in .env, ` +
        `or add it in Profile → Mailboxes.`,
    };
  }
  if (found.problem) {
    const labelled = found.source === "env"
      ? found.problem.replace(/\bSMTP_(HOST|USER|PASS)\b/g, `SMTP${id}_$1`)
      : found.problem;
    return { ok: false, id: found.id, problem: `Mailbox ${id}: ${labelled}` };
  }
  if (!found.from) {
    return { ok: false, id: found.id, problem: `Mailbox ${id} has no sender address.` };
  }
  let from: string;
  try {
    from = assertSafeAddress(found.from, `mailbox ${id} sender email`);
  } catch (error) {
    return { ok: false, id: found.id, problem: (error as Error).message };
  }
  return {
    ok: true,
    id: found.id,
    from,
    host: found.host,
    ...(found.replyTo ? { replyTo: found.replyTo } : {}),
  };
}

export interface SmtpAccount {
  id: string;
  from: string;
  host: string;
  /** Why this account cannot send, if it cannot. */
  problem?: string;
}

/** Every configured `.env` account, without passwords. */
export function smtpAccounts(env: NodeJS.ProcessEnv = process.env): SmtpAccount[] {
  return envSmtpAccounts(env).map(({ id, from, host, problem }) => ({
    id,
    from,
    host,
    ...(problem ? { problem } : {}),
  }));
}

export function readSmtpConfig(all: NodeJS.ProcessEnv = process.env, account = "1"): SmtpConfig {
  try {
    return readEnvSmtpConfig(all, account);
  } catch (error) {
    throw new SendError((error as Error).message, { cause: error });
  }
}

export function sendingAllowed(
  env: NodeJS.ProcessEnv = process.env,
  account = "1",
  profileId: string = DEFAULT_PROFILE_ID,
): boolean {
  // ALLOW_SEND is the user's intent; the resolved mailbox must also exist and be usable.
  if (env.ALLOW_SEND !== "1") return false;
  const trimmed = account.trim();
  if (!trimmed) return false;
  const found = findMailbox(profileId, trimmed, env);
  if (!found) return false;
  if (found.source === "db") return true;
  if (isHosted(env)) return false;
  return found.problem === undefined;
}

export interface PreparedMessage {
  to: string;
  from: string;
  subject: string;
  text: string;
  attachments: Array<{ filename: string; path: string }>;
  /** Which SMTP account sends it. */
  account: string;
  /** Profile that owns `account` (set when using a DB mailbox or explicit profile). */
  profileId?: string;
  replyTo?: string;
  /** True for company pitch messages (never attach a CV or hint about profile/cv.pdf). */
  isCompany?: boolean;
}

let addressChecker: ((address: string) => Promise<MailCheck>) | undefined;

/** Replaces the DNS deliverability check for tests so fake domains never touch DNS. */
export function setAddressChecker(checker: ((address: string) => Promise<MailCheck>) | undefined): void {
  addressChecker = checker;
}

async function verifyDeliverable(to: string): Promise<void> {
  const deliverable = await (addressChecker ?? checkAddress)(to);
  if (deliverable === "bad-shape" || deliverable === "no-mail-server") {
    throw new SendError(`"${to}" is ${describeCheck(deliverable)} — not sent`);
  }
}

/** Deterministic SHA-256 hash tying a live company send to the exact previewed message. */
export function messageHash(
  message: Pick<PreparedMessage, "to" | "from" | "subject" | "text" | "account">,
  profileId: string,
  jobId: string,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        profileId,
        jobId,
        account: message.account,
        from: message.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
      }),
    )
    .digest("hex");
}

/** Builds and validates the message without connecting to anything. */
export async function prepare(
  job: JobRecord,
  draft: Draft,
  account?: string,
  profileId?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PreparedMessage> {
  const effectiveProfileId = profileId ?? DEFAULT_PROFILE_ID;
  const resolvedAccount =
    account?.trim() || (defaultMailboxFor(effectiveProfileId, env)?.id ?? "");
  if (!resolvedAccount) {
    throw new SendError("No mailbox configured — add one in Profile → Mailboxes.");
  }

  const profile = await loadProfile(effectiveProfileId);

  if (!job.contactEmail) {
    throw new SendError(
      `"${jobLabel(job)}" has no contact email` +
        (job.applyUrl ? ` — it has an apply URL, so submit it there: ${job.applyUrl}` : ""),
    );
  }
  const to = assertSafeAddress(job.contactEmail, "recipient");
  // A bounce costs sender reputation; refuse an address that cannot receive mail.
  await verifyDeliverable(to);

  let resolvedBox: DecryptedSmtpMailbox;
  try {
    resolvedBox = smtpConfigFor(effectiveProfileId, resolvedAccount, env);
  } catch (error) {
    throw new SendError((error as Error).message, { cause: error });
  }
  const senderEmail = assertSafeAddress(
    resolvedBox.source === "env" && resolvedBox.id === "1"
      ? profile.sender.email || resolvedBox.user
      : resolvedBox.from || resolvedBox.user,
    "sender email",
  );
  const replyTo = resolvedBox.replyTo;
  const canonicalAccount = resolvedBox.id;
  const senderName = assertSafeHeaderValue(profile.sender.name, "sender name");
  const from = senderName ? `"${senderName.replace(/"/g, "")}" <${senderEmail}>` : senderEmail;

  const subject = assertSafeHeaderValue(draft.subject, "subject");
  if (!subject.trim()) throw new SendError("draft has an empty subject");
  if (typeof draft.emailBody !== "string" || !draft.emailBody.trim()) {
    throw new SendError("draft has an empty body");
  }
  const placeholder = findPlaceholder(subject, draft.emailBody);
  if (placeholder) {
    throw new SendError(
      `draft still contains an unfilled placeholder ${JSON.stringify(placeholder)} — ` +
        `fill in profile/ and redraft before sending`,
    );
  }

  // Drafts written before the availability guard existed are still on disk, and
  // a stale one must not go out promising a start date the candidate never gave.
  const answers = answersForJob(profile.answers, `${job.location ?? ""} ${job.role} ${job.raw ?? ""}`);
  const claim = findUnsupportedClaim(answers, subject, draft.emailBody);
  if (claim) {
    throw new SendError(
      `draft claims ${claim} — profile/answers.md does not state it. ` +
        `Fill in profile/answers.md, or redraft to remove the claim`,
    );
  }

  // A draft written before cv.md was edited can contradict the attachment it is
  // sent with, which is worse than either number on its own.
  const mismatch = findExperienceMismatch(profile.cv, subject, draft.emailBody);
  if (mismatch) throw new SendError(`draft says ${mismatch}`);

  /**
   * Anything about the writer that the CV does not show: a skill, an employer, a degree, a certificate,
   * a figure. Two real drafts: "My background in Go … suits the role at Stripe", from a CV without Go, and
   * "my skills in .NET and Angular".
   *
   * A refusal, not a warning: in a bulk run nobody is reading each letter.
   */
  const claims = findCvClaims(draft.emailBody, { ...(await cvRecord(effectiveProfileId)), answers: profile.answers }, job);
  if (claims.length > 0) {
    throw new SendError(
      `draft claims ${describeCvClaim(claims[0]!)}\n` +
        (claims.length > 1 ? `    Also: ${claims.slice(1).map((claim) => claim.claim).join(", ")}.\n` : "") +
        "    Edit the letter or redraft it. If it is true, add it in Profile → Resume & CV.",
    );
  }

  // A recruiter sees the filename before anything else, so send "Dilip Singh -
  // CV.pdf" rather than the generic "cv.pdf" sitting in profile/.
  const attachments = profile.cvAttachment
    ? [{ filename: attachmentName(profile.sender.name, profile.cvAttachment), path: profile.cvAttachment }]
    : [];

  const result: PreparedMessage = {
    to,
    from,
    subject,
    text: draft.emailBody,
    attachments,
    account: canonicalAccount,
    replyTo,
  };
  if (profileId !== undefined || isDbMailboxId(canonicalAccount)) {
    result.profileId = effectiveProfileId;
  }
  return result;
}

export function renderPreview(
  message: PreparedMessage,
  options?: { company?: boolean },
): string {
  const isCompany = options?.company ?? message.isCompany === true;
  const attachmentLine =
    message.attachments.length > 0
      ? message.attachments.map((a) => a.filename).join(", ")
      : isCompany
        ? "(none)"
        : "(none — add profile/cv.pdf)";
  return [
    `From:        ${message.from}`,
    `To:          ${message.to}`,
    `Subject:     ${message.subject}`,
    `Attachments: ${attachmentLine}`,
    "",
    message.text,
  ].join("\n");
}

const transporters = new Map<string, Transporter>();
let transportFactory: ((config: SmtpConfig, account: string) => Transporter) | undefined;

/** Replaces SMTP transport creation for tests so no test can ever reach a real server. */
export function setTransportFactory(
  factory: ((config: SmtpConfig, account: string) => Transporter) | undefined,
): void {
  transportFactory = factory;
  transporters.clear();
}

function getTransporter(
  account: string,
  env: NodeJS.ProcessEnv = process.env,
  profileId: string = DEFAULT_PROFILE_ID,
): Transporter {
  const config = smtpConfigFor(profileId, account, env);
  if (transportFactory) {
    return transportFactory(config, config.id);
  }
  const scope = config.source === "db" ? profileId : "env";
  const cacheKey = `${scope}:${config.id}:${config.host}:${config.port}:${config.secure}:${config.user}`;
  const existing = transporters.get(cacheKey);
  if (existing) return existing;
  const transporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: { user: config.user, pass: config.pass },
  });
  // Tells `handOver` when the last byte of a letter has been passed on, which nodemailer's own errors do not say.
  transporter.use("stream", (letter, done) => {
    const { onHandedOver } = letter.data as { onHandedOver?: () => void };
    // The last stream in the chain, and its "end": earlier ones finish into a buffer before the server is even
    // asked to take a short letter.
    if (onHandedOver) {
      letter.message.processFunc((input) => {
        const last = new PassThrough().once("end", onHandedOver);
        input.once("error", (error) => last.destroy(error)); // An attachment that cannot be read.
        return input.pipe(last);
      });
    }
    done();
  });
  transporters.set(cacheKey, transporter);
  return transporter;
}

/** Gives one letter to the mail server and returns its message id. */
async function handOver(transporter: Transporter, letter: SendMailOptions): Promise<string> {
  let handedOver = false;
  const onHandedOver = () => {
    handedOver = true;
  };
  try {
    const info = await withSendSlot(() => transporter.sendMail({ ...letter, onHandedOver } as SendMailOptions));
    return info.messageId;
  } catch (error) {
    const reason = (error as Error).message;
    // An answer from the server means it refused the letter. Silence after it had all of it means nobody knows.
    if (handedOver && (error as { responseCode?: number }).responseCode === undefined) {
      throw new SendError(`the connection dropped after the letter was handed over, so it may have been sent (${reason})`, {
        cause: error,
        maybeSent: true,
      });
    }
    throw new SendError(reason, { cause: error });
  }
}

/**
 * Re-validates the exact company pitch text against `company.json`, `facts.md`,
 * placeholders, opt-out line, and private lead notes/source.
 */
function assertCompanyMessageText(
  subject: string,
  text: string,
  company: CompanyConfig,
  facts: string,
  job: JobRecord,
): void {
  assertSafeHeaderValue(subject, "subject");
  if (typeof subject !== "string" || !subject.trim()) throw new SendError("draft has an empty subject");
  if (typeof text !== "string" || !text.trim()) throw new SendError("draft has an empty body");
  const placeholder = findPlaceholder(subject, text);
  if (placeholder) {
    throw new SendError(
      `draft still contains an unfilled placeholder ${JSON.stringify(placeholder)} — fix it before sending`,
    );
  }
  if (!hasOptOutLine(text)) {
    throw new SendError("company pitch is missing the required opt-out line — refusing to send");
  }
  const issues = findCompanyUnsupportedClaims(`${subject}\n\n${text}`, company, facts, job);
  if (issues.length > 0) {
    throw new SendError(formatCompanyClaimErrors(issues));
  }
}

/**
 * Builds and validates a company pitch message without touching the personal profile,
 * attaching any CV, or falling back to any other mailbox.
 */
export async function prepareCompany(
  job: JobRecord,
  draft: Draft,
  company: CompanyConfig,
  facts: string,
  env: NodeJS.ProcessEnv = process.env,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<PreparedMessage> {
  const mailbox = companyMailboxStatus(company.mailboxId, env, profileId);
  if (!mailbox.ok || !mailbox.id || !mailbox.from) {
    throw new SendError(mailbox.problem ?? "Company mailbox is not configured.");
  }

  if (!job.contactEmail) {
    throw new SendError(
      `"${jobLabel(job)}" has no contact email` +
        (job.applyUrl ? ` — it has a website: ${job.applyUrl}` : ""),
    );
  }
  const to = assertSafeAddress(job.contactEmail, "recipient");
  const suppressed = suppression.blockReason(to);
  if (suppressed) throw new SendError(suppressed);
  await verifyDeliverable(to);

  // From address MUST be the company mailbox's own address — never personal profile or fallback.
  // Display name is strictly the company name, never a personal senderName.
  const senderEmail = assertSafeAddress(mailbox.from, `mailbox ${mailbox.id} sender email`);
  const displayName = assertSafeHeaderValue(company.name || "", "company name");
  const from = displayName ? `"${displayName.replace(/"/g, "")}" <${senderEmail}>` : senderEmail;

  const subject = assertSafeHeaderValue(draft.subject, "subject");
  assertCompanyMessageText(subject, draft.emailBody, company, facts, job);

  const replyToRaw = mailbox.replyTo;
  const replyTo = replyToRaw ? assertSafeAddress(replyToRaw, "reply-to") : undefined;

  return {
    to,
    from,
    subject,
    text: draft.emailBody,
    attachments: [],
    account: mailbox.id,
    ...(isDbMailboxId(mailbox.id) ? { profileId } : {}),
    replyTo,
    isCompany: true,
  };
}

/**
 * Sends a single validated company pitch strictly through the company's own mailbox.
 * Re-checks ALLOW_SEND, mailbox ownership, zero attachments, suppression list,
 * placeholders, opt-out line, and claim guard on the exact text being sent.
 */
export async function sendCompany(
  message: PreparedMessage,
  company: CompanyConfig,
  facts: string,
  job: JobRecord,
  env: NodeJS.ProcessEnv = process.env,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<string> {
  const effectiveProfileId = message.profileId ?? profileId;
  const mailboxId = assertCompanyMailboxId(company.mailboxId);
  const mailbox = companyMailboxStatus(mailboxId, env, effectiveProfileId);
  if (!mailbox.ok || !mailbox.id || !mailbox.from) {
    throw new SendError(mailbox.problem ?? `Mailbox ${mailboxId} is not configured.`);
  }
  const resolvedMessageBox = findMailbox(effectiveProfileId, message.account, env);
  if (!resolvedMessageBox || resolvedMessageBox.id !== mailbox.id) {
    throw new SendError(
      `Company message account "${message.account}" does not match company.json mailboxId "${mailboxId}" — refusing to send`,
    );
  }
  if (env.ALLOW_SEND !== "1") {
    throw new SendError("ALLOW_SEND is not set to 1 — refusing to send (see .env.example)");
  }
  if (message.attachments.length > 0) {
    throw new SendError("Company mail must not include any attachments — refusing to send");
  }

  // Ensure the From header email matches the company mailbox's own address exactly.
  const angle = /<([^<>]+)>\s*$/.exec(message.from);
  const fromEmail = assertSafeAddress(angle ? angle[1]! : message.from, "from address").toLowerCase();
  if (fromEmail !== mailbox.from.toLowerCase()) {
    throw new SendError(
      `From address "${fromEmail}" does not match mailbox ${mailboxId} address "${mailbox.from}" — refusing to send`,
    );
  }

  const to = assertSafeAddress(message.to, "recipient");
  const suppressed = suppression.blockReason(to);
  if (suppressed) throw new SendError(suppressed);

  assertCompanyMessageText(message.subject, message.text, company, facts, job);

  return handOver(getTransporter(mailboxId, env, effectiveProfileId), {
    replyTo: message.replyTo,
    from: message.from,
    to,
    subject: message.subject,
    text: message.text,
    attachments: [],
  });
}

/** A plain follow-up or reply from a company mailbox (2–5 or db:<id>). No attachments, never mailbox 1. */
export async function sendCompanyText(
  input: { mailboxId: string; displayName: string; to: string; subject: string; text: string; profileId?: string },
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const effectiveProfileId = input.profileId ?? DEFAULT_PROFILE_ID;
  const mailbox = companyMailboxStatus(input.mailboxId, env, effectiveProfileId);
  if (!mailbox.ok || !mailbox.id || !mailbox.from) {
    throw new SendError(mailbox.problem ?? "Company mailbox is not configured.");
  }
  const mailboxId = mailbox.id;
  const mailboxFrom = mailbox.from;
  if (env.ALLOW_SEND !== "1") throw new SendError("ALLOW_SEND is not set to 1 — refusing to send");
  const to = assertSafeAddress(input.to, "recipient");
  const suppressed = suppression.blockReason(to);
  if (suppressed) throw new SendError(suppressed);
  const name = assertSafeHeaderValue(input.displayName, "company name").replace(/"/g, "");
  const replyTo = mailbox.replyTo;
  return handOver(getTransporter(mailboxId, env, effectiveProfileId), {
    from: name ? `"${name}" <${mailboxFrom}>` : mailboxFrom,
    replyTo: replyTo ? assertSafeAddress(replyTo, "reply-to") : undefined,
    to,
    subject: assertSafeHeaderValue(input.subject, "subject"),
    text: input.text,
    attachments: [],
  });
}

/** Verifies the SMTP credentials without sending anything. */
export async function verifyConnection(
  account = "1",
  env: NodeJS.ProcessEnv = process.env,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<void> {
  const config = smtpConfigFor(profileId, account, env);
  try {
    await getTransporter(account, env, profileId).verify();
  } catch (error) {
    // An auth failure against Gmail is nearly always the app-password mistake;
    // attach that explanation rather than relaying "535 Bad credentials".
    const hint = appPasswordProblem(config.host, config.pass);
    const safeMsg = redactSecrets((error as Error).message, config.pass);
    throw new SendError(
      `SMTP connection failed: ${safeMsg}${hint ? `\n       ${hint}` : ""}`,
      { cause: error },
    );
  }
}

/** True when the recipient is your own address — a self-test, not outreach. */
async function isSelfAddressed(
  to: string,
  profileId: string = DEFAULT_PROFILE_ID,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const profile = await loadProfile(profileId);
  const own = [profile.sender.email, ...resolveMailboxes(profileId, env).map((a) => a.from)]
    .filter(Boolean)
    .map((address) => address.trim().toLowerCase());
  return own.includes(to.trim().toLowerCase());
}

export async function send(
  message: PreparedMessage,
  env: NodeJS.ProcessEnv = process.env,
  profileId?: string,
): Promise<string> {
  const effectiveProfileId = profileId ?? message.profileId ?? DEFAULT_PROFILE_ID;
  const suppressed = suppression.blockReason(message.to);
  if (suppressed) throw new SendError(suppressed);

  if (!sendingAllowed(env, message.account, effectiveProfileId)) {
    const problem = findMailbox(effectiveProfileId, message.account, env)?.problem;
    throw new SendError(problem ?? "ALLOW_SEND is not set to 1 — refusing to send (see .env.example)");
  }

  // Sending to yourself is always allowed — that is how you test the pipeline.
  // Sending to anyone else requires a real profile behind the letter.
  if (!(await isSelfAddressed(message.to, effectiveProfileId, env))) {
    const gaps = sendingGaps(await loadProfile(effectiveProfileId));
    if (gaps.length > 0) {
      throw new SendError(
        `Refusing to email ${message.to} until your profile is filled in:\n` +
          gaps.map((gap) => `         - ${gap}`).join("\n") +
          `\n       Sending to your own address is allowed for testing.`,
      );
    }
  }
  return handOver(getTransporter(message.account, env, effectiveProfileId), {
    replyTo: message.replyTo,
    from: message.from,
    to: message.to,
    subject: message.subject,
    text: message.text,
    attachments: message.attachments,
  });
}

export function sendDelaySeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.SEND_DELAY_SECONDS ?? 20);
  return Number.isFinite(raw) && raw >= 0 ? raw : 20;
}
