import { hasValidShape } from "./emailcheck.js";

/**
 * Extracts direct and obfuscated contact emails from untrusted HTML/text.
 *
 * Plain addresses are collected first. De-obfuscation then handles unmistakable
 * forms — bracketed `[at]`/`(at)`/`{at}`/`<at>` with `[dot]`/`(dot)`/`{dot}`/`<dot>`
 * or plain/spaced dots, plain `@` with obfuscated dots, spelled-out `at ... dot`,
 * `_at_ ... _dot_`, and decimal/hex HTML entities (`&#64;`, `&#x40;`, `&#46;`, `&#x2e;`).
 *
 * Bare `" at "` next to only a plain dot (e.g. `"email me at mark.miller"` or
 * `"our head of product at foo@bar.com"`) is NEVER treated as an email.
 */

export interface EmailMatch {
  email: string;
  raw: string;
}

const PLAIN_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|svg|webp)$/i;

const AT_TOKEN = String.raw`(?:\[\s*at\s*\]|\(\s*at\s*\)|\{\s*at\s*\})`;
const DOT_TOKEN = String.raw`(?:\[\s*dot\s*\]|\(\s*dot\s*\)|\{\s*dot\s*\})`;
const HAS_OBF_DOT_RE = new RegExp(String.raw`${DOT_TOKEN}|\s+dot\s+`, "i");
const DOT_SEPARATOR_RE = String.raw`(?:\s*${DOT_TOKEN}\s*|\s+dot\s+|\s+\.+\s+|\.)`;
const DOT_NORMALIZE_RE = new RegExp(DOT_SEPARATOR_RE, "gi");

const BRACKETED_RE = new RegExp(
  String.raw`([a-z0-9._%+-]+)\s*${AT_TOKEN}\s*([a-z0-9-]+(?:${DOT_SEPARATOR_RE}[a-z0-9-]+)+)`,
  "gi",
);
const PLAIN_AT_OBF_DOT_RE = new RegExp(
  String.raw`([a-z0-9._%+-]+)@([a-z0-9-]+(?:(?:\s*${DOT_TOKEN}\s*|\s+dot\s+|\.)[a-z0-9-]+)+)`,
  "gi",
);
const SPELLED_RE = new RegExp(
  String.raw`\b([a-z0-9._%+-]+)\s+at\s+([a-z0-9-]+(?:(?:\s*${DOT_TOKEN}\s*|\s+dot\s+|\.)[a-z0-9-]+)+)\b`,
  "gi",
);
const UNDERSCORE_RE = /([a-z0-9._%+-]+)_at_([a-z0-9-]+(?:_dot_[a-z0-9-]+)+)/gi;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  quot: '"',
  nbsp: " ",
  lt: "<",
  gt: ">",
};

function decodeForEmailScan(input: string): string {
  return input
    // Preserve `<at>` / `<dot>` obfuscations before HTML tag stripping removes them.
    .replace(/<\s*at\s*>/gi, " [at] ")
    .replace(/<\s*dot\s*>/gi, " [dot] ")
    .replace(/<a\b[^>]*href=["']mailto:([^"'?]+)[^"']*["'][^>]*>/gi, " $1 ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (whole, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/&#(\d+);/g, (whole, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/&(amp|apos|quot|nbsp|lt|gt);/gi, (_whole, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? _whole)
    // Catch entity-encoded `&lt;at&gt;` / `&lt;dot&gt;`.
    .replace(/<\s*at\s*>/gi, " [at] ")
    .replace(/<\s*dot\s*>/gi, " [dot] ");
}

function normalizeCandidate(rawEmail: string): string | undefined {
  const email = rawEmail.toLowerCase().replace(/[.,;:)\]}]+$/, "").trim();
  if (!email || IMAGE_EXT_RE.test(email)) return undefined;
  return hasValidShape(email) ? email : undefined;
}

function addUnique(out: EmailMatch[], seen: Set<string>, candidate: string, raw: string): void {
  const email = normalizeCandidate(candidate);
  if (!email || seen.has(email)) return;
  seen.add(email);
  out.push({ email, raw });
}

function scanPlainAtObfDot(decoded: string, out: EmailMatch[], seen: Set<string>): string {
  PLAIN_AT_OBF_DOT_RE.lastIndex = 0;
  return decoded.replace(PLAIN_AT_OBF_DOT_RE, (whole, local: string, domain: string) => {
    if (!local || !domain || !HAS_OBF_DOT_RE.test(domain)) return whole;
    const before = out.length;
    addUnique(out, seen, `${local}@${domain.replace(DOT_NORMALIZE_RE, ".")}`, whole);
    return out.length > before || seen.has(`${local}@${domain.replace(DOT_NORMALIZE_RE, ".")}`.toLowerCase())
      ? " "
      : whole;
  });
}

