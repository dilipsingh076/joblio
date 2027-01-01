import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { isHosted } from "./auth.js";
import { DEFAULT_PROFILE_ID, database, transaction } from "./db.js";
import {
  appPasswordProblem,
  assertSafeAddress,
  type SmtpConfig,
} from "./mail.js";
import { dataDirFor } from "./paths.js";
import { assertProfileExists, listProfiles, readCompanyData } from "./profiles.js";
import { encryptionAvailable, encryptionProblem, open, seal } from "./secrets.js";
import { PROVIDERS } from "./usermail.js";

/**
 * Per-profile mailboxes stored encrypted in SQLite (`mailboxes` table).
 *
 * Passwords are encrypted with AES-256-GCM via `secrets.ts` (`PORTAL_SECRET_KEY`).
 * They are verified with the mail server BEFORE saving, decrypted only inside
 * server-side sending/scanning calls, never logged, never echoed in errors, and
 * never returned in any listing or API response.
 */

export const DB_MAILBOX_PREFIX = "db:";
const RAW_MAILBOX_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,253}[A-Za-z0-9])?$/;

export class MailboxError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "MailboxError";
    this.status = status;
  }
}

export function isDbMailboxId(id: string | undefined): boolean {
  if (typeof id !== "string") return false;
  const trimmed = id.trim();
  if (!trimmed.startsWith(DB_MAILBOX_PREFIX)) return false;
  return RAW_MAILBOX_ID_RE.test(trimmed.slice(DB_MAILBOX_PREFIX.length));
}

export function rawDbMailboxId(id: string): string {
  const trimmed = id.trim();
  return trimmed.startsWith(DB_MAILBOX_PREFIX)
    ? trimmed.slice(DB_MAILBOX_PREFIX.length)
    : trimmed;
}

export function toAccountId(rawId: string): string {
  return `${DB_MAILBOX_PREFIX}${rawId}`;
}

export function isLegacyMailboxId(id: string | undefined): boolean {
  return typeof id === "string" && /^[1-5]$/.test(id.trim());
}

/**
 * Placeholder patterns shipped in `.env.example` so unedited copies fail loudly
 * instead of hitting a mail server with an opaque 535 error.
 */
const ENV_PLACEHOLDERS = [
  /^your[-_.]?/i,
  /^x{3,}$/i,
  /^change[-_ ]?me$/i,
  /^(?:pass|password|secret|token|value|todo|fixme|placeholder)$/i,
  /^abcd\s?efgh\s?ijkl\s?mnop$/i,
  /^(?:you|me|user|email)@(?:example|test|domain)\./i,
  /^smtp\.example\./i,
  /^<.+>$/,
];

/**
 * Slice `.env` down to a single legacy SMTP account (`"1"` = `SMTP_*`, `"2"`–`"5"` = `SMTPn_*`).
 * This module is the ONLY place in `src/` allowed to read `SMTP*` / `IMAP*` env vars.
 */
export function envAccountSlice(id: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (id === "1") return env;
  if (!/^[2-5]$/.test(id)) throw new MailboxError(`there is no SMTP account "${id}"`, 400);
  const pick = (key: string) => env[`SMTP${id}_${key}`];
  return {
    SMTP_HOST: pick("HOST"),
    SMTP_PORT: pick("PORT"),
    SMTP_SECURE: pick("SECURE"),
    SMTP_USER: pick("USER"),
    SMTP_PASS: pick("PASS"),
  };
}

/** Which of the SMTP env values still hold a template placeholder from `.env.example`. */
export function placeholderEnvCredentials(env: NodeJS.ProcessEnv = process.env): string[] {
  const found: string[] = [];
  for (const key of ["SMTP_HOST", "SMTP_USER", "SMTP_PASS"] as const) {
    const value = (env[key] ?? "").trim();
    if (value && ENV_PLACEHOLDERS.some((pattern) => pattern.test(value))) found.push(key);
  }
  return found;
}

/** Explains why an env SMTP slice cannot send, or `undefined` when it looks usable. */
export function envCredentialProblem(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const get = (key: string): string => (env[key] ?? "").trim();
  const missing = (["SMTP_HOST", "SMTP_USER", "SMTP_PASS"] as const).filter((key) => !get(key));
  if (missing.length > 0) {
    return `SMTP is not configured — missing ${missing.join(", ")}. Add a mailbox in Profile → Mailboxes.`;
  }

  const placeholders = placeholderEnvCredentials(env);
  if (placeholders.length > 0) {
    return (
      `${placeholders.join(", ")} still ${placeholders.length === 1 ? "holds" : "hold"} the ` +
      `template value from .env.example. Add a mailbox in Profile → Mailboxes or update .env.`
    );
  }
  return appPasswordProblem(get("SMTP_HOST"), get("SMTP_PASS"));
}

export function envReplyTo(accountId: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!/^[2-5]$/.test(accountId)) return undefined;
  return env[`SMTP${accountId}_REPLY_TO`]?.trim() || undefined;
}

export function envDailyLimit(env: NodeJS.ProcessEnv = process.env, mailboxId = "1"): number {
  const mailboxKey = mailboxId !== "1" && /^[2-5]$/.test(mailboxId) ? `SMTP${mailboxId}_DAILY_LIMIT` : undefined;
  const rawVal =
    mailboxKey && env[mailboxKey] !== undefined && env[mailboxKey]!.trim() !== ""
      ? env[mailboxKey]
      : (env.DAILY_SEND_LIMIT ?? env.OUTREACH_DAILY_LIMIT ?? 40);
  const raw = Number(rawVal);
  return Number.isFinite(raw) && raw >= 0 ? raw : 40;
}

export interface EnvSmtpAccount {
  id: string;
  from: string;
  host: string;
  user: string;
  replyTo?: string;
  problem?: string;
}

/** Raw `.env` SMTP accounts (`"1"`–`"5"`), without passwords. */
export function envSmtpAccounts(env: NodeJS.ProcessEnv = process.env): EnvSmtpAccount[] {
  return ["1", "2", "3", "4", "5"].flatMap((id) => {
    const own = envAccountSlice(id, env);
    if (!own.SMTP_HOST?.trim() && !own.SMTP_USER?.trim()) return [];
    const user = own.SMTP_USER?.trim() ?? "";
    const from = (id === "1" ? undefined : env[`SMTP${id}_FROM`]?.trim()) || user;
    const replyTo = envReplyTo(id, env);
    const problem = envCredentialProblem(own);
    return [{
      id,
      from,
      host: own.SMTP_HOST?.trim() ?? "",
      user,
      ...(replyTo ? { replyTo } : {}),
      ...(problem ? { problem } : {}),
    }];
  });
}

export function readEnvSmtpConfig(all: NodeJS.ProcessEnv = process.env, account = "1"): SmtpConfig {
  if (isDbMailboxId(account)) {
    throw new MailboxError(
      `Mailbox "${account}" is stored in the database; resolve it with smtpConfigFor(profileId, account).`,
      400,
    );
  }
  const env = envAccountSlice(account, all);
  const get = (key: string): string => (env[key] ?? "").trim();

  const missing = (["SMTP_HOST", "SMTP_USER", "SMTP_PASS"] as const).filter((key) => !get(key));
  if (missing.length > 0) {
    throw new MailboxError(
      `No mailbox credentials configured for "${account}" (missing ${missing.join(", ")}). Add a mailbox in Profile → Mailboxes.`,
      404,
    );
  }

  const port = Number(get("SMTP_PORT") || 465);
  if (!Number.isInteger(port) || port <= 0) {
    throw new MailboxError(`SMTP_PORT is not a valid port: ${env.SMTP_PORT}`, 400);
  }

  return {
    host: get("SMTP_HOST"),
    port,
    secure: (get("SMTP_SECURE") || "true").toLowerCase() !== "false",
    user: get("SMTP_USER"),
    pass: get("SMTP_PASS"),
  };
}

