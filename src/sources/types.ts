/**
 * The one shape every job source produces.
 *
 * Without this each connector grows its own record and its own parser, and they
 * drift: the Hacker News importer already had to borrow the paste parser's
 * looksLikeRole so both would agree what a job title is. A shared shape means a
 * new source is a small adapter rather than a second implementation of everything.
 */

export interface SourceListing {
  /** Derived the same way as the tracker's ids, so a re-import merges. */
  id: string;
  company: string;
  role: string;
  location?: string;
  remote: boolean;
  /** Only a few sources publish one. Everything else applies by link. */
  contactEmail?: string;
  applyUrl?: string;
  /** Where this came from, so any row can be traced back. */
  sourceKey: string;
  sourceName: string;
  sourceUrl: string;
  /** The listing's own words, for a preview and for keyword matching. */
  excerpt: string;
  /** When the source says it was posted, if it says. */
  postedAt?: string;
}

export interface FetchOptions {
  /** Only listings that publish an address — the ones that can be emailed. */
  emailOnly?: boolean;
  remoteOnly?: boolean;
  /** A term the role or listing must mention. */
  match?: string;
  /** Upper bound per source, so one huge board cannot swamp the rest. */
  limit?: number;
  /** Explicit permission to open the mailbox. Required by any source with `readsMailbox`. */
  consent?: boolean;
  /** Profile scope for per-user sources (`alerts`, `imported`) in hosted mode. */
  profileId?: string;
}

export interface SourceResult {
  listings: SourceListing[];
  /** Anything the user should know: a skipped employer, a stale thread, a cap hit. */
  notes: string[];
}

export interface JobSource {
  key: string;
  label: string;
  /** One line on what this gives, shown next to the source in the UI. */
  description: string;
  /** True when the source publishes contact addresses rather than only links. */
  carriesEmail: boolean;
  /** True when it cannot run without a key the user has to obtain. */
  needsKey?: boolean;
  /**
   * True when running this source opens the user's mailbox.
   *
   * Declared on the source rather than checked at one call site, because it was checked at one call
   * site: `/api/sources/alerts` demanded `consent: true` before reading Indeed and LinkedIn mail,
   * while `/api/sources/fetch` ran the very same source with no flag at all — and with no keys named
   * it ran every source, so the default path was the unguarded one.
   */
  readsMailbox?: boolean;
  /** How long its listings stay worth showing. Roles close. */
  freshDays: number;
  fetch(options: FetchOptions): Promise<SourceResult>;
}

/** Applies the shared filters, so no connector has to implement them. */
export function applyFilters(listings: SourceListing[], options: FetchOptions): SourceListing[] {
  const term = options.match?.trim().toLowerCase();
  return listings
    .filter((l) => (options.emailOnly ? Boolean(l.contactEmail) : true))
    .filter((l) => (options.remoteOnly ? l.remote : true))
    .filter((l) =>
      !term || `${l.role} ${l.company} ${l.location ?? ""} ${l.excerpt}`.toLowerCase().includes(term),
    )
    .slice(0, options.limit ?? 500);
}

const REMOTE = /\b(?:remote|work from home|wfh|distributed|anywhere)\b/i;
const ONSITE_ONLY = /\bonsite only\b|\bno remote\b|\bin[- ]office only\b|\bhybrid\b/i;

export function looksRemote(...text: Array<string | undefined>): boolean {
  const joined = text.filter(Boolean).join(" ");
  return REMOTE.test(joined) && !ONSITE_ONLY.test(joined);
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x2F;/gi, "/")
    .replace(/&#39;|&#x27;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_m, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, code: string) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    // Last, so "&amp;lt;" becomes "&lt;" here and a tag on the next pass rather than "<" now.
    .replace(/&amp;/gi, "&");
}

/**
 * Text that was UTF-8, read as Latin-1, and stored that way — repaired by reversing the mistake.
 *
 * Found by rendering the feed: 24 of 326 excerpts carried `Â` before a space, or `â€™` where an
 * apostrophe belonged. All 24 came from one source, and the source is not at fault in a way we can
 * fix — RemoteOK's own JSON contains the broken bytes (29 occurrences of U+00C2 in its descriptions,
 * `">Â </div>"` and the like), so an employer pasted already-mangled text and it was stored verbatim.
 *
 * Not our bug, but our output: a letter drafted from that excerpt shows it to a recruiter.
 *
 * ── Why re-decoding rather than a list of replacements ────────────────────────
 *
 * The mangling is one operation, so undoing it is one operation. Encoding each character back to the
 * byte it was misread as and decoding the result as UTF-8 repairs the whole family — curly quotes,
 * dashes, non-breaking spaces, accented letters — instead of the three cases somebody happened to
 * notice.
 *
 * Guarded twice, because this transformation would *break* text that legitimately contains these
 * characters — a French or Portuguese name, for instance:
 *
 *   1. It only runs when a lead byte is followed by a continuation byte, which is the signature of the
 *      mistake rather than of ordinary accented text.
 *   2. It keeps the result only if decoding produced no replacement character.
 */