function scanObfuscatedNonAt(decoded: string, out: EmailMatch[], seen: Set<string>): void {
  // Bracketed at-token (e.g. "jane [at] acme [dot] com", "jane (at) acme.com", "jane [at] acme . com").
  BRACKETED_RE.lastIndex = 0;
  for (const match of decoded.matchAll(BRACKETED_RE)) {
    const local = match[1];
    const domain = match[2];
    if (!local || !domain) continue;
    addUnique(out, seen, `${local}@${domain.replace(DOT_NORMALIZE_RE, ".")}`, match[0]);
  }

  // Spelled-out "at" — requires at least one obfuscated dot so prose like "email me at mark.miller" never matches.
  SPELLED_RE.lastIndex = 0;
  for (const match of decoded.matchAll(SPELLED_RE)) {
    const local = match[1];
    const domain = match[2];
    if (!local || !domain || !HAS_OBF_DOT_RE.test(domain)) continue;
    addUnique(out, seen, `${local}@${domain.replace(DOT_NORMALIZE_RE, ".")}`, match[0]);
  }

  // Underscore form: "jane_at_acme_dot_com".
  UNDERSCORE_RE.lastIndex = 0;
  for (const match of decoded.matchAll(UNDERSCORE_RE)) {
    const local = match[1];
    const domain = match[2];
    if (!local || !domain) continue;
    addUnique(out, seen, `${local}@${domain.replace(/_dot_/gi, ".")}`, match[0]);
  }
}

/**
 * Extracts both plain and obfuscated emails along with their matched raw text.
 * Used at fetch/ingest time so matched tokens can also be removed cleanly from parsed lines.
 */
export function extractEmailMatches(rawHtml: string, text = ""): EmailMatch[] {
  const decoded = decodeForEmailScan(text ? `${rawHtml} ${text}` : rawHtml);
  const out: EmailMatch[] = [];
  const seen = new Set<string>();

  // 1. Capture plain `@` with obfuscated dots first so "jane@acme.co [dot] uk" isn't split.
  const afterObfDot = scanPlainAtObfDot(decoded, out, seen);

  // 2. Collect valid plain addresses and mask only accepted matches (so "jane@sub.domain [dot] com"
  //    survives intact if the prefix fails TLD validation).
  const rest = afterObfDot.replace(PLAIN_EMAIL_RE, (whole) => {
    const valid = normalizeCandidate(whole);
    if (!valid) return whole;
    if (!seen.has(valid)) {
      seen.add(valid);
      out.push({ email: valid, raw: whole });
    }
    return " ";
  });

  // 3. Collect remaining obfuscated forms from the unmasked text.
  scanObfuscatedNonAt(rest, out, seen);
  return out;
}

/** Extracts plain and obfuscated email addresses (deduplicated, lowercased, shape-validated). */
export function extractEmails(rawHtml: string, text = ""): string[] {
  return extractEmailMatches(rawHtml, text).map((m) => m.email);
}

/**
 * Extracts ONLY obfuscated emails (for read-time recovery on already-stored posts,
 * without resurrecting plain dead/no-MX addresses that fetch/fix-emails cleared).
 */
export function extractObfuscatedEmails(rawHtml: string, text = ""): string[] {
  const decoded = decodeForEmailScan(text ? `${rawHtml} ${text}` : rawHtml);
  const out: EmailMatch[] = [];
  const seen = new Set<string>();

  // 1. Capture plain `@` with obfuscated dots first (e.g. "jane@acme.co [dot] uk").
  const afterObfDot = scanPlainAtObfDot(decoded, out, seen);

  // 2. Mask valid plain emails so we don't accidentally match fragments around them.
  const rest = afterObfDot.replace(PLAIN_EMAIL_RE, (whole) => (normalizeCandidate(whole) ? " " : whole));

  // 3. Scan remaining obfuscated forms.
  scanObfuscatedNonAt(rest, out, seen);
  return out.map((m) => m.email);
}

/** Sources whose text must never be mined for contact emails at read time. */
export function isNoEmailSource(source: string | undefined): boolean {
  if (!source) return false;
  const key = source.trim().toLowerCase();
  return key.startsWith("imported") || key.startsWith("alerts");
}