function readEnvImapInternal(
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
): { config: DecryptedImapMailbox; explicit: boolean } | undefined {
  const envId = accountId.trim() || "1";
  if (envId === "1") {
    const explicit = Boolean(env.IMAP_HOST?.trim() || env.IMAP_USER?.trim() || env.IMAP_PASS?.trim());
    const user = env.IMAP_USER?.trim() || env.SMTP_USER?.trim();
    const pass = env.IMAP_PASS?.trim() || env.SMTP_PASS?.trim();
    if (!user || !pass) return undefined;
    const host = env.IMAP_HOST?.trim() || guessImapHost(env.SMTP_HOST?.trim() ?? "", user);
    if (!host) return undefined;
    const port = Number(env.IMAP_PORT ?? 993);
    return {
      explicit,
      config: {
        host,
        port: Number.isInteger(port) && port > 0 ? port : 993,
        user,
        pass,
        accountId: "1",
        from: user,
      },
    };
  }

  if (!/^[2-5]$/.test(envId)) return undefined;
  let smtp: SmtpConfig;
  try {
    smtp = readEnvSmtpConfig(env, envId);
  } catch {
    return undefined;
  }
  const explicit = Boolean(
    env[`IMAP${envId}_HOST`]?.trim() ||
    env[`IMAP${envId}_USER`]?.trim() ||
    env[`IMAP${envId}_PASS`]?.trim(),
  );
  const user = env[`IMAP${envId}_USER`]?.trim() || smtp.user;
  const pass = env[`IMAP${envId}_PASS`]?.trim() || smtp.pass;
  const host = env[`IMAP${envId}_HOST`]?.trim() || guessImapHost(smtp.host, user);
  const port = Number(env[`IMAP${envId}_PORT`] ?? 993);
  if (!user || !pass || !host) return undefined;
  const from = env[`SMTP${envId}_FROM`]?.trim() || smtp.user;
  return {
    explicit,
    config: {
      host,
      port: Number.isInteger(port) && port > 0 ? port : 993,
      user,
      pass,
      accountId: envId,
      from,
    },
  };
}

/** Reads legacy `.env` IMAP credentials for account `"1"`–`"5"` (local mode only). */
export function envImapConfig(
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
): DecryptedImapMailbox | undefined {
  return readEnvImapInternal(accountId, env)?.config;
}

export function hasStandaloneImapEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const hasImap = Boolean(env.IMAP_HOST?.trim() || env.IMAP_USER?.trim() || env.IMAP_PASS?.trim());
  const hasSmtp = Boolean(env.SMTP_HOST?.trim() || env.SMTP_USER?.trim());
  return hasImap && !hasSmtp;
}

export interface MailboxSummary {
  id: string;
  /** Account identifier accepted by send/selection paths (`db:<id>`). */
  accountId: string;
  label: string;
  from: string;
  smtp: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
  };
  imap: {
    host: string;
    port: number;
    user: string;
  } | null;
  replyTo?: string | null;
  legacyIds?: string[];
  verifiedAt: string | null;
  createdAt: string;
}

export interface ResolvedMailbox {
  /** `"1"`–`"5"` for local `.env` accounts, `"db:<id>"` for database mailboxes. */
  id: string;
  source: "env" | "db";
  label?: string;
  from: string;
  host: string;
  replyTo?: string;
  legacyId?: string;
  legacyIds?: string[];
  problem?: string;
  verifiedAt?: string | null;
}

export interface CreateMailboxInput {
  label: unknown;
  from: unknown;
  smtp: unknown;
  imap?: unknown;
  replyTo?: unknown;
}

export interface DecryptedSmtpMailbox extends SmtpConfig {
  id: string;
  from: string;
  source: "env" | "db";
  replyTo?: string;
  legacyId?: string;
}

export interface DecryptedImapMailbox {
  host: string;
  port: number;
  user: string;
  pass: string;
  accountId: string;
  from: string;
}

export interface MailboxPreset {
  id: string;
  label: string;
  host: string;
  port: number;
  secure: boolean;
  imapHost: string;
  imapPort: number;
  note?: string;
}

const IMAP_DEFAULTS: Record<string, { host: string; port: number }> = {
  gmail: { host: "imap.gmail.com", port: 993 },
  outlook: { host: "outlook.office365.com", port: 993 },
  yahoo: { host: "imap.mail.yahoo.com", port: 993 },
  zoho: { host: "imap.zoho.com", port: 993 },
};

/** Provider presets derived from `usermail.ts` `PROVIDERS` for the Add Mailbox form. */
export function mailboxPresets(): MailboxPreset[] {
  const wanted = ["gmail", "outlook", "yahoo", "zoho"];
  const mapped: MailboxPreset[] = [];
  for (const id of wanted) {
    const p = PROVIDERS.find((entry) => entry.id === id);
    if (!p) continue;
    const imap = IMAP_DEFAULTS[id];
    mapped.push({
      id: p.id,
      label: p.id === "gmail" ? "Gmail" : p.id === "outlook" ? "Outlook" : p.id === "yahoo" ? "Yahoo" : "Zoho",
      host: p.host,
      port: p.port,
      secure: p.port === 465,
      imapHost: imap?.host ?? "",
      imapPort: imap?.port ?? 993,
      note: p.id === "gmail" ? "Gmail needs an app password (2-Step Verification → App passwords)." : p.note,
    });
  }
  mapped.push({
    id: "custom",
    label: "Custom",
    host: "",
    port: 465,
    secure: true,
    imapHost: "",
    imapPort: 993,
  });
  return mapped;
}

export type SmtpVerifier = (config: {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
}) => Promise<void>;

export type ImapVerifier = (config: {
  host: string;
  port: number;
  user: string;
  pass: string;
}) => Promise<void>;

let smtpVerifierOverride: SmtpVerifier | undefined;
let imapVerifierOverride: ImapVerifier | undefined;

/** Replaces SMTP verification in tests so no test can contact a real mail server. */
export function setSmtpVerifierForTesting(verifier: SmtpVerifier | undefined): void {
  smtpVerifierOverride = verifier;
}

/** Replaces IMAP verification in tests so no test can contact a real mail server. */
export function setImapVerifierForTesting(verifier: ImapVerifier | undefined): void {
  imapVerifierOverride = verifier;
}

/** Strips any secret values from an error string before returning it. */
export function redactSecrets(message: string, ...secrets: Array<string | undefined>): string {
  let out = message;
  for (const secret of secrets) {
    if (!secret) continue;
    const variants = new Set<string>([secret]);
    const compact = secret.replace(/\s+/g, "");
    if (compact.length >= 4) variants.add(compact);
    for (const v of variants) {
      if (!v) continue;
      out = out.split(v).join("[redacted]");
    }
  }
  return out;
}

