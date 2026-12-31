import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { database, transaction } from "./db.js";
import { createPersonProfile, isValidProfileId } from "./profiles.js";

/**
 * Accounts, sessions, and per-user isolation for hosted mode (`HOSTED=1`).
 *
 * Local single-user mode never calls into this module. Passwords use Node's
 * built-in scrypt with a per-password random salt; sessions store only a
 * SHA-256 hash of the cookie token so a leaked DB copy cannot impersonate
 * anyone. Nothing here logs passwords, hashes, invite codes, or raw tokens.
 */

export const SESSION_COOKIE_NAME = "joblio_session";
export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60; // 2592000 (30 days)
const SESSION_TTL_MS = SESSION_MAX_AGE_SECONDS * 1000;

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 200;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_KEY_BYTES = 64;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVALID_LOGIN_MESSAGE = "Invalid email or password";

const RATE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const RATE_LIMIT_IP_EMAIL = 8;
const RATE_LIMIT_IP = 30;

// Fixed valid-format dummy hash so login for a non-existent user still spends
// roughly the same scrypt work as a wrong password.
const DUMMY_PASSWORD_HASH =
  `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$` +
  `${Buffer.alloc(SCRYPT_SALT_BYTES, 0x5a).toString("base64")}$` +
  `${Buffer.alloc(SCRYPT_KEY_BYTES, 0xa5).toString("base64")}`;

export type SignupPolicy = "invite" | "open" | "closed";

export interface AuthUser {
  id: string;
  email: string;
  createdAt: string;
  disabled: boolean;
}

export interface LoginResult {
  token: string;
  user: AuthUser;
  expiresAt: string;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export class AuthError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "AuthError";
    this.status = status;
  }
}

export function isHosted(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HOSTED === "1";
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function safeEqualText(a: string, b: string): boolean {
  // Hashing both inputs ensures constant-length comparison without leaking length.
  return timingSafeEqual(sha256Digest(a), sha256Digest(b));
}

function scryptDerive(
  password: string,
  salt: Buffer,
  keyLen: number,
  options: { N: number; r: number; p: number; maxmem: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLen, options, (error, derived) => {
      if (error) reject(error);
      else resolve(derived);
    });
  });
}

export function validatePassword(password: unknown): string {
  if (typeof password !== "string") {
    throw new AuthError("Password is required", 400);
  }
  if (password.length < PASSWORD_MIN_LENGTH) {
    throw new AuthError(`Password must be at least ${PASSWORD_MIN_LENGTH} characters`, 400);
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    throw new AuthError(`Password must be at most ${PASSWORD_MAX_LENGTH} characters`, 400);
  }
  return password;
}

export async function hashPassword(password: string): Promise<string> {
  const valid = validatePassword(password);
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const maxmem = Math.max(32 * 1024 * 1024, 256 * SCRYPT_N * SCRYPT_R);
  const key = await scryptDerive(valid, salt, SCRYPT_KEY_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (typeof password !== "string" || typeof stored !== "string") return false;
  if (password.length === 0 || password.length > PASSWORD_MAX_LENGTH) return false;

  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;

  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (
    !Number.isInteger(N) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    N < 1024 ||
    N > 1_048_576 ||
    (N & (N - 1)) !== 0 ||
    r < 1 ||
    r > 32 ||
    p < 1 ||
    p > 16 ||
    N * r > 1_048_576
  ) {
    return false;
  }

  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(parts[4]!, "base64");
    expected = Buffer.from(parts[5]!, "base64");
  } catch {
    return false;
  }
  if (salt.length < 8 || expected.length < 16 || expected.length > 256) return false;

  const maxmem = Math.max(32 * 1024 * 1024, 256 * N * r);
  const actual = await scryptDerive(password, salt, expected.length, { N, r, p, maxmem });
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export function normalizeEmail(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new AuthError("A valid email address is required", 400);
  }
  const email = raw.trim().toLowerCase();
  if (
    !email ||
    email.length > 254 ||
    /[\r\n\0]/.test(email) ||
    !EMAIL_RE.test(email)
  ) {
    throw new AuthError("A valid email address is required", 400);
  }
  return email;
}

export function signupPolicy(env: NodeJS.ProcessEnv = process.env): SignupPolicy {
  const raw = env.SIGNUP?.trim().toLowerCase();
  if (!raw || raw === "invite") return "invite";
  if (raw === "open") return "open";
  return "closed";
}

