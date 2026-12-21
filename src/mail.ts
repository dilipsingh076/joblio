import { createHash } from "node:crypto";
import { checkAddress, describe as describeCheck, type MailCheck } from "./emailcheck.js";
import { basename } from "node:path";
import nodemailer, { type Transporter } from "nodemailer";
import { answersForJob, findExperienceMismatch, findUnsupportedClaim } from "./claims.js";
import { findFabricatedSkills } from "../shared/claims.js";
import {
  findCompanyUnsupportedClaims,
  formatCompanyClaimErrors,
  hasOptOutLine,
} from "../shared/company-claims.js";
import { findPlaceholder } from "./placeholders.js";
import { loadProfile, sendingGaps } from "./profile.js";
import type { CompanyConfig } from "./profiles.js";
import * as suppression from "./suppression.js";
import { jobLabel, type Draft, type JobRecord } from "./types.js";

export { findPlaceholder } from "./placeholders.js";

export class SendError extends Error {
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = "SendError";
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

/**
 * Values that are the template rather than a credential.
 *
 * `.env.example` exists to be copied, and the copy routinely gets used with its placeholders
 * still in it. Those fail authentication with the same opaque 535 as a wrong password, so the
 * user is left debugging Gmail rather than reading their own file. Naming them is cheaper than
 * letting anyone work that out.
 */
const PLACEHOLDERS = [
  /^your[-_.]?/i,
  /^x{3,}$/i,
  /^change[-_ ]?me$/i,
  /^(?:pass|password|secret|token|value|todo|fixme|placeholder)$/i,
  /^abcd\s?efgh\s?ijkl\s?mnop$/i,
  /^(?:you|me|user|email)@(?:example|test|domain)\./i,
  /^smtp\.example\./i,
  /^<.+>$/,
];

/** Which of the SMTP values are still the template's. */
export function placeholderCredentials(env: NodeJS.ProcessEnv = process.env): string[] {
  const found: string[] = [];
  for (const key of ["SMTP_HOST", "SMTP_USER", "SMTP_PASS"] as const) {
    const value = (env[key] ?? "").trim();
    // The value itself is never included in the message — see the note on redaction below.
    if (value && PLACEHOLDERS.some((pattern) => pattern.test(value))) found.push(key);
  }
  return found;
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
  const get = (key: string): string => (env[key] ?? "").trim();
  const missing = (["SMTP_HOST", "SMTP_USER", "SMTP_PASS"] as const).filter((key) => !get(key));
  if (missing.length > 0) return `SMTP is not configured — missing ${missing.join(", ")} in .env`;

  const placeholders = placeholderCredentials(env);
  if (placeholders.length > 0) {
    return (
      `${placeholders.join(", ")} still ${placeholders.length === 1 ? "holds" : "hold"} the ` +
      `template value from .env.example. Sending is disabled until real credentials are in .env.`
    );
  }
  return appPasswordProblem(get("SMTP_HOST"), get("SMTP_PASS"));
}

/**
 * Extra mailboxes. The first is SMTP_*, the rest SMTP2_* to SMTP5_*, so an
 * existing .env keeps working unchanged.
 */
export function accountEnv(id: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (id === "1") return env;
  if (!/^[2-5]$/.test(id)) throw new SendError(`there is no SMTP account "${id}"`);
  const pick = (key: string) => env[`SMTP${id}_${key}`];
  return {
    SMTP_HOST: pick("HOST"),
    SMTP_PORT: pick("PORT"),
    SMTP_SECURE: pick("SECURE"),
    SMTP_USER: pick("USER"),
    SMTP_PASS: pick("PASS"),
  };
}

/** True only for dedicated company mailboxes (2–5). Mailbox 1 is reserved for `me`. */
export function isCompanyMailboxId(id: string | undefined): boolean {
  const trimmed = (id ?? "").trim();
  return /^[2-5]$/.test(trimmed);
}

/**
 * Validates that a company mailbox id is explicitly set, is not the personal
 * default (`1`), and refers to a valid dedicated mailbox (`2`–`5`).
 */
export function assertCompanyMailboxId(id: string | undefined): string {
  const trimmed = (id ?? "").trim();
  if (!trimmed) {
    throw new SendError("Company mailbox is not set in company.json (set mailboxId to 2–5).");
  }
  if (trimmed === "1") {
    throw new SendError(
      "Company mail cannot use mailbox 1 (the personal default). Choose a dedicated company mailbox (2–5).",
    );
  }
  if (!/^[2-5]$/.test(trimmed)) {
    throw new SendError(
      `Invalid company mailbox id ${JSON.stringify(trimmed)} — set mailboxId to 2–5 in company.json.`,
    );
  }
  return trimmed;
}

export interface CompanyMailboxStatus {
  ok: boolean;
  id?: string;
  from?: string;
  host?: string;
  problem?: string;
}

/**
 * Checks whether a company's configured mailbox is valid and ready to send.
 * Never falls back to mailbox 1 or any other account.
 */
export function companyMailboxStatus(
  mailboxId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): CompanyMailboxStatus {
  let id: string;
  try {
    id = assertCompanyMailboxId(mailboxId);
  } catch (error) {
    return { ok: false, problem: (error as Error).message };
  }
  const own = accountEnv(id, env);
  const rawProblem = credentialProblem(own);
  if (rawProblem) {
    const labelled = rawProblem.replace(/\bSMTP_(HOST|USER|PASS)\b/g, `SMTP${id}_$1`);
    return { ok: false, id, problem: `Mailbox ${id}: ${labelled}` };
  }
  const fromRaw = env[`SMTP${id}_FROM`]?.trim() || own.SMTP_USER?.trim() || "";
  if (!fromRaw) {
    return { ok: false, id, problem: `Mailbox ${id} has no sender address (set SMTP${id}_FROM or SMTP${id}_USER).` };
  }
  let from: string;
  try {
    from = assertSafeAddress(fromRaw, `mailbox ${id} sender email`);
  } catch (error) {
    return { ok: false, id, problem: (error as Error).message };
  }
  return { ok: true, id, from, host: own.SMTP_HOST?.trim() ?? "" };
}

export interface SmtpAccount {
  id: string;
  from: string;
  host: string;
  /** Why this account cannot send, if it cannot. */
  problem?: string;
}

/** Every configured account, without passwords. */
export function smtpAccounts(env: NodeJS.ProcessEnv = process.env): SmtpAccount[] {
  return ["1", "2", "3", "4", "5"].flatMap((id) => {
    const own = accountEnv(id, env);
    if (!own.SMTP_HOST?.trim() && !own.SMTP_USER?.trim()) return [];
    const from = (id === "1" ? undefined : env[`SMTP${id}_FROM`]?.trim()) || own.SMTP_USER?.trim() || "";
    return [{ id, from, host: own.SMTP_HOST?.trim() ?? "", problem: credentialProblem(own) }];
  });
}

export function readSmtpConfig(all: NodeJS.ProcessEnv = process.env, account = "1"): SmtpConfig {
  const env = accountEnv(account, all);
  // Trim: values pasted into a .env file routinely carry a trailing space, and
  // a space in the SMTP username fails authentication for no visible reason.
  const get = (key: string): string => (env[key] ?? "").trim();

  const missing = (["SMTP_HOST", "SMTP_USER", "SMTP_PASS"] as const).filter((key) => !get(key));
  if (missing.length > 0) {
    throw new SendError(
      `SMTP is not configured — missing ${missing.join(", ")}.\n` +
        `       Put them in .env (not .env.example — that is the shared template). ` +
        `Copy it first if needed:  cp .env.example .env`,
    );
  }

  const port = Number(get("SMTP_PORT") || 465);
  if (!Number.isInteger(port) || port <= 0) {
    throw new SendError(`SMTP_PORT is not a valid port: ${env.SMTP_PORT}`);
  }

  return {
    host: get("SMTP_HOST"),
    port,
    secure: (get("SMTP_SECURE") || "true").toLowerCase() !== "false",
    user: get("SMTP_USER"),
    pass: get("SMTP_PASS"),
  };
}

export function sendingAllowed(env: NodeJS.ProcessEnv = process.env, account = "1"): boolean {
  // ALLOW_SEND is the user's intent; credentialProblem is whether it can be honoured. Both
  // must hold, so ALLOW_SEND=1 with a template password cannot reach a real mail server.
  return env.ALLOW_SEND === "1" && credentialProblem(accountEnv(account, env)) === undefined;
}

export interface PreparedMessage {
  to: string;
  from: string;
  subject: string;
  text: string;
  attachments: Array<{ filename: string; path: string }>;
  /** Which SMTP account sends it. */
  account: string;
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
export async function prepare(job: JobRecord, draft: Draft, account = "1"): Promise<PreparedMessage> {
  const profile = await loadProfile();

  if (!job.contactEmail) {
    throw new SendError(
      `"${jobLabel(job)}" has no contact email` +
        (job.applyUrl ? ` — it has an apply URL, so submit it there: ${job.applyUrl}` : ""),
    );
  }
  const to = assertSafeAddress(job.contactEmail, "recipient");
  // A bounce costs sender reputation; refuse an address that cannot receive mail.
  await verifyDeliverable(to);

  // The profile's address belongs to the first account; another mailbox sends as itself.
  const senderEmail = assertSafeAddress(
    account === "1"
      ? profile.sender.email || readSmtpConfig().user
      : smtpAccounts().find((a) => a.id === account)?.from || readSmtpConfig(process.env, account).user,
    "sender email",
  );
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
   * A technology the CV does not mention, claimed as the candidate's own.
   *
   * This check existed in `shared/` and in the web app and not here, which is the wrong way round:
   * this is the path that actually sends, and it can send 206 letters from one command.
   *
   * Measured on the 206 drafts on disk, nine were claiming something the CV does not contain. Two of
   * them are worth quoting, because they are what an unguarded `send --all` would have posted:
   *
   *   to Stripe, for a Go role — "My background in Go, as evidenced by my experience with micro
   *   frontends and REST APIs, suits the role at Stripe."
   *
   *   to a GPU algorithms role — "excited to work with C++ as I have extensive experience in
   *   front-end development using React.js and single-spa-react, which are close equivalents to C++."
   *
   * Neither is a phrasing problem. Both are a claim of competence the CV does not support, and the
   * recruiter reading it knows the CV better than the model that wrote the sentence.
   *
   * A refusal, not a warning. The alternative — printing a caution and sending anyway — is the same
   * as not checking, because the whole point of `--all` is that nobody is reading each one.
   */
  const fabricated = findFabricatedSkills(draft.emailBody, profile.cv, job.company);
  if (fabricated.length > 0) {
    const first = fabricated[0]!;
    throw new SendError(
      `draft claims ${fabricated.map((item) => item.skill).join(", ")}, which your CV does not ` +
        `mention:\n      "${first.sentence.replace(/\s+/g, " ").slice(0, 160)}"\n` +
        `    Redraft it (\`draft --id ${job.id} --force\`), or add the skill to your CV if you do have it.`,
    );
  }

  // A recruiter sees the filename before anything else, so send "Dilip Singh -
  // CV.pdf" rather than the generic "cv.pdf" sitting in profile/.
  const attachments = profile.cvAttachment
    ? [{ filename: attachmentName(profile.sender.name, profile.cvAttachment), path: profile.cvAttachment }]
    : [];

  const replyTo = account === "1" ? undefined : process.env[`SMTP${account}_REPLY_TO`]?.trim() || undefined;
  return { to, from, subject, text: draft.emailBody, attachments, account, replyTo };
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

function getTransporter(account: string, env: NodeJS.ProcessEnv = process.env): Transporter {
  const config = readSmtpConfig(env, account);
  if (transportFactory) {
    return transportFactory(config, account);
  }
  const cacheKey = `${account}:${config.host}:${config.port}:${config.secure}:${config.user}`;
  const existing = transporters.get(cacheKey);
  if (existing) return existing;
  const transporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: { user: config.user, pass: config.pass },
  });
  transporters.set(cacheKey, transporter);
  return transporter;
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
): Promise<PreparedMessage> {
  const mailbox = companyMailboxStatus(company.mailboxId, env);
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

  const replyToRaw = env[`SMTP${mailbox.id}_REPLY_TO`]?.trim();
  const replyTo = replyToRaw ? assertSafeAddress(replyToRaw, "reply-to") : undefined;

  return {
    to,
    from,
    subject,
    text: draft.emailBody,
    attachments: [],
    account: mailbox.id,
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
): Promise<string> {
  const mailboxId = assertCompanyMailboxId(company.mailboxId);
  if (message.account !== mailboxId) {
    throw new SendError(
      `Company message account "${message.account}" does not match company.json mailboxId "${mailboxId}" — refusing to send`,
    );
  }
  const mailbox = companyMailboxStatus(mailboxId, env);
  if (!mailbox.ok || !mailbox.from) {
    throw new SendError(mailbox.problem ?? `Mailbox ${mailboxId} is not configured.`);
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

  try {
    const info = await getTransporter(mailboxId, env).sendMail({
      replyTo: message.replyTo,
      from: message.from,
      to,
      subject: message.subject,
      text: message.text,
      attachments: [],
    });
    return info.messageId;
  } catch (error) {
    throw new SendError((error as Error).message, { cause: error });
  }
}

/** A plain follow-up or reply from a company mailbox (2–5). No attachments, never mailbox 1. */
export async function sendCompanyText(
  input: { mailboxId: string; displayName: string; to: string; subject: string; text: string },
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const mailbox = companyMailboxStatus(input.mailboxId, env);
  if (!mailbox.ok || !mailbox.id || !mailbox.from) {
    throw new SendError(mailbox.problem ?? "Company mailbox is not configured.");
  }
  if (env.ALLOW_SEND !== "1") throw new SendError("ALLOW_SEND is not set to 1 — refusing to send");
  const to = assertSafeAddress(input.to, "recipient");
  const suppressed = suppression.blockReason(to);
  if (suppressed) throw new SendError(suppressed);
  const name = assertSafeHeaderValue(input.displayName, "company name").replace(/"/g, "");
  const replyTo = env[`SMTP${mailbox.id}_REPLY_TO`]?.trim();
  try {
    const info = await getTransporter(mailbox.id, env).sendMail({
      from: name ? `"${name}" <${mailbox.from}>` : mailbox.from,
      replyTo: replyTo ? assertSafeAddress(replyTo, "reply-to") : undefined,
      to,
      subject: assertSafeHeaderValue(input.subject, "subject"),
      text: input.text,
      attachments: [],
    });
    return info.messageId;
  } catch (error) {
    throw new SendError((error as Error).message, { cause: error });
  }
}

/** Verifies the SMTP credentials without sending anything. */
export async function verifyConnection(
  account = "1",
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const config = readSmtpConfig(env, account);
  try {
    await getTransporter(account, env).verify();
  } catch (error) {
    // An auth failure against Gmail is nearly always the app-password mistake;
    // attach that explanation rather than relaying "535 Bad credentials".
    const hint = appPasswordProblem(config.host, config.pass);
    throw new SendError(
      `SMTP connection failed: ${(error as Error).message}${hint ? `\n       ${hint}` : ""}`,
      { cause: error },
    );
  }
}

/** True when the recipient is your own address — a self-test, not outreach. */
async function isSelfAddressed(to: string): Promise<boolean> {
  const profile = await loadProfile();
  const own = [profile.sender.email, ...smtpAccounts().map((a) => a.from)]
    .filter(Boolean)
    .map((address) => address.trim().toLowerCase());
  return own.includes(to.trim().toLowerCase());
}

export async function send(message: PreparedMessage): Promise<string> {
  const suppressed = suppression.blockReason(message.to);
  if (suppressed) throw new SendError(suppressed);

  if (!sendingAllowed(process.env, message.account)) {
    const problem = smtpAccounts().find((a) => a.id === message.account)?.problem;
    throw new SendError(problem ?? "ALLOW_SEND is not set to 1 — refusing to send (see .env.example)");
  }

  // Sending to yourself is always allowed — that is how you test the pipeline.
  // Sending to anyone else requires a real profile behind the letter.
  if (!(await isSelfAddressed(message.to))) {
    const gaps = sendingGaps(await loadProfile());
    if (gaps.length > 0) {
      throw new SendError(
        `Refusing to email ${message.to} until your profile is filled in:\n` +
          gaps.map((gap) => `         - ${gap}`).join("\n") +
          `\n       Sending to your own address is allowed for testing.`,
      );
    }
  }
  try {
    const info = await getTransporter(message.account).sendMail({
      replyTo: message.replyTo,
      from: message.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      attachments: message.attachments,
    });
    return info.messageId;
  } catch (error) {
    throw new SendError((error as Error).message, { cause: error });
  }
}

export function sendDelaySeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.SEND_DELAY_SECONDS ?? 20);
  return Number.isFinite(raw) && raw >= 0 ? raw : 20;
}