function explainSmtpError(error: unknown, host: string, pass: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  const safe = redactSecrets(raw, pass);
  if (/invalid login|authentication failed|535|534|password not accepted|bad credentials/i.test(safe)) {
    const gmailHint = /gmail\.com|googlemail\.com/i.test(host)
      ? " Gmail needs an app password (not your normal account password)."
      : "";
    return `SMTP username and password were refused by ${host}.${gmailHint}`;
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(safe)) {
    return `No SMTP mail server found at "${host}". Check the host name.`;
  }
  if (/ECONNREFUSED|ETIMEDOUT|timeout/i.test(safe)) {
    return `Could not reach SMTP server ${host}. Check the host, port, and TLS setting.`;
  }
  if (/self.signed|certificate/i.test(safe)) {
    return `SMTP server ${host} presented a certificate that could not be verified.`;
  }
  return `SMTP verification failed: ${safe}`;
}

/**
 * Why a mailbox could not be opened, in plain words.
 *
 * ImapFlow's own message for any refusal is only "Command failed". What the server said is in
 * `response`/`responseText`, and that is the part that tells a wrong password from IMAP being off.
 */
export function explainImapError(error: unknown, host: string, pass: string): string {
  const details = (typeof error === "object" && error !== null ? error : {}) as {
    authenticationFailed?: boolean;
    serverResponseCode?: string;
    response?: unknown;
    responseText?: string;
  };
  const said = typeof details.response === "string" && details.response ? details.response : details.responseText;
  const answer = said ? redactSecrets(said, pass).replace(/\s+/g, " ").trim().slice(0, 200) : "";
  const quoted = answer ? ` ${host} said: "${answer}"` : "";
  const gmail = /gmail\.com|googlemail\.com/i.test(host);
  const safe = redactSecrets(error instanceof Error ? error.message : String(error), pass);

  if (/too many (?:simultaneous )?connections/i.test(answer)) {
    return (
      `Other programs are holding every connection ${host} allows for this mailbox, so the login is not the problem. ` +
      `Close Apple Notes, Mail or any other program that uses this mailbox, then scan again.${quoted}`
    );
  }
  if (/throttled|try again later|bandwidth|OVERQUOTA/i.test(`${answer} ${details.serverResponseCode ?? ""}`)) {
    return `${host} is refusing connections for now. Wait a while, then scan again.${quoted}`;
  }
  if (/not enabled for imap|imap (?:access )?is disabled/i.test(answer)) {
    return `IMAP is turned off for this mailbox. Turn it on in the mailbox's own settings.${quoted}`;
  }
  if (/web ?browser|web ?login/i.test(`${answer} ${details.serverResponseCode ?? ""}`)) {
    return `${host} wants you to sign in once in a browser and confirm it is you, then scan again.${quoted}`;
  }
  if (details.authenticationFailed || /auth|credential|login|invalid|535|534|password not accepted/i.test(safe)) {
    const gmailHint = gmail
      ? " Create a new Gmail app password and save it for this mailbox: the old one stops working when it is deleted or the Google password changes."
      : "";
    return `IMAP username and password were refused by ${host}.${gmailHint}${quoted}`;
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(safe)) {
    return `No IMAP mail server found at "${host}". Check the host name.`;
  }
  if (/ECONNREFUSED|ETIMEDOUT|timeout/i.test(safe)) {
    return `Could not reach IMAP server ${host}. Check the host and port.`;
  }
  if (/self.signed|certificate/i.test(safe)) {
    return `IMAP server ${host} presented a certificate that could not be verified.`;
  }
  return `${host} did not open the mailbox: ${safe}.${quoted}`;
}

async function defaultSmtpVerify(config: {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
}): Promise<void> {
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: { user: config.user, pass: config.pass },
    connectionTimeout: 15_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  try {
    await transport.verify();
  } finally {
    transport.close();
  }
}

async function defaultImapVerify(config: {
  host: string;
  port: number;
  user: string;
  pass: string;
}): Promise<void> {
  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: true,
    auth: { user: config.user, pass: config.pass },
    logger: false,
    emitLogs: false,
    connectionTimeout: 15_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  // Guard against unhandled 'error' events crashing the Node process.
  client.on("error", () => {});
  try {
    await client.connect();
  } finally {
    await client.logout().catch(() => {});
  }
}

function guessImapHost(smtpHost: string, user: string): string {
  if (/gmail/i.test(smtpHost) || /@gmail\.com$/i.test(user)) return "imap.gmail.com";
  if (/smtp-mail\.outlook\.com|smtp\.office365\.com/i.test(smtpHost)) return "outlook.office365.com";
  if (smtpHost.toLowerCase().startsWith("smtp.")) return `imap.${smtpHost.slice("smtp.".length)}`;
  return "";
}

function assertSafeHost(raw: unknown, label: string): string {
  if (typeof raw !== "string") throw new MailboxError(`${label} is required`, 400);
  const host = raw.trim();
  if (!host || /[\s\r\n\0]/.test(host) || !HOSTNAME_RE.test(host)) {
    throw new MailboxError(`${label} is not a valid hostname`, 400);
  }
  return host;
}

function assertSafePort(raw: unknown, label: string, fallback?: number): number {
  if ((raw === undefined || raw === null || raw === "") && fallback !== undefined) {
    return fallback;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new MailboxError(`${label} must be a port between 1 and 65535`, 400);
  }
  return port;
}

function assertSafeUser(raw: unknown, label: string): string {
  if (typeof raw !== "string") throw new MailboxError(`${label} is required`, 400);
  const user = raw.trim();
  if (!user || /[\r\n\0]/.test(user) || user.length > 254) {
    throw new MailboxError(`${label} is required and cannot contain line breaks`, 400);
  }
  return user;
}

function assertSafePassword(raw: unknown, label: string): string {
  if (typeof raw !== "string") throw new MailboxError(`${label} is required`, 400);
  const pass = raw.trim();
  if (!pass) throw new MailboxError(`${label} is required`, 400);
  if (pass.length > 512) throw new MailboxError(`${label} is too long`, 400);
  return pass;
}

function aliasesForProfile(profileId: string): {
  byMailbox: Map<string, string[]>;
  byLegacy: Map<string, string>;
} {
  const byMailbox = new Map<string, string[]>();
  const byLegacy = new Map<string, string>();
  const rows = database()
    .prepare(
      `SELECT a.legacy_id, a.mailbox_id
       FROM mailbox_aliases a
       JOIN mailboxes m ON m.id = a.mailbox_id AND m.profile_id = a.profile_id
       WHERE a.profile_id = ?
       ORDER BY a.legacy_id`,
    )
    .all(profileId);
  for (const row of rows) {
    const legacyId = row.legacy_id as string;
    const mailboxId = row.mailbox_id as string;
    byLegacy.set(legacyId, mailboxId);
    byMailbox.set(mailboxId, [...(byMailbox.get(mailboxId) ?? []), legacyId]);
  }
  return { byMailbox, byLegacy };
}

/**
 * Resolves a legacy env account id (`"1"`–`"5"`) to its imported DB account id
 * (`"db:<id>"`) for `profileId`, if an alias exists and its target mailbox still exists.
 */
export function resolveAlias(profileId: string, legacyId: string): string | undefined {
  const trimmed = legacyId.trim();
  if (!isLegacyMailboxId(trimmed)) return undefined;
  const row = database()
    .prepare(
      `SELECT a.mailbox_id
       FROM mailbox_aliases a
       JOIN mailboxes m ON m.id = a.mailbox_id AND m.profile_id = a.profile_id
       WHERE a.profile_id = ? AND a.legacy_id = ?`,
    )
    .get(profileId, trimmed);
  return row ? toAccountId(row.mailbox_id as string) : undefined;
}