/**
 * Signup mode currently in effect. When SIGNUP is "invite" but INVITE_CODE is
 * unset, signup() refuses every request, so the UI should treat it as "closed".
 * Never returns the invite code itself.
 */
export function effectiveSignupPolicy(env: NodeJS.ProcessEnv = process.env): SignupPolicy {
  const policy = signupPolicy(env);
  if (policy === "invite" && !env.INVITE_CODE?.trim()) return "closed";
  return policy;
}

export function checkInviteCode(
  provided: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const expected = env.INVITE_CODE?.trim();
  if (!expected) return false;
  if (typeof provided !== "string") return false;
  const candidate = provided.trim();
  if (!candidate) return false;
  return safeEqualText(candidate, expected);
}

function toAuthUser(row: Record<string, unknown>): AuthUser {
  return {
    id: row.id as string,
    email: row.email as string,
    createdAt: row.created_at as string,
    disabled: Number(row.disabled) !== 0,
  };
}

export async function signup(
  email: string,
  password: string,
  opts: { inviteCode?: string; env?: NodeJS.ProcessEnv; now?: number } = {},
): Promise<AuthUser> {
  const env = opts.env ?? process.env;
  const policy = signupPolicy(env);
  if (policy === "closed") {
    throw new AuthError("Signup is closed", 403);
  }
  if (policy === "invite") {
    const expected = env.INVITE_CODE?.trim();
    if (!expected) {
      throw new AuthError("Signup is closed", 403);
    }
    if (!checkInviteCode(opts.inviteCode, env)) {
      throw new AuthError("Invalid invite code", 403);
    }
  }

  const normalized = normalizeEmail(email);
  const passwordHash = await hashPassword(password);
  const db = database();

  if (db.prepare("SELECT 1 FROM users WHERE email = ? COLLATE NOCASE").get(normalized)) {
    throw new AuthError("An account with that email already exists", 409);
  }

  const createdAt = new Date(opts.now ?? Date.now()).toISOString();
  const profileName = normalized.split("@")[0]!.slice(0, 160);

  let userId = randomUUID();
  let profileId = `u-${userId.slice(0, 8).toLowerCase()}`;
  for (let i = 0; i < 5 && db.prepare("SELECT 1 FROM profiles WHERE id = ?").get(profileId); i++) {
    userId = randomUUID();
    profileId = `u-${userId.slice(0, 8).toLowerCase()}`;
  }

  try {
    transaction(db, () => {
      db.prepare(
        "INSERT INTO users (id, email, password_hash, created_at, disabled) VALUES (?, ?, ?, ?, 0)",
      ).run(userId, normalized, passwordHash, createdAt);
      createPersonProfile({
        id: profileId,
        name: profileName,
        ownerUserId: userId,
      });
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/UNIQUE constraint failed: users\.email/i.test(msg)) {
      throw new AuthError("An account with that email already exists", 409);
    }
    throw error;
  }

  return {
    id: userId,
    email: normalized,
    createdAt,
    disabled: false,
  };
}

export async function login(
  email: string,
  password: string,
  opts: { now?: number } = {},
): Promise<LoginResult> {
  const normalized = typeof email === "string" ? email.trim().toLowerCase() : "";
  const rawPassword = typeof password === "string" ? password : "";
  const db = database();

  const row = normalized
    ? db
        .prepare("SELECT id, email, password_hash, created_at, disabled FROM users WHERE email = ? COLLATE NOCASE")
        .get(normalized)
    : undefined;

  const hashToCheck = row ? (row.password_hash as string) : DUMMY_PASSWORD_HASH;
  const matches = await verifyPassword(rawPassword, hashToCheck);

  if (!row || !matches || Number(row.disabled) !== 0) {
    throw new AuthError(INVALID_LOGIN_MESSAGE, 401);
  }

  const nowMs = opts.now ?? Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + SESSION_TTL_MS).toISOString();
  const token = randomBytes(32).toString("base64url");
  const tokenHash = sha256Hex(token);

  db.prepare(
    "INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen) VALUES (?, ?, ?, ?, ?)",
  ).run(tokenHash, row.id as string, createdAt, expiresAt, createdAt);

  return {
    token,
    user: toAuthUser(row),
    expiresAt,
  };
}

export function parseSessionCookie(cookieHeader: string | undefined): string | undefined {
  if (typeof cookieHeader !== "string" || !cookieHeader) return undefined;
  const prefix = `${SESSION_COOKIE_NAME}=`;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(prefix)) continue;
    const value = trimmed.slice(prefix.length).trim();
    if (!value || !/^[A-Za-z0-9_-]{20,128}$/.test(value)) return undefined;
    return value;
  }
  return undefined;
}

