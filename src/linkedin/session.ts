import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { withFileLock, writeJsonAtomic } from "../atomic.js";
import { isHosted } from "../auth.js";
import { dataDir } from "../paths.js";
import { endpoints } from "./vendor/endpoints.js";
import { ownAccountIdForMember } from "./vendor/ids.js";
import { mapMeResponse } from "./vendor/mappers.js";
import { requireSessionCookies, voyagerRequest, type OwnSession, type SessionHooks } from "./vendor/transport.js";
import type { VoyagerResponse } from "./vendor/voyager.js";

/**
 * Your LinkedIn session, on this machine.
 *
 * Connecting means pasting two cookies (li_at and JSESSIONID) from a browser tab that is already
 * signed in to LinkedIn. joblio never sees your LinkedIn password: it has no sign-in flow at all.
 *
 * The cookies are a full login, so they are stored encrypted (AES-256-GCM) with a key that lives in
 * .env as LINKEDIN_SESSION_KEY, not in data/ next to them. A copy of data/ alone is useless.
 *
 * Signing out of LinkedIn in your browser ends this session too. That is the kill switch if you
 * ever want one: LinkedIn → Settings → Sign out of all sessions.
 */

const FILE = () => join(dataDir(), "linkedin-session.json");
const ALGORITHM = "aes-256-gcm";

export class LinkedInSetupError extends Error {}

interface StoredSession {
  memberId: string;
  publicIdentifier?: string;
  name?: string;
  headline?: string;
  userAgent: string;
  connectedAt: string;
  /** Set when LinkedIn ended the session (signed out, security check). */
  expiredAt?: string;
  expiredReason?: string;
  /** v1.<iv>.<tag>.<ciphertext>, all base64. The cookie jar as JSON. */
  cookies: string;
}

export interface SessionStatus {
  connected: boolean;
  expired: boolean;
  name?: string;
  headline?: string;
  profileUrl?: string;
  connectedAt?: string;
  expiredReason?: string;
  problem?: string;
}

/** A desktop Chrome user agent, used when none is given. Pasting your own browser's is better. */
export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function readKey(): Buffer {
  const raw = process.env.LINKEDIN_SESSION_KEY?.trim();
  if (!raw) {
    throw new LinkedInSetupError(
      "LINKEDIN_SESSION_KEY is not set in .env. Generate one with:\n" +
        `  node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"\n` +
        "and add it to .env. Keep it: losing it means pasting the cookies again.",
    );
  }
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) {
    throw new LinkedInSetupError(`LINKEDIN_SESSION_KEY must decode to 32 bytes, got ${key.length}.`);
  }
  return key;
}

function seal(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, readKey(), iv);
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), body.toString("base64")].join(".");
}

