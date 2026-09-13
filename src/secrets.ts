import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Encryption for the one genuinely sensitive thing this app stores: a user's mail
 * password.
 *
 * Be clear about what this does and does not buy, because overselling it is how people
 * end up trusting it too far.
 *
 * **It protects a stolen copy of the data.** A leaked backup, a snapshot of the disk, a
 * misconfigured volume, someone reading `data/` — none of those yield a usable password
 * without the key, and the key is not in `data/`.
 *
 * **It does not protect a compromised host.** Anyone who can run code as this process can
 * read the key from its environment and decrypt everything. There is no way around that
 * for a server that has to use the credential to send mail; only the user's own machine
 * holding it, or OAuth where the token is revocable and scoped, avoids it. That is why the
 * portal's default remains "we write it, you send it" and this is opt-in.
 *
 * The key lives in PORTAL_SECRET_KEY, deliberately not on disk beside the data it
 * protects — a key file in `data/` would travel with any stolen copy and make the
 * encryption theatre. With no key set, storing a password is refused outright rather than
 * quietly falling back to plaintext.
 */

const ALGORITHM = "aes-256-gcm";

export class SecretError extends Error {}

/** A key someone can paste into their environment. */
export function generateKey(): string {
  return randomBytes(32).toString("base64");
}

function readKey(): Buffer | undefined {
  const raw = process.env.PORTAL_SECRET_KEY?.trim();
  if (!raw) return undefined;
  let key: Buffer;
  try {
    key = Buffer.from(raw, "base64");
  } catch {
    throw new SecretError("PORTAL_SECRET_KEY is not valid base64");
  }
  if (key.length !== 32) {
    throw new SecretError(
      `PORTAL_SECRET_KEY must decode to 32 bytes, got ${key.length}. ` +
        `Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`,
    );
  }
  return key;
}

/** Whether credential storage is available at all. The UI asks before offering it. */
export function encryptionAvailable(): boolean {
  try {
    return readKey() !== undefined;
  } catch {
    return false;
  }
}

/** Why it is unavailable, in words worth showing an operator. */
export function encryptionProblem(): string | undefined {
  try {
    if (readKey()) return undefined;
    return (
      "PORTAL_SECRET_KEY is not set, so mail passwords cannot be stored. " +
      "Generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('base64'))\" " +
      "and put it in the environment — not in data/, which would travel with any stolen copy."
    );
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * A sealed value: version, nonce, tag and ciphertext in one string.
 *
 * Versioned from the start so the algorithm can change later without having to guess how
 * an old value was produced.
 */
export function seal(plaintext: string): string {
  const key = readKey();
  if (!key) throw new SecretError(encryptionProblem() ?? "no encryption key");

  // A fresh 12-byte nonce per value — reusing one under GCM breaks the cipher outright.
  const nonce = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, key, nonce);
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ["v1", nonce.toString("base64"), tag.toString("base64"), body.toString("base64")].join(":");
}

export function open(sealed: string): string {
  const key = readKey();
  if (!key) throw new SecretError(encryptionProblem() ?? "no encryption key");

  const parts = sealed.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new SecretError("that stored value is not in a format this version understands");
  }
  const [, nonce, tag, body] = parts;
  try {
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(nonce!, "base64"));
    // GCM authenticates as well as encrypts: a value altered on disk fails here rather
    // than decrypting into something that then gets used as a password.
    decipher.setAuthTag(Buffer.from(tag!, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(body!, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new SecretError(
      "could not decrypt that — either PORTAL_SECRET_KEY has changed since it was saved, " +
        "or the stored value was altered. Ask the user to enter their password again.",
    );
  }
}
