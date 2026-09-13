import nodemailer from "nodemailer";
import { open, seal } from "./secrets.js";
import * as users from "./users.js";

/**
 * Sending an application from the user's own mailbox.
 *
 * The portal's default is still that it writes the letter and the user sends it — no
 * credential, nothing to leak, and one person's behaviour cannot touch anyone else's
 * deliverability. This is the opt-in alternative for people who would rather the app do it.
 *
 * Two properties make it defensible rather than reckless:
 *
 *  - **Each user sends through their own account.** There is no shared sending identity, so
 *    the consequence of anyone's mistake — a spam complaint, a blocked address — lands on
 *    them and reaches nobody else. A shared mailer would put every user's deliverability in
 *    one basket.
 *  - **The password is verified before it is stored and encrypted once it is.** Saving
 *    unverified details means the user finds out it was wrong when an application quietly
 *    fails, which is the worst possible moment.
 *
 * What this cannot fix: a compromised host can decrypt these. See secrets.ts. That is the
 * honest cost of a server sending on someone's behalf, and it is why this is a choice
 * rather than the default.
 */

export class UserMailError extends Error {}

/** Providers people actually use, so nobody has to know what a port is. */
export interface Provider {
  id: string;
  label: string;
  host: string;
  port: number;
  /** Shown when the provider needs something other than the account password. */
  note?: string;
}

export const PROVIDERS: Provider[] = [
  {
    id: "gmail",
    label: "Gmail / Google Workspace",
    host: "smtp.gmail.com",
    port: 465,
    note:
      "Google refuses your normal password here. Turn on 2-step verification, then create an " +
      "App password at myaccount.google.com/apppasswords and paste that instead — it can be " +
      "revoked on its own without touching your account.",
  },
  {
    id: "outlook",
    label: "Outlook / Hotmail",
    host: "smtp-mail.outlook.com",
    port: 587,
    note: "If your account has 2-step verification, create an app password rather than using your own.",
  },
  { id: "yahoo", label: "Yahoo Mail", host: "smtp.mail.yahoo.com", port: 465,
    note: "Yahoo requires an app password — generate one in Account Security." },
  { id: "zoho", label: "Zoho Mail", host: "smtp.zoho.com", port: 465 },
  { id: "icloud", label: "iCloud Mail", host: "smtp.mail.me.com", port: 587,
    note: "iCloud requires an app-specific password from appleid.apple.com." },
  { id: "other", label: "Something else", host: "", port: 465 },
];

export function providerFor(id: string): Provider | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

interface Credentials {
  host: string;
  port: number;
  user: string;
  pass: string;
}

function transportFor(credentials: Credentials) {
  return nodemailer.createTransport({
    host: credentials.host,
    port: credentials.port,
    // 465 is implicit TLS; 587 upgrades with STARTTLS. Getting this wrong is the single
    // most common reason a correct password appears to be rejected.
    secure: credentials.port === 465,
    auth: { user: credentials.user, pass: credentials.pass },
    connectionTimeout: 15_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
}

/** Turns a provider's error into something the person reading it can act on. */
function explain(error: unknown, host: string): string {
  const message = (error as Error).message ?? String(error);
  if (/invalid login|authentication failed|535|534|password not accepted/i.test(message)) {
    return (
      "That username and password were refused. For Gmail, Yahoo and iCloud this must be an " +
      "app password, not the password you sign in with."
    );
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(message)) {
    return `No mail server found at "${host}" — check the address for a typo.`;
  }
  if (/ECONNREFUSED|ETIMEDOUT|timeout/i.test(message)) {
    return `Could not reach ${host}. The port may be wrong, or the host may be blocking it.`;
  }
  if (/self.signed|certificate/i.test(message)) {
    return `${host} presented a certificate that could not be verified.`;
  }
  return `The mail server said: ${message}`;
}

/**
 * Checks credentials by authenticating, without sending anything.
 *
 * `verify()` completes the handshake and the login and then stops, so a user learns their
 * password is wrong here rather than from a missing application later.
 */
export async function verify(credentials: Credentials): Promise<void> {
  if (!credentials.host) throw new UserMailError("Pick a provider, or type the server address.");
  if (!credentials.user) throw new UserMailError("Which address are you sending from?");
  if (!credentials.pass) throw new UserMailError("The password is missing.");

  const transport = transportFor(credentials);
  try {
    await transport.verify();
  } catch (error) {
    throw new UserMailError(explain(error, credentials.host));
  } finally {
    transport.close();
  }
}

/** Verifies, then stores the password encrypted. Never stores unverified details. */
export async function saveVerified(
  key: string,
  credentials: Credentials,
): Promise<users.UserProfile> {
  await verify(credentials);
  return users.saveSmtp(key, {
    host: credentials.host,
    port: credentials.port,
    user: credentials.user,
    sealedPass: seal(credentials.pass),
  });
}

export interface Outgoing {
  to: string;
  subject: string;
  body: string;
  /** The user's display name, so the message is not from a bare address. */
  fromName: string;
}

/**
 * Sends one application from the user's own mailbox.
 *
 * Deliberately one message per call, with no batching and no queue. A loop that sends
 * fifty is a bulk mailer however carefully it is written; a route that sends one, behind a
 * daily cap and a per-address check the caller makes, is a person applying for jobs.
 */
export async function send(key: string, message: Outgoing): Promise<string> {
  const profile = await users.readProfile(key);
  const smtp = profile?.smtp;
  if (!smtp?.sealedPass) throw new UserMailError("Your email is not set up yet.");

  const left = await users.sendsLeftToday(key);
  if (left <= 0) {
    throw new UserMailError(
      `That is ${users.DAILY_SEND_CAP} applications sent from your address today, which is as ` +
        `many as this will do in a day. It resets tomorrow.`,
    );
  }

  // Decrypted only here, held only for this call, never returned or logged.
  const pass = open(smtp.sealedPass);
  const transport = transportFor({ host: smtp.host, port: smtp.port, user: smtp.user, pass });

  try {
    const info = await transport.sendMail({
      from: message.fromName ? { name: message.fromName, address: smtp.user } : smtp.user,
      to: message.to,
      subject: message.subject,
      text: message.body,
      // So a reply reaches them even if the sending address differs from their contact one.
      replyTo: profile?.email || smtp.user,
    });
    // Counted after the server accepted it, so a failure does not consume the cap.
    await users.countSend(key);
    return String(info.messageId ?? "sent");
  } catch (error) {
    throw new UserMailError(explain(error, smtp.host));
  } finally {
    transport.close();
  }
}

/**
 * One recipient, strictly validated.
 *
 * The address comes from a job listing, which is text this app did not write. A newline in
 * it would let a crafted listing append its own headers — Bcc a thousand people, change the
 * From — so anything but a single plain address is refused rather than sanitised.
 */
export function safeRecipient(value: unknown): string {
  if (typeof value !== "string") throw new UserMailError("That listing has no address.");
  const address = value.trim();
  if (/[\r\n,;]/.test(address)) {
    throw new UserMailError("That listing's address is not a single valid address — apply by link instead.");
  }
  if (!/^[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}$/i.test(address) || address.length > 254) {
    throw new UserMailError("That listing's address does not look valid — apply by link instead.");
  }
  return address;
}