function upsertAlias(profileId: string, legacyId: string, rawMailboxId: string): void {
  const now = new Date().toISOString();
  database()
    .prepare(
      `INSERT INTO mailbox_aliases (profile_id, legacy_id, mailbox_id, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(profile_id, legacy_id) DO UPDATE SET
         mailbox_id = excluded.mailbox_id,
         created_at = excluded.created_at`,
    )
    .run(profileId, legacyId, rawMailboxId, now);
}

function toSummary(row: Record<string, unknown>, legacyIds?: string[]): MailboxSummary {
  const id = row.id as string;
  const imapHost = row.imap_host as string | null;
  const imapPort = row.imap_port as number | null;
  const imapUser = row.imap_user as string | null;
  const replyTo = (row.reply_to as string | null) ?? null;
  return {
    id,
    accountId: toAccountId(id),
    label: row.label as string,
    from: row.from_address as string,
    smtp: {
      host: row.smtp_host as string,
      port: Number(row.smtp_port),
      secure: Number(row.smtp_secure) !== 0,
      user: row.smtp_user as string,
    },
    imap:
      imapHost && imapPort !== null && imapUser
        ? {
            host: imapHost,
            port: Number(imapPort),
            user: imapUser,
          }
        : null,
    ...(replyTo ? { replyTo } : {}),
    ...(legacyIds && legacyIds.length > 0 ? { legacyIds } : {}),
    verifiedAt: (row.verified_at as string | null) ?? null,
    createdAt: row.created_at as string,
  };
}

export function mailboxEncryptionStatus(): { available: boolean; problem: string | null } {
  return {
    available: encryptionAvailable(),
    problem: encryptionProblem() ?? null,
  };
}

function requireEncryptionKey(env: NodeJS.ProcessEnv = process.env): void {
  const problem = encryptionProblem();
  if (!problem) return;
  if (isHosted(env)) {
    throw new MailboxError(
      "Mailbox storage is disabled on this server because PORTAL_SECRET_KEY is not configured.",
      503,
    );
  }
  throw new MailboxError(problem, 400);
}

/** Lists a profile's saved DB mailboxes with all passwords omitted. */
export function list(profileId: string): MailboxSummary[] {
  const { byMailbox } = aliasesForProfile(profileId);
  return database()
    .prepare(
      `SELECT id, label, from_address, smtp_host, smtp_port, smtp_secure, smtp_user,
              imap_host, imap_port, imap_user, reply_to, verified_at, created_at
       FROM mailboxes
       WHERE profile_id = ?
       ORDER BY created_at, id`,
    )
    .all(profileId)
    .map((row) => toSummary(row, byMailbox.get(row.id as string)));
}

