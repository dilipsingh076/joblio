import { basename } from "node:path";
import nodemailer, { type Transporter } from "nodemailer";
import { findExperienceMismatch, findUnsupportedClaim } from "./claims.js";
import { findFabricatedSkills } from "../shared/claims.js";
import { findPlaceholder } from "./placeholders.js";
import { loadProfile, sendingGaps } from "./profile.js";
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

export function readSmtpConfig(env: NodeJS.ProcessEnv = process.env): SmtpConfig {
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

export function sendingAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  // ALLOW_SEND is the user's intent; credentialProblem is whether it can be honoured. Both
  // must hold, so ALLOW_SEND=1 with a template password cannot reach a real mail server.
  return env.ALLOW_SEND === "1" && credentialProblem(env) === undefined;
}

export interface PreparedMessage {
  to: string;
  from: string;
  subject: string;
  text: string;
  attachments: Array<{ filename: string; path: string }>;
}

/** Builds and validates the message without connecting to anything. */
export async function prepare(job: JobRecord, draft: Draft): Promise<PreparedMessage> {
  const profile = await loadProfile();

  if (!job.contactEmail) {
    throw new SendError(
      `"${jobLabel(job)}" has no contact email` +
        (job.applyUrl ? ` — it has an apply URL, so submit it there: ${job.applyUrl}` : ""),
    );
  }
  const to = assertSafeAddress(job.contactEmail, "recipient");

  const senderEmail = assertSafeAddress(
    profile.sender.email || readSmtpConfig().user,
    "sender email",
  );
  const senderName = assertSafeHeaderValue(profile.sender.name, "sender name");
  const from = senderName ? `"${senderName.replace(/"/g, "")}" <${senderEmail}>` : senderEmail;

  const subject = assertSafeHeaderValue(draft.subject, "subject");
  if (!subject.trim()) throw new SendError("draft has an empty subject");
  if (!draft.emailBody.trim()) throw new SendError("draft has an empty body");
  const placeholder = findPlaceholder(subject, draft.emailBody);
  if (placeholder) {
    throw new SendError(
      `draft still contains an unfilled placeholder ${JSON.stringify(placeholder)} — ` +
        `fill in profile/ and redraft before sending`,
    );
  }

  // Drafts written before the availability guard existed are still on disk, and
  // a stale one must not go out promising a start date the candidate never gave.
  const claim = findUnsupportedClaim(profile.answers, subject, draft.emailBody);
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

  return { to, from, subject, text: draft.emailBody, attachments };
}

export function renderPreview(message: PreparedMessage): string {
  const attachmentLine =
    message.attachments.length > 0
      ? message.attachments.map((a) => a.filename).join(", ")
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

let transporter: Transporter | undefined;

function getTransporter(): Transporter {
  if (transporter) return transporter;
  const config = readSmtpConfig();
  transporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: { user: config.user, pass: config.pass },
  });
  return transporter;
}

/** Verifies the SMTP credentials without sending anything. */
export async function verifyConnection(): Promise<void> {
  const config = readSmtpConfig();
  try {
    await getTransporter().verify();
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
  const own = [profile.sender.email, readSmtpConfig().user]
    .filter(Boolean)
    .map((address) => address.trim().toLowerCase());
  return own.includes(to.trim().toLowerCase());
}

export async function send(message: PreparedMessage): Promise<string> {
  if (!sendingAllowed()) {
    throw new SendError("ALLOW_SEND is not set to 1 — refusing to send (see .env.example)");
  }

  // Sending to yourself is always allowed — that is how you test the pipeline.
  // Sending to anyone else requires a real profile behind the letter.
  if (!(await isSelfAddressed(message.to))) {
    const gaps = sendingGaps(await loadProfile());
    if (gaps.length > 0) {
      throw new SendError(
        `Refusing to email ${message.to} until your profile is filled in:\n` +
          gaps.map((gap) => `         - ${gap}`).join("\n") +
          `\n       Sending to your own address (${readSmtpConfig().user}) is allowed for testing.`,
      );
    }
  }
  try {
    const info = await getTransporter().sendMail({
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