export function sessionUser(
  cookieHeader: string | undefined,
  opts: { now?: number } = {},
): AuthUser | undefined {
  const token = parseSessionCookie(cookieHeader);
  if (!token) return undefined;

  const tokenHash = sha256Hex(token);
  const db = database();
  const row = db
    .prepare(
      `SELECT u.id, u.email, u.created_at, u.disabled, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .get(tokenHash);
  if (!row) return undefined;

  const nowMs = opts.now ?? Date.now();
  const expiresMs = Date.parse(row.expires_at as string);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
    return undefined;
  }

  if (Number(row.disabled) !== 0) {
    return undefined;
  }

  const nowIso = new Date(nowMs).toISOString();
  const nextExpires = new Date(nowMs + SESSION_TTL_MS).toISOString();
  db.prepare("UPDATE sessions SET last_seen = ?, expires_at = ? WHERE token_hash = ?").run(
    nowIso,
    nextExpires,
    tokenHash,
  );

  return toAuthUser(row);
}

export function logout(token: string | undefined): boolean {
  if (typeof token !== "string" || !token) return false;
  const result = database()
    .prepare("DELETE FROM sessions WHERE token_hash = ?")
    .run(sha256Hex(token));
  return Number(result.changes) > 0;
}

export function userOwnsProfile(userId: string, profileId: string): boolean {
  if (!userId || !isValidProfileId(profileId)) return false;
  const row = database()
    .prepare("SELECT 1 FROM profiles WHERE id = ? AND owner_user_id = ?")
    .get(profileId, userId);
  return Boolean(row);
}

export function isSecureCookie(env: NodeJS.ProcessEnv = process.env): boolean {
  const origin = env.SITE_ORIGIN?.trim().toLowerCase() ?? "";
  return origin.startsWith("https://");
}

export function sessionCookie(token: string, env: NodeJS.ProcessEnv = process.env): string {
  const secure = isSecureCookie(env) ? "; Secure" : "";
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}${secure}`;
}

export function clearSessionCookie(env: NodeJS.ProcessEnv = process.env): string {
  const secure = isSecureCookie(env) ? "; Secure" : "";
  return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`;
}

export class AuthRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private lastSweep = 0;

  constructor(
    private readonly windowMs = RATE_WINDOW_MS,
    private readonly maxPerIpEmail = RATE_LIMIT_IP_EMAIL,
    private readonly maxPerIp = RATE_LIMIT_IP,
  ) {}

  private prune(key: string, cutoff: number): number[] {
    const existing = this.buckets.get(key);
    if (!existing || existing.length === 0) return [];
    const kept = existing.filter((ts) => ts > cutoff);
    if (kept.length === 0) this.buckets.delete(key);
    else if (kept.length !== existing.length) this.buckets.set(key, kept);
    return kept;
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < this.windowMs) return;
    this.lastSweep = now;
    const cutoff = now - this.windowMs;
    for (const [key, list] of this.buckets) {
      const kept = list.filter((ts) => ts > cutoff);
      if (kept.length === 0) this.buckets.delete(key);
      else if (kept.length !== list.length) this.buckets.set(key, kept);
    }
  }

  check(ip: string, email: string, now = Date.now()): RateLimitResult {
    this.sweep(now);
    const cutoff = now - this.windowMs;
    const normIp = (ip || "unknown").trim().toLowerCase();
    const normEmail = (email || "").trim().toLowerCase();

    const ipKey = `ip:${normIp}`;
    const pairKey = `ip-email:${normIp}:${normEmail}`;

    const ipHits = this.prune(ipKey, cutoff);
    if (ipHits.length >= this.maxPerIp) {
      const oldest = ipHits[0]!;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000)),
      };
    }

    const pairHits = this.prune(pairKey, cutoff);
    if (pairHits.length >= this.maxPerIpEmail) {
      const oldest = pairHits[0]!;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000)),
      };
    }

    ipHits.push(now);
    pairHits.push(now);
    this.buckets.set(ipKey, ipHits);
    this.buckets.set(pairKey, pairHits);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  reset(): void {
    this.buckets.clear();
    this.lastSweep = 0;
  }
}

const defaultRateLimiter = new AuthRateLimiter();

export function checkAuthRateLimit(ip: string, email: string, now = Date.now()): RateLimitResult {
  return defaultRateLimiter.check(ip, email, now);
}

export function resetAuthRateLimits(): void {
  defaultRateLimiter.reset();
}