function unseal(sealed: string): string {
  const [version, iv, tag, body] = sealed.split(".");
  if (version !== "v1" || !iv || !tag || !body) throw new LinkedInSetupError("The stored LinkedIn session is unreadable.");
  try {
    const decipher = createDecipheriv(ALGORITHM, readKey(), Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(body, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new LinkedInSetupError(
      "The stored LinkedIn session could not be decrypted: LINKEDIN_SESSION_KEY changed. Connect again.",
    );
  }
}

async function readStored(): Promise<StoredSession | undefined> {
  const raw = await readFile(FILE(), "utf8").catch(() => undefined);
  if (!raw) return undefined;
  return JSON.parse(raw) as StoredSession;
}

async function writeStored(stored: StoredSession): Promise<void> {
  await withFileLock(FILE(), () => writeJsonAtomic(FILE(), stored));
}

/** Accepts the cookie value alone, `li_at=...`, or a whole Cookie header copied from DevTools. */
function cleanCookie(raw: string, name: string): string {
  const value = raw.trim();
  const inHeader = value.match(new RegExp(`(?:^|;\\s*)${name}=("?[^;]+"?)`));
  return (inHeader?.[1] ?? value).trim();
}

/**
 * The ajax:… token, wherever it sits in what was pasted: a bare value, the value in quotes (curly
 * ones too, which macOS substitutes), URL-encoded (ajax%3A…), a whole DevTools row with name, domain
 * and path, or a Cookie header.
 */
function findAjaxToken(raw: string): string | undefined {
  let text = raw;
  try {
    text = decodeURIComponent(raw);
  } catch {
    // A stray % is not encoding; search the text as given.
  }
  return text.match(/ajax:\d+/i)?.[0]?.replace(/^ajax/i, "ajax");
}

/** Describes what was pasted without repeating it, so an error never echoes a secret. */
function shapeOf(raw: string): string {
  const value = raw.trim();
  if (!value) return "it was empty";
  if (/^AQE/.test(value)) return "it starts like li_at (AQE…), so the two boxes may be swapped";
  return `it is ${value.length} characters starting "${value.slice(0, 3)}…"`;
}

function hooksFor(stored: StoredSession): SessionHooks {
  return {
    // LinkedIn rotates cookies now and then; keep the newest so the next run does not reuse a stale jar.
    onCookiesChanged: (cookies) => {
      void writeStored({ ...stored, cookies: seal(JSON.stringify(cookies)) }).catch(() => undefined);
    },
    onSessionExpired: (reason) => {
      void writeStored({ ...stored, expiredAt: new Date().toISOString(), expiredReason: reason }).catch(() => undefined);
    },
  };
}

const HOSTED_DISABLED = "LinkedIn integration is disabled in hosted mode.";

function assertLocalMode(): void {
  if (isHosted()) throw new LinkedInSetupError(HOSTED_DISABLED);
}

/**
 * Checks the cookies against LinkedIn (one read of your own profile) and stores them.
 * Nothing is saved unless LinkedIn accepts them.
 */
export async function connect(input: { liAt: string; jsessionId: string; userAgent?: string }): Promise<SessionStatus> {
  assertLocalMode();
  readKey();
  let liAtInput = input.liAt;
  let jsessionInput = input.jsessionId;
  // Pasted into each other's box: the ajax token is in the li_at box and not in its own.
  if (!findAjaxToken(jsessionInput) && findAjaxToken(liAtInput)) {
    [liAtInput, jsessionInput] = [jsessionInput, liAtInput];
  }
  const liAt = cleanCookie(liAtInput, "li_at").replace(/^["“”']+|["“”']+$/g, "");
  const token = findAjaxToken(jsessionInput);
  if (!token) {
    throw new LinkedInSetupError(
      `JSESSIONID should contain "ajax:" followed by digits, but ${shapeOf(jsessionInput)}. ` +
        "In DevTools → Application → Cookies → https://www.linkedin.com, copy the Value of the JSESSIONID row.",
    );
  }
  const jsession = `"${token}"`;
  const cookies = { li_at: liAt, JSESSIONID: jsession };
  requireSessionCookies(cookies);

  const userAgent = input.userAgent?.trim() || DEFAULT_USER_AGENT;
  const probe: OwnSession = { accountId: "connecting", memberId: "", cookies, userAgent, proxySessionId: "local" };
  const me = mapMeResponse((await voyagerRequest(probe, { path: endpoints.me() })) as VoyagerResponse);
  if (!me?.provider_id) {
    throw new LinkedInSetupError("LinkedIn accepted the cookies but did not return your profile. Try copying them again.");
  }

  const stored: StoredSession = {
    memberId: me.provider_id,
    publicIdentifier: me.public_identifier,
    name: me.name,
    headline: me.headline,
    userAgent,
    connectedAt: new Date().toISOString(),
    // The probe may have rotated a cookie; store what LinkedIn left us with.
    cookies: seal(JSON.stringify(probe.cookies)),
  };
  await writeStored(stored);
  return status();
}

/** Deletes the session and its rolling backups (file.1.bak …), which hold older copies of the cookies. */
export async function disconnect(): Promise<void> {
  assertLocalMode();
  await withFileLock(FILE(), async () => {
    await rm(FILE(), { force: true });
    for (let n = 1; n <= 10; n++) await rm(`${FILE()}.${n}.bak`, { force: true });
  });
}

export async function status(): Promise<SessionStatus> {
  if (isHosted()) return { connected: false, expired: false, problem: HOSTED_DISABLED };
  let stored: StoredSession | undefined;
  try {
    stored = await readStored();
  } catch {
    return { connected: false, expired: false, problem: "data/linkedin-session.json is damaged. Connect again." };
  }
  let problem: string | undefined;
  try {
    readKey();
  } catch (error) {
    problem = (error as Error).message;
  }
  if (!stored) return { connected: false, expired: false, ...(problem ? { problem } : {}) };
  return {
    connected: !stored.expiredAt && !problem,
    expired: Boolean(stored.expiredAt),
    name: stored.name,
    headline: stored.headline,
    profileUrl: stored.publicIdentifier ? `https://www.linkedin.com/in/${stored.publicIdentifier}/` : undefined,
    connectedAt: stored.connectedAt,
    ...(stored.expiredReason ? { expiredReason: stored.expiredReason } : {}),
    ...(problem ? { problem } : {}),
  };
}

/** The live session for a request, or a plain error saying what to do. */
export async function loadSession(): Promise<{ session: OwnSession; hooks: SessionHooks }> {
  assertLocalMode();
  const stored = await readStored();
  if (!stored) throw new LinkedInSetupError("LinkedIn is not connected. Run: npm run cli -- linkedin connect");
  if (stored.expiredAt) {
    throw new LinkedInSetupError(
      `LinkedIn ended the session (${stored.expiredReason ?? "signed out"}). Copy fresh cookies and connect again.`,
    );
  }
  const cookies = JSON.parse(unseal(stored.cookies)) as Record<string, string>;
  const session: OwnSession = {
    accountId: ownAccountIdForMember(stored.memberId),
    memberId: stored.memberId,
    cookies,
    userAgent: stored.userAgent,
    // No proxy: requests leave from your own connection, the same IP your browser uses.
    proxySessionId: "local",
  };
  return { session, hooks: hooksFor(stored) };
}