function repairMojibake(text: string): string {
  /**
   * Two-byte *and* three-byte lead bytes, which is where the first version went wrong.
   *
   * It allowed only U+00C2–U+00C3 — the leads of two-byte sequences — and so repaired the
   * non-breaking spaces and missed every mangled quote and dash. Those are three-byte sequences:
   * U+2019 (’) encodes as `E2 80 99`, which read as Latin-1 becomes U+00E2 followed by two C1
   * control characters. Measured on the live feed, that was 140 of the 412 mangles left behind, and
   * the samples said so plainly — "Canadaâs", "theyâre", "otherâs", all apostrophes.
   *
   * A continuation byte always lands in U+0080–U+00BF, and ordinary Latin text never puts one after
   * an accented letter, which is what keeps "Benoît" and "Zürich" out of scope.
   */
  if (!/[\u00c2-\u00c3\u00e0-\u00ef][\u0080-\u00bf]/.test(text)) return text;

  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    // Anything outside a single byte was never part of the mangling; bail rather than corrupt it.
    if (code > 0xff) return text;
    bytes[index] = code;
  }

  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return decoded.includes("\ufffd") ? text : decoded;
}

/**
 * The last three, where the bytes really are gone — guessed from context, and only these two shapes.
 *
 * After the re-decode above, three rows of 326 still carried a bare U+00E2: "weâre", "Lemon.io â the",
 * "projects â from". These are not recoverable the same way, because the continuation bytes were
 * stripped somewhere upstream rather than misread — a lone lead byte could have been an apostrophe, an
 * em dash, an en dash or either quote, and nothing in the data says which.
 *
 * Context says which, though, and unambiguously for the two shapes that actually occur:
 *
 *   letter â letter  →  an apostrophe. "weâre", "Canadaâs" — there is no other English construction.
 *   space  â space   →  a dash. "Lemon.io â the marketplace".
 *
 * This is a guess and it is labelled as one. It runs only on a lone lead byte, so anything the decoder
 * could handle properly has already been handled, and it leaves every other shape alone rather than
 * inventing punctuation it cannot infer. Showing "weâre" to somebody is worse than showing "we’re".
 */
function guessLostPunctuation(text: string): string {
  return text
    .replace(/([A-Za-z])\u00e2(?=[A-Za-z])/g, "$1\u2019")
    .replace(/ \u00e2 /g, " \u2014 ");
}

function stripTags(text: string): string {
  return text
    // Block-level markup was a line break in the original, and reads as one.
    .replace(/<\s*\/?(?:p|br|li|div|h\d|tr|ul|ol|table|section)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
}

/**
 * How much of a description is kept with a job. Requirements come last in a post: at 4,000 characters 15 of
 * 100 Jobicy posts still showed no skill, at 6,000 it was 12, and past that nothing changed.
 */
export const SAVED_TEXT_LIMIT = 6000;

/**
 * Strips HTML a board returned, so an excerpt is readable text.
 *
 * ── Decode before stripping, and why that order is the whole function ─────────
 *
 * This used to strip tags first and decode entities afterwards, which meant it *produced* the markup
 * it exists to remove. Greenhouse returns its descriptions escaped:
 *
 *     "&lt;div class=&quot;content-intro&quot;&gt;&lt;p&gt;GitLab is the intelligent…"
 *
 * The strip pass found no tags, because there were none yet. The decode pass then turned every
 * `&lt;` into `<`, and the result was `<div class="content-intro"><p>GitLab is…` — handed to the UI
 * as an excerpt and rendered as literal angle brackets on the card. Fifty-seven of 277 rows in the
 * live feed, every Greenhouse listing, and invisible from the code: the call site does say
 * `toText(job.content)`.
 *
 * Two passes, because sources escape to differing depths and `&amp;lt;p&amp;gt;` is a real thing.
 * Bounded at two rather than looping, since anything deeper is not an encoding to honour.
 *
 * ── The 2000 is measured, not chosen ─────────────────────────────────────────
 *
 * It was 400, which turned out to be shorter than a large employer's standard preamble. Every GitLab
 * listing in the feed — all fourteen — had an excerpt of exactly 400 characters, identical in the first
 * two hundred, and **not one of them contained a word from its own job title.** The excerpt was pure
 * company blurb, which meant the list showed the same two lines on every row, the ranking scored every
 * role at that company identically, and the letter was drafted from a description of the company
 * rather than the job.
 *
 * Measured against four real GitLab listings:
 *
 *     limit  400:  1/4 mention their own role,  1/4 distinct
 *     limit 1200:  1/4 mention their own role,  1/4 distinct
 *     limit 2000:  4/4 mention their own role,  4/4 distinct
 *
 * So the preamble runs past 1200. 2000 clears it with room, and costs about 600 kB across the whole
 * feed — the column has no length limit and never did.
 */
export function toText(html: string, limit = 8000): string {
  let text = guessLostPunctuation(repairMojibake(html));
  for (let pass = 0; pass < 2; pass++) text = stripTags(decodeEntities(text));

  return text
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim()
    .slice(0, limit);
}