/** Verifies SMTP (and optional IMAP) login, encrypts passwords with AES-GCM, and saves the row. */
export async function create(
  profileId: string,
  input: CreateMailboxInput,
  opts: {
    env?: NodeJS.ProcessEnv;
    smtpVerify?: SmtpVerifier;
    imapVerify?: ImapVerifier;
  } = {},
): Promise<MailboxSummary> {
  const env = opts.env ?? process.env;
  requireEncryptionKey(env);
  assertProfileExists(profileId);

  const label = typeof input.label === "string" ? input.label.trim().slice(0, 120) : "";
  if (!label) throw new MailboxError("A mailbox label is required", 400);
  if (/[\r\n\0]/.test(label)) throw new MailboxError("Mailbox label cannot contain line breaks", 400);

  if (typeof input.from !== "string" || !input.from.trim()) {
    throw new MailboxError("A valid sender (From) email address is required", 400);
  }
  let from: string;
  try {
    from = assertSafeAddress(input.from, "From address").toLowerCase();
  } catch (error) {
    throw new MailboxError((error as Error).message, 400);
  }

  if (typeof input.smtp !== "object" || input.smtp === null || Array.isArray(input.smtp)) {
    throw new MailboxError("SMTP settings are required", 400);
  }
  const smtpRaw = input.smtp as Record<string, unknown>;
  const smtpHost = assertSafeHost(smtpRaw.host, "SMTP host");
  const smtpPort = assertSafePort(smtpRaw.port, "SMTP port", 465);
  const smtpSecure =
    typeof smtpRaw.secure === "boolean" ? smtpRaw.secure : smtpPort === 465;
  const smtpUser = assertSafeUser(smtpRaw.user, "SMTP username");
  const smtpPass = assertSafePassword(smtpRaw.pass, "SMTP password");

  const gmailCheck = appPasswordProblem(smtpHost, smtpPass);
  if (gmailCheck) {
    throw new MailboxError(
      redactSecrets(
        "That does not look like a Gmail app password (expected 16 letters). Turn on 2-Step Verification and create an app password at https://myaccount.google.com/apppasswords.",
        smtpPass,
      ),
      400,
    );
  }

  let imapConfig: { host: string; port: number; user: string; pass: string } | undefined;
  if (input.imap !== undefined && input.imap !== null) {
    if (typeof input.imap !== "object" || Array.isArray(input.imap)) {
      throw new MailboxError("IMAP settings must be an object", 400);
    }
    const imapRaw = input.imap as Record<string, unknown>;
    const hasAnyImap = ["host", "user", "pass"].some(
      (k) => typeof imapRaw[k] === "string" && (imapRaw[k] as string).trim() !== "",
    );
    if (hasAnyImap) {
      const imapHost = assertSafeHost(imapRaw.host, "IMAP host");
      const imapPort = assertSafePort(imapRaw.port, "IMAP port", 993);
      const imapUser =
        typeof imapRaw.user === "string" && imapRaw.user.trim()
          ? assertSafeUser(imapRaw.user, "IMAP username")
          : smtpUser;
      const imapPass =
        typeof imapRaw.pass === "string" && imapRaw.pass.trim()
          ? assertSafePassword(imapRaw.pass, "IMAP password")
          : smtpPass;
      imapConfig = { host: imapHost, port: imapPort, user: imapUser, pass: imapPass };
    }
  }

  // Verify BEFORE saving so unverified credentials are never persisted.
  const verifySmtp = opts.smtpVerify ?? smtpVerifierOverride ?? defaultSmtpVerify;
  try {
    await verifySmtp({
      host: smtpHost,
      port: smtpPort,
      secure: smtpSecure,
      user: smtpUser,
      pass: smtpPass,
    });
  } catch (error) {
    throw new MailboxError(explainSmtpError(error, smtpHost, smtpPass), 400);
  }

  if (imapConfig) {
    const verifyImap = opts.imapVerify ?? imapVerifierOverride ?? defaultImapVerify;
    try {
      await verifyImap(imapConfig);
    } catch (error) {
      throw new MailboxError(explainImapError(error, imapConfig.host, imapConfig.pass), 400);
    }
  }

  let replyTo: string | null = null;
  if (typeof input.replyTo === "string" && input.replyTo.trim()) {
    try {
      replyTo = assertSafeAddress(input.replyTo, "Reply-To address").toLowerCase();
    } catch (error) {
      throw new MailboxError((error as Error).message, 400);
    }
  }

  const smtpPassEnc = seal(smtpPass);
  const imapPassEnc = imapConfig ? seal(imapConfig.pass) : null;
  const id = randomUUID();
  const now = new Date().toISOString();

  database()
    .prepare(
      `INSERT INTO mailboxes (
         id, profile_id, label, from_address,
         smtp_host, smtp_port, smtp_secure, smtp_user, smtp_pass_enc,
         imap_host, imap_port, imap_user, imap_pass_enc,
         reply_to, verified_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      profileId,
      label,
      from,
      smtpHost,
      smtpPort,
      smtpSecure ? 1 : 0,
      smtpUser,
      smtpPassEnc,
      imapConfig?.host ?? null,
      imapConfig?.port ?? null,
      imapConfig?.user ?? null,
      imapPassEnc,
      replyTo,
      now,
      now,
    );

  return {
    id,
    accountId: toAccountId(id),
    label,
    from,
    smtp: {
      host: smtpHost,
      port: smtpPort,
      secure: smtpSecure,
      user: smtpUser,
    },
    imap: imapConfig
      ? {
          host: imapConfig.host,
          port: imapConfig.port,
          user: imapConfig.user,
        }
      : null,
    ...(replyTo ? { replyTo } : {}),
    verifiedAt: now,
    createdAt: now,
  };
}

/** Deletes a mailbox owned by `profileId`. Returns `true` if a row was removed. */
export function remove(profileId: string, id: string): boolean {
  const rawId = rawDbMailboxId(id);
  if (!RAW_MAILBOX_ID_RE.test(rawId)) return false;
  const result = database()
    .prepare("DELETE FROM mailboxes WHERE id = ? AND profile_id = ?")
    .run(rawId, profileId);
  return Number(result.changes) > 0;
}

/** Re-verifies a saved mailbox's SMTP (and optional IMAP) login and updates `verified_at`. */
export async function test(
  profileId: string,
  id: string,
  opts: {
    smtpVerify?: SmtpVerifier;
    imapVerify?: ImapVerifier;
  } = {},
): Promise<{ ok: true; mailbox: MailboxSummary }> {
  const rawId = rawDbMailboxId(id);
  if (!RAW_MAILBOX_ID_RE.test(rawId)) {
    throw new MailboxError("Mailbox not found", 404);
  }
  const row = database()
    .prepare(
      `SELECT id, label, from_address,
              smtp_host, smtp_port, smtp_secure, smtp_user, smtp_pass_enc,
              imap_host, imap_port, imap_user, imap_pass_enc,
              reply_to, verified_at, created_at
       FROM mailboxes
       WHERE id = ? AND profile_id = ?`,
    )
    .get(rawId, profileId);
  if (!row) {
    throw new MailboxError("Mailbox not found", 404);
  }

  let smtpPass: string;
  try {
    smtpPass = open(row.smtp_pass_enc as string);
  } catch (error) {
    throw new MailboxError((error as Error).message, 500);
  }

  const verifySmtp = opts.smtpVerify ?? smtpVerifierOverride ?? defaultSmtpVerify;
  try {
    await verifySmtp({
      host: row.smtp_host as string,
      port: Number(row.smtp_port),
      secure: Number(row.smtp_secure) !== 0,
      user: row.smtp_user as string,
      pass: smtpPass,
    });
  } catch (error) {
    throw new MailboxError(explainSmtpError(error, row.smtp_host as string, smtpPass), 400);
  }

  const imapHost = row.imap_host as string | null;
  const imapPort = row.imap_port as number | null;
  const imapUser = row.imap_user as string | null;
  const imapPassEnc = row.imap_pass_enc as string | null;
  if (imapHost && imapPort !== null && imapUser && imapPassEnc) {
    let imapPass: string;
    try {
      imapPass = open(imapPassEnc);
    } catch (error) {
      throw new MailboxError((error as Error).message, 500);
    }
    const verifyImap = opts.imapVerify ?? imapVerifierOverride ?? defaultImapVerify;
    try {
      await verifyImap({
        host: imapHost,
        port: Number(imapPort),
        user: imapUser,
        pass: imapPass,
      });
    } catch (error) {
      throw new MailboxError(explainImapError(error, imapHost, imapPass), 400);
    }
  }

  const now = new Date().toISOString();
  database()
    .prepare("UPDATE mailboxes SET verified_at = ? WHERE id = ? AND profile_id = ?")
    .run(now, rawId, profileId);

  const { byMailbox } = aliasesForProfile(profileId);
  return {
    ok: true,
    mailbox: toSummary({ ...row, verified_at: now }, byMailbox.get(rawId)),
  };
}

/**
 * Resolves all mailboxes visible to `profileId` (without passwords).
 *
 * - LOCAL mode (`HOSTED` unset): returns unaliased `.env` accounts (`"1"`–`"5"`)
 *   followed by the profile's DB mailboxes (`db:<id>`). Any `.env` account already
 *   imported with an alias to a DB mailbox is replaced by its DB mailbox so it
 *   is never duplicated.
 * - HOSTED mode (`HOSTED=1`): returns ONLY the profile's DB mailboxes (`db:<id>`).
 */
export function resolveMailboxes(
  profileId: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedMailbox[] {
  const { byLegacy } = aliasesForProfile(profileId);
  const dbRows: ResolvedMailbox[] = list(profileId).map((m) => ({
    id: m.accountId,
    source: "db",
    label: m.label,
    from: m.from,
    host: m.smtp.host,
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    ...(m.legacyIds && m.legacyIds.length > 0 ? { legacyIds: m.legacyIds } : {}),
    verifiedAt: m.verifiedAt,
  }));

  if (isHosted(env)) {
    return dbRows;
  }

  const envRows: ResolvedMailbox[] = envSmtpAccounts(env)
    .filter((a) => !byLegacy.has(a.id))
    .map((a) => ({
      id: a.id,
      source: "env",
      from: a.from,
      host: a.host,
      ...(a.replyTo ? { replyTo: a.replyTo } : {}),
      ...(a.problem ? { problem: a.problem } : {}),
    }));

  return [...envRows, ...dbRows];
}

/**
 * Resolves a single mailbox by `"db:<id>"` or legacy id (`"1"`–`"5"`).
 * Aliases take precedence over `.env` so imported mailboxes stay active even
 * after `.env` entries are removed. Never falls back to a different mailbox.
 */
export function findMailbox(
  profileId: string,
  accountId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedMailbox | undefined {
  const trimmed = (accountId ?? "").trim();
  if (!trimmed) return undefined;

  if (isDbMailboxId(trimmed)) {
    const found = list(profileId).find((m) => m.accountId === trimmed);
    if (!found) return undefined;
    return {
      id: found.accountId,
      source: "db",
      label: found.label,
      from: found.from,
      host: found.smtp.host,
      ...(found.replyTo ? { replyTo: found.replyTo } : {}),
      ...(found.legacyIds && found.legacyIds.length > 0 ? { legacyIds: found.legacyIds } : {}),
      verifiedAt: found.verifiedAt,
    };
  }

  if (isLegacyMailboxId(trimmed)) {
    const aliased = resolveAlias(profileId, trimmed);
    if (aliased) {
      const found = list(profileId).find((m) => m.accountId === aliased);
      if (found) {
        return {
          id: found.accountId,
          source: "db",
          label: found.label,
          from: found.from,
          host: found.smtp.host,
          legacyId: trimmed,
          ...(found.replyTo ? { replyTo: found.replyTo } : {}),
          ...(found.legacyIds && found.legacyIds.length > 0 ? { legacyIds: found.legacyIds } : {}),
          verifiedAt: found.verifiedAt,
        };
      }
    }
    if (isHosted(env)) return undefined;
    const envMatch = envSmtpAccounts(env).find((a) => a.id === trimmed);
    if (!envMatch) return undefined;
    return {
      id: envMatch.id,
      source: "env",
      from: envMatch.from,
      host: envMatch.host,
      ...(envMatch.replyTo ? { replyTo: envMatch.replyTo } : {}),
      ...(envMatch.problem ? { problem: envMatch.problem } : {}),
    };
  }

  return undefined;
}

/** Returns the first usable mailbox id for a profile, or undefined when none exist. */
export function defaultMailboxFor(
  profileId: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedMailbox | undefined {
  const all = resolveMailboxes(profileId, env);
  return all.find((m) => !m.problem) ?? all[0];
}

function loadDecryptedDbSmtp(
  profileId: string,
  rawId: string,
  legacyId?: string,
): DecryptedSmtpMailbox | undefined {
  const row = database()
    .prepare(
      `SELECT id, from_address, smtp_host, smtp_port, smtp_secure, smtp_user, smtp_pass_enc, reply_to
       FROM mailboxes
       WHERE id = ? AND profile_id = ?`,
    )
    .get(rawId, profileId);
  if (!row) return undefined;
  const pass = open(row.smtp_pass_enc as string);
  const replyTo = (row.reply_to as string | null) ?? undefined;
  return {
    id: toAccountId(row.id as string),
    from: row.from_address as string,
    source: "db",
    host: row.smtp_host as string,
    port: Number(row.smtp_port),
    secure: Number(row.smtp_secure) !== 0,
    user: row.smtp_user as string,
    pass,
    ...(replyTo ? { replyTo } : {}),
    ...(legacyId ? { legacyId } : {}),
  };
}

/**
 * Returns decrypted SMTP credentials for server-side sending only.
 * Resolves legacy ids (`"1"`–`"5"`) through `mailbox_aliases` first and never
 * silently falls back to a different mailbox if the requested id cannot be resolved.
 * Never logs or returns this across any HTTP response.
 */
export function smtpConfigFor(
  profileId: string,
  accountId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): DecryptedSmtpMailbox {
  const trimmed = (accountId ?? "").trim();

  if (!trimmed) {
    const def = defaultMailboxFor(profileId, env);
    if (!def) {
      throw new MailboxError(
        "No mailbox configured for this account. Add a mailbox in Profile → Mailboxes.",
        400,
      );
    }
    return smtpConfigFor(profileId, def.id, env);
  }

  if (isDbMailboxId(trimmed)) {
    const found = loadDecryptedDbSmtp(profileId, rawDbMailboxId(trimmed));
    if (!found) {
      throw new MailboxError(`there is no mailbox "${trimmed}"`, 404);
    }
    return found;
  }

  if (isLegacyMailboxId(trimmed)) {
    const aliased = resolveAlias(profileId, trimmed);
    if (aliased) {
      const found = loadDecryptedDbSmtp(profileId, rawDbMailboxId(aliased), trimmed);
      if (found) return found;
    }

    if (isHosted(env)) {
      throw new MailboxError(
        "No mailbox configured for this account. Add a mailbox in Profile → Mailboxes.",
        400,
      );
    }

    const cfg = readEnvSmtpConfig(env, trimmed);
    const from = (trimmed === "1" ? undefined : env[`SMTP${trimmed}_FROM`]?.trim()) || cfg.user;
    const replyTo = envReplyTo(trimmed, env);
    return {
      id: trimmed,
      from,
      source: "env",
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      user: cfg.user,
      pass: cfg.pass,
      ...(replyTo ? { replyTo } : {}),
    };
  }

  throw new MailboxError(`Invalid mailbox id "${trimmed}"`, 400);
}

function loadDecryptedDbImap(
  profileId: string,
  rawId: string,
): DecryptedImapMailbox | undefined {
  const row = database()
    .prepare(
      `SELECT id, from_address, smtp_user, imap_host, imap_port, imap_user, imap_pass_enc
       FROM mailboxes
       WHERE id = ? AND profile_id = ?`,
    )
    .get(rawId, profileId);
  if (!row) return undefined;
  const imapHost = row.imap_host as string | null;
  const imapPassEnc = row.imap_pass_enc as string | null;
  if (!imapHost || !imapPassEnc) return undefined;
  const pass = open(imapPassEnc);
  const port = Number(row.imap_port ?? 993);
  return {
    host: imapHost,
    port: Number.isInteger(port) && port > 0 ? port : 993,
    user: (row.imap_user as string | null) || (row.smtp_user as string),
    pass,
    accountId: toAccountId(row.id as string),
    from: row.from_address as string,
  };
}

/**
 * Returns decrypted IMAP credentials for server-side scanning only, or `undefined`
 * if IMAP is not configured for that mailbox. Resolves legacy ids via `mailbox_aliases`.
 * Never logs or returns this to clients.
 */
export function imapConfigFor(
  profileId: string,
  accountId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): DecryptedImapMailbox | undefined {
  const trimmed = (accountId ?? "").trim();

  if (!trimmed) {
    const def = defaultMailboxFor(profileId, env);
    if (def) return imapConfigFor(profileId, def.id, env);
    if (!isHosted(env)) return envImapConfig("1", env);
    return undefined;
  }

  if (isDbMailboxId(trimmed)) {
    return loadDecryptedDbImap(profileId, rawDbMailboxId(trimmed));
  }

  if (isLegacyMailboxId(trimmed)) {
    const aliased = resolveAlias(profileId, trimmed);
    if (aliased) {
      return loadDecryptedDbImap(profileId, rawDbMailboxId(aliased));
    }
    if (isHosted(env)) {
      return undefined;
    }
    return envImapConfig(trimmed, env);
  }

  return undefined;
}

export interface LegacyReference {
  source: "applications" | "send_events" | "company" | "batches";
  profileId: string;
  count: number;
}

export interface EnvMailboxStatusItem {
  id: string;
  from: string;
  host: string;
  user: string;
  hasImap: boolean;
  hasReplyTo: boolean;
  targetProfileId: string;
  problem?: string;
  existsInDb: boolean;
  verified: boolean;
  dbMailboxId: string | null;
  aliasExists: boolean;
  unaliasedReferences: LegacyReference[];
  safeToRemove: boolean;
}

export interface EnvMailboxStatusResponse {
  envAccounts: EnvMailboxStatusItem[];
  encryption: { available: boolean; problem: string | null };
  safeToRemove: boolean;
  imapOnlyEnv: boolean;
}

export interface ImportEnvResultItem {
  envId: string;
  legacyId: string;
  profileId: string;
  from: string;
  host: string;
  status: "imported" | "already_exists" | "failed";
  mailbox?: MailboxSummary;
  reason?: string;
  warning?: string;
}

export interface ImportEnvResponse {
  results: ImportEnvResultItem[];
  imported: number;
  alreadyExists: number;
  failed: number;
}

async function claimedCompanyProfilesByEnvId(): Promise<Map<string, string>> {
  const claimed = new Map<string, string>();
  for (const profile of listProfiles()) {
    if (profile.type !== "company") continue;
    try {
      const { company } = await readCompanyData(profile.id);
      const id = company.mailboxId?.trim();
      if (id && /^[2-5]$/.test(id) && !claimed.has(id)) {
        claimed.set(id, profile.id);
      }
    } catch {
      // Skip unreadable company configs.
    }
  }
  return claimed;
}

async function collectLegacyReferences(): Promise<Map<string, LegacyReference[]>> {
  const byLegacy = new Map<string, Map<string, LegacyReference>>();
  const addRef = (
    legacyId: string,
    source: LegacyReference["source"],
    profileId: string,
    delta = 1,
  ) => {
    if (!isLegacyMailboxId(legacyId)) return;
    let bucket = byLegacy.get(legacyId);
    if (!bucket) {
      bucket = new Map();
      byLegacy.set(legacyId, bucket);
    }
    const key = `${source}:${profileId}`;
    const existing = bucket.get(key);
    if (existing) existing.count += delta;
    else bucket.set(key, { source, profileId, count: delta });
  };

  const db = database();

  // 1. applications.data.sentFrom
  for (const row of db.prepare("SELECT profile_id, data FROM applications").all()) {
    try {
      const parsed = JSON.parse(row.data as string) as { sentFrom?: unknown };
      if (typeof parsed.sentFrom === "string" && isLegacyMailboxId(parsed.sentFrom)) {
        addRef(parsed.sentFrom.trim(), "applications", row.profile_id as string);
      }
    } catch {
      // Ignore malformed JSON row.
    }
  }

  // 2. send_events.mailbox_id
  for (const row of db
    .prepare(
      `SELECT profile_id, mailbox_id, COUNT(*) AS n
       FROM send_events
       WHERE mailbox_id IN ('1', '2', '3', '4', '5')
       GROUP BY profile_id, mailbox_id`,
    )
    .all()) {
    addRef(
      row.mailbox_id as string,
      "send_events",
      row.profile_id as string,
      Number(row.n ?? 1),
    );
  }

  // 3. company.json mailboxId
  for (const profile of listProfiles()) {
    if (profile.type !== "company") continue;
    try {
      const { company } = await readCompanyData(profile.id);
      const id = company.mailboxId?.trim();
      if (id && isLegacyMailboxId(id)) {
        addRef(id, "company", profile.id);
      }
    } catch {
      // Skip unreadable company configs.
    }
  }

  // 4. batches.json items[].account
  const seenBatchFiles = new Set<string>();
  for (const profile of listProfiles()) {
    let file: string;
    try {
      file = join(dataDirFor(profile.id), "batches.json");
    } catch {
      continue;
    }
    if (seenBatchFiles.has(file)) continue;
    seenBatchFiles.add(file);
    try {
      const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
      if (!Array.isArray(parsed)) continue;
      for (const batch of parsed as Array<{ profileId?: unknown; items?: Array<{ account?: unknown }> }>) {
        const owner =
          typeof batch?.profileId === "string" && batch.profileId.trim()
            ? batch.profileId.trim()
            : DEFAULT_PROFILE_ID;
        for (const item of batch?.items ?? []) {
          if (typeof item?.account === "string" && isLegacyMailboxId(item.account)) {
            addRef(item.account.trim(), "batches", owner);
          }
        }
      }
    } catch {
      // Missing or unreadable batches.json is not an error.
    }
  }

  const out = new Map<string, LegacyReference[]>();
  for (const [legacyId, bucket] of byLegacy) {
    out.set(legacyId, [...bucket.values()]);
  }
  return out;
}

function findMatchingDbMailbox(
  profileId: string,
  smtpUser: string,
  smtpHost: string,
): Record<string, unknown> | undefined {
  return database()
    .prepare(
      `SELECT id, label, from_address, smtp_host, smtp_port, smtp_secure, smtp_user,
              imap_host, imap_port, imap_user, reply_to, verified_at, created_at
       FROM mailboxes
       WHERE profile_id = ? AND LOWER(smtp_user) = LOWER(?) AND LOWER(smtp_host) = LOWER(?)
       ORDER BY created_at, id
       LIMIT 1`,
    )
    .get(profileId, smtpUser, smtpHost);
}

/**
 * Reports, per `.env` account, whether an equivalent verified DB mailbox and
 * legacy-id alias exist, and whether any stored record still references that
 * legacy id without an alias. Local mode only; refused in hosted mode.
 */
export async function envStatus(
  profileId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EnvMailboxStatusResponse> {
  if (isHosted(env)) {
    throw new MailboxError("Server .env mailbox status is disabled in hosted mode.", 403);
  }

  const rawAccounts = envSmtpAccounts(env);
  const claimed = await claimedCompanyProfilesByEnvId();
  const refsByLegacy = await collectLegacyReferences();

  const items: EnvMailboxStatusItem[] = rawAccounts.map((acc) => {
    const targetProfileId = claimed.get(acc.id) ?? profileId;
    const aliased = resolveAlias(targetProfileId, acc.id);
    const aliasedRow = aliased
      ? database()
          .prepare(
            `SELECT id, verified_at FROM mailboxes WHERE id = ? AND profile_id = ?`,
          )
          .get(rawDbMailboxId(aliased), targetProfileId)
      : undefined;
    const matchedRow =
      aliasedRow ??
      (acc.user && acc.host ? findMatchingDbMailbox(targetProfileId, acc.user, acc.host) : undefined);

    const refs = refsByLegacy.get(acc.id) ?? [];
    const unaliasedReferences = refs.filter((ref) => !resolveAlias(ref.profileId, acc.id));
    const existsInDb = Boolean(matchedRow);
    const verified = Boolean(matchedRow?.verified_at);
    const aliasExists = Boolean(aliasedRow);
    const imap = readEnvImapInternal(acc.id, env);

    return {
      id: acc.id,
      from: acc.from,
      host: acc.host,
      user: acc.user,
      hasImap: Boolean(imap),
      hasReplyTo: Boolean(acc.replyTo),
      targetProfileId,
      ...(acc.problem ? { problem: acc.problem } : {}),
      existsInDb,
      verified,
      dbMailboxId: matchedRow ? toAccountId(matchedRow.id as string) : null,
      aliasExists,
      unaliasedReferences,
      safeToRemove: existsInDb && verified && unaliasedReferences.length === 0,
    };
  });

  const imapOnlyEnv = hasStandaloneImapEnv(env);
  return {
    envAccounts: items,
    encryption: mailboxEncryptionStatus(),
    safeToRemove: items.every((item) => item.safeToRemove) && !imapOnlyEnv,
    imapOnlyEnv,
  };
}

/**
 * Imports local `.env` SMTP/IMAP accounts into encrypted DB mailboxes and records
 * `mailbox_aliases` mapping each legacy id (`"1"`–`"5"`) to its new `"db:<id>"`.
 *
 * - Refused in hosted mode (403).
 * - Refused without `PORTAL_SECRET_KEY`.
 * - Verifies login before saving, just like `create()`.
 * - Idempotent on `(profile_id, LOWER(smtp_user), LOWER(smtp_host))`.
 * - Never returns or leaks any password.
 */
export async function importFromEnv(
  profileId: string,
  opts: {
    env?: NodeJS.ProcessEnv;
    envIds?: string[];
    assignments?: Record<string, string>;
    smtpVerify?: SmtpVerifier;
    imapVerify?: ImapVerifier;
  } = {},
): Promise<ImportEnvResponse> {
  const env = opts.env ?? process.env;
  if (isHosted(env)) {
    throw new MailboxError("Importing server .env mailboxes is disabled in hosted mode.", 403);
  }
  requireEncryptionKey(env);
  assertProfileExists(profileId);

  const rawAccounts = envSmtpAccounts(env);
  const selected =
    opts.envIds && opts.envIds.length > 0
      ? rawAccounts.filter((a) => opts.envIds!.includes(a.id))
      : rawAccounts;

  const claimed = await claimedCompanyProfilesByEnvId();
  const verifySmtp = opts.smtpVerify ?? smtpVerifierOverride ?? defaultSmtpVerify;
  const verifyImap = opts.imapVerify ?? imapVerifierOverride ?? defaultImapVerify;

  const results: ImportEnvResultItem[] = [];
  let imported = 0;
  let alreadyExists = 0;
  let failed = 0;

  for (const acc of selected) {
    const requestedTarget = opts.assignments?.[acc.id]?.trim();
    const targetProfileId = requestedTarget || claimed.get(acc.id) || profileId;

    try {
      assertProfileExists(targetProfileId);
    } catch (error) {
      failed++;
      results.push({
        envId: acc.id,
        legacyId: acc.id,
        profileId: targetProfileId,
        from: acc.from,
        host: acc.host,
        status: "failed",
        reason: (error as Error).message,
      });
      continue;
    }

    let smtpCfg: SmtpConfig;
    try {
      smtpCfg = readEnvSmtpConfig(env, acc.id);
    } catch (error) {
      failed++;
      results.push({
        envId: acc.id,
        legacyId: acc.id,
        profileId: targetProfileId,
        from: acc.from,
        host: acc.host,
        status: "failed",
        reason: (error as Error).message,
      });
      continue;
    }

    let from: string;
    try {
      from = assertSafeAddress(acc.from || smtpCfg.user, "From address").toLowerCase();
    } catch (error) {
      failed++;
      results.push({
        envId: acc.id,
        legacyId: acc.id,
        profileId: targetProfileId,
        from: acc.from,
        host: smtpCfg.host,
        status: "failed",
        reason: redactSecrets((error as Error).message, smtpCfg.pass),
      });
      continue;
    }

    let smtpHost: string;
    let smtpUser: string;
    try {
      smtpHost = assertSafeHost(smtpCfg.host, "SMTP host");
      smtpUser = assertSafeUser(smtpCfg.user, "SMTP username");
    } catch (error) {
      failed++;
      results.push({
        envId: acc.id,
        legacyId: acc.id,
        profileId: targetProfileId,
        from,
        host: smtpCfg.host,
        status: "failed",
        reason: redactSecrets((error as Error).message, smtpCfg.pass),
      });
      continue;
    }

    // Idempotency: reuse an existing matching DB mailbox and ensure the legacy alias exists.
    const existing = findMatchingDbMailbox(targetProfileId, smtpUser, smtpHost);
    if (existing) {
      const rawExistingId = existing.id as string;
      upsertAlias(targetProfileId, acc.id, rawExistingId);
      const { byMailbox } = aliasesForProfile(targetProfileId);
      alreadyExists++;
      results.push({
        envId: acc.id,
        legacyId: acc.id,
        profileId: targetProfileId,
        from: existing.from_address as string,
        host: existing.smtp_host as string,
        status: "already_exists",
        mailbox: toSummary(existing, byMailbox.get(rawExistingId)),
      });
      continue;
    }

    const gmailCheck = appPasswordProblem(smtpHost, smtpCfg.pass);
    if (gmailCheck) {
      failed++;
      results.push({
        envId: acc.id,
        legacyId: acc.id,
        profileId: targetProfileId,
        from,
        host: smtpHost,
        status: "failed",
        reason: redactSecrets(
          "That does not look like a Gmail app password (expected 16 letters).",
          smtpCfg.pass,
        ),
      });
      continue;
    }

    try {
      await verifySmtp({
        host: smtpHost,
        port: smtpCfg.port,
        secure: smtpCfg.secure,
        user: smtpUser,
        pass: smtpCfg.pass,
      });
    } catch (error) {
      failed++;
      results.push({
        envId: acc.id,
        legacyId: acc.id,
        profileId: targetProfileId,
        from,
        host: smtpHost,
        status: "failed",
        reason: explainSmtpError(error, smtpHost, smtpCfg.pass),
      });
      continue;
    }

    let imapToSave: { host: string; port: number; user: string; pass: string } | undefined;
    let warning: string | undefined;
    const imapEntry = readEnvImapInternal(acc.id, env);
    if (imapEntry) {
      try {
        await verifyImap({
          host: imapEntry.config.host,
          port: imapEntry.config.port,
          user: imapEntry.config.user,
          pass: imapEntry.config.pass,
        });
        imapToSave = {
          host: imapEntry.config.host,
          port: imapEntry.config.port,
          user: imapEntry.config.user,
          pass: imapEntry.config.pass,
        };
      } catch (error) {
        const safeErr = explainImapError(error, imapEntry.config.host, imapEntry.config.pass);
        if (imapEntry.explicit) {
          failed++;
          results.push({
            envId: acc.id,
            legacyId: acc.id,
            profileId: targetProfileId,
            from,
            host: smtpHost,
            status: "failed",
            reason: safeErr,
          });
          continue;
        }
        warning = `Imported SMTP only — guessed IMAP check failed: ${safeErr}`;
      }
    }

    let replyTo: string | null = null;
    if (acc.replyTo) {
      try {
        replyTo = assertSafeAddress(acc.replyTo, "Reply-To address").toLowerCase();
      } catch {
        replyTo = null;
      }
    }

    const smtpPassEnc = seal(smtpCfg.pass);
    const imapPassEnc = imapToSave ? seal(imapToSave.pass) : null;
    const newId = randomUUID();
    const now = new Date().toISOString();
    const label = acc.id === "1" ? `Imported ${from}` : `Imported mailbox ${acc.id} (${from})`;
    const db = database();

    transaction(db, () => {
      db.prepare(
        `INSERT INTO mailboxes (
           id, profile_id, label, from_address,
           smtp_host, smtp_port, smtp_secure, smtp_user, smtp_pass_enc,
           imap_host, imap_port, imap_user, imap_pass_enc,
           reply_to, verified_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId,
        targetProfileId,
        label.slice(0, 120),
        from,
        smtpHost,
        smtpCfg.port,
        smtpCfg.secure ? 1 : 0,
        smtpUser,
        smtpPassEnc,
        imapToSave?.host ?? null,
        imapToSave?.port ?? null,
        imapToSave?.user ?? null,
        imapPassEnc,
        replyTo,
        now,
        now,
      );
      upsertAlias(targetProfileId, acc.id, newId);
    });

    const summary: MailboxSummary = {
      id: newId,
      accountId: toAccountId(newId),
      label: label.slice(0, 120),
      from,
      smtp: {
        host: smtpHost,
        port: smtpCfg.port,
        secure: smtpCfg.secure,
        user: smtpUser,
      },
      imap: imapToSave
        ? {
            host: imapToSave.host,
            port: imapToSave.port,
            user: imapToSave.user,
          }
        : null,
      ...(replyTo ? { replyTo } : {}),
      legacyIds: [acc.id],
      verifiedAt: now,
      createdAt: now,
    };

    imported++;
    results.push({
      envId: acc.id,
      legacyId: acc.id,
      profileId: targetProfileId,
      from,
      host: smtpHost,
      status: "imported",
      mailbox: summary,
      ...(warning ? { warning } : {}),
    });
  }

  return { results, imported, alreadyExists, failed };
}
