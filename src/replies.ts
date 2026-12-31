import type { JobRecord, ReplyKind } from "./types.js";

/** Deciding what a message means, from its sender and subject. No network here, so it can be tested. */

const DAEMON = /^(?:mailer-daemon|postmaster|mail delivery (?:subsystem|system))@|@.*\.mailer-daemon/i;
const BOUNCE_SUBJECTS =
  /(?:delivery status notification|undelivered mail|delivery has failed|address not found|mail delivery failed|returned mail|failure notice)/i;
const AUTOMATED_SUBJECTS =
  /(?:out of office|auto(?:matic)? reply|autoreply|vacation|thank you for (?:your )?(?:applying|application)|application received|we have received your)/i;

export interface MessageHead {
  from: string;
  subject: string;
  date: string;
}

export const isBounce = (head: MessageHead): boolean =>
  (DAEMON.test(head.from) || BOUNCE_SUBJECTS.test(head.subject)) && !/\bdelay/i.test(head.subject);

const squash = (text: string) => text.toLowerCase().replace(/\s+/g, " ");

/** Sharing one of these says nothing about working at the same place. */
const PUBLIC_MAIL = /^(?:gmail|googlemail|outlook|hotmail|yahoo|icloud|proton|protonmail|me|live|aol)\./;

const domainOf = (address: string) => address.split("@")[1] ?? "";

/**
 * The jobs a reply belongs to. The address written to wins. Failing that, a
 * colleague may answer: "Re:" plus our own subject line, from the same company.
 * Many openings share a title, so a title alone counts only when it points at
 * exactly one address.
 */
export function repliesTo(head: MessageHead, sent: JobRecord[], senderName: string): JobRecord[] {
  if (isBounce(head)) return [];
  // careers+noreply@x.com answers for careers@x.com.
  const untagged = (value: string) => value.replace(/\+[^@]*(?=@)/, "");
  const from = untagged(head.from.toLowerCase());
  const address = (job: JobRecord) => untagged(job.contactEmail!.trim().toLowerCase());
  // Mail that arrived before the application cannot be a reply to it.
  const earlier = sent.filter((job) => !job.sentAt || Date.parse(head.date) >= Date.parse(job.sentAt));
  const direct = earlier.filter((job) => address(job) === from);
  if (direct.length > 0) return direct;

  const subject = squash(head.subject);
  if (!senderName || !/^\s*re\s*:/.test(subject)) return [];
  const quoted = earlier.filter(
    (job) => Boolean(job.role?.trim()) && subject.includes(squash(`${job.role} — ${senderName}`)),
  );
  const domain = domainOf(from);
  const colleagues = PUBLIC_MAIL.test(domain) ? [] : quoted.filter((job) => domainOf(address(job)) === domain);
  if (colleagues.length > 0) return colleagues;
  if (quoted.length > 0) return new Set(quoted.map(address)).size === 1 ? quoted : [];

  // Other subject shapes (a company pitch ends "— <sender>"): same domain, and only one address there.
  if (PUBLIC_MAIL.test(domain) || !subject.trim().endsWith(squash(`— ${senderName}`))) return [];
  const sameDomain = earlier.filter((job) => domainOf(address(job)) === domain);
  return new Set(sameDomain.map(address)).size === 1 ? sameDomain : [];
}

/** Where an answer should go: whoever wrote, unless that was a do-not-reply address. */
export const replyTarget = (job: Pick<JobRecord, "replyFrom" | "contactEmail">): string | undefined =>
  job.replyFrom && !/(?:no|do[._-]?not)[._-]?reply|mailer-daemon|postmaster/i.test(job.replyFrom)
    ? job.replyFrom
    : job.contactEmail;

/** The addresses a bounce notice is about, found in its full text. */
export function bouncedAddresses(source: string, addresses: string[]): string[] {
  const text = source.toLowerCase();
  return addresses.filter((address) =>
    new RegExp(`(?<![a-z0-9._%+-])${address.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9-])`).test(text),
  );
}

/**
 * True when a bounce notice says the address itself is dead, so it must never be mailed again.
 *
 * Not every bounce means that: the server may still be trying (4.x.x), the mailbox may be full
 * (5.2.2), or the message was refused as spam or by policy (5.7.x), which is about the sender.
 */
export function isPermanentBounce(source: string): boolean {
  const codes = [
    ...source.matchAll(/^status:\s*([45]\.\d{1,3}\.\d{1,3})\b/gim),
    ...source.matchAll(/\b[45]\d\d[ -]([45]\.\d{1,3}\.\d{1,3})\b/g),
  ].map((match) => match[1]!);
  if (codes.length > 0) return codes.some((code) => code.startsWith("5.") && code !== "5.2.2" && !code.startsWith("5.7."));
  return !/^action:\s*delayed\b|\b(?:mailbox|inbox|quota)\b.{0,40}\b(?:full|exceeded)\b|\bover quota\b/im.test(source);
}

/** The part someone typed: everything from the quoted history down is dropped. */
export function newText(body: string): string {
  const text = body.replace(/\r/g, "");
  const cut = text.search(/^(?:>|On .{5,200}(?:\n.{0,100})?wrote:|-{2,} ?(?:Original|Forwarded) message|From: .+\n(?:Sent|Date): )/m);
  return (cut > 0 ? text.slice(0, cut) : text).replace(/\n{3,}/g, "\n\n").trim();
}

const REJECTION =
  /\bunfortunately\b|\b(?:not|won'?t|will not)(?: be)? (?:moving|move|going|proceeding|proceed)(?: you)?(?: forward| ahead)?\b|\bmove(?:d)? forward with (?:other|another)|\bother candidates\b|\bnot (?:a|the right) (?:good )?(?:fit|match)\b|\b(?:position|role) has (?:already )?been filled\b|\bdecided not to\b|\bunable to (?:offer|sponsor|proceed)\b|\b(?:decided|going) to pass\b|\bwon'?t be (?:taking|progressing|continuing)|\bwill not be continuing\b|\b(?:reject|decline)(?:ed)? your application\b|\b(?:filled|closed) (?:the|this) (?:position|role)\b|\bno longer (?:open|available|taking applications|accepting|hiring)\b|\bnot (?:interested|hiring) at this\b|\bonly hiring (?:in|within|from)\b|\bcan'?t (?:offer|sponsor|provide) (?:relocation|visa|sponsorship)/i;
const ACKNOWLEDGEMENT =
  /\b(?:we(?:'ve| have)? received your|this is an automated|automatic(?:ally generated)? (?:reply|response|message)|do not reply to this|if (?:your|there'?s a|we think)[^.]{0,80}(?:match|fit)[^.]{0,80}(?:in touch|reach out|contact)|we(?:'ll| will) (?:review|be in touch)|ticket (?:number|#|has been))/i;
const INTERVIEW =
  /\b(?:interview|calendly\.com|cal\.com\/|schedule (?:a |an |some )?(?:(?:quick|short) )?(?:time|call|chat|meeting|conversation)|book (?:a )?(?:(?:quick|short) )?(?:time|slot|call)|(?:hop|jump|get) on a (?:(?:quick|short) )?call|(?:phone|video|intro) (?:screen|call|chat)|are you (?:available|free)|your availability|take[- ]home|coding (?:test|challenge|assessment)|next (?:round|stage)|advance you|move you forward)\b/i;
const QUESTION = /\?|\b(?:could|can|would) you\b|\bplease (?:send|share|fill|complete|confirm|provide|apply)\b|\blet (?:me|us) know\b|\bapply (?:to the role )?(?:directly )?(?:here|at|via)\b/i;

/**
 * Sorting by plain phrases, so every verdict can be traced and corrected.
 * Rejections first (they often open by thanking you), then acknowledgements
 * (which mention interviews without offering one).
 */
export function classifyReply(subject: string, body: string, autoHeader = false): ReplyKind {
  const text = body.replace(/\u2019/g, "'");
  if (REJECTION.test(text)) return "rejection";
  if (autoHeader || AUTOMATED_SUBJECTS.test(subject) || ACKNOWLEDGEMENT.test(text)) return "automatic";
  if (INTERVIEW.test(text)) return "interview";
  return QUESTION.test(text) ? "question" : "other";
}

const OPT_OUT_SUBJECT_RE =
  /\b(?:unsubscribe|opt[- ]?out|remove\s+(?:me|us))\b|^\s*(?:re\s*:\s*)?stop\s*[.!]*\s*$/i;

const OPT_OUT_BODY_RE =
  /\bunsubscribe\b|\bopt[- ]?out\b|\bremove\s+(?:me|us|(?:my|our)\s+(?:e?mails?|address(?:es)?))(?:\s+from\s+(?:your|this|the)\s+(?:(?:e?mail|mailing)\s+)?list)?\b|\btake\s+(?:me|us)\s+off\s+(?:your|this|the)\s+(?:(?:e?mail|mailing)\s+)?list\b|\b(?:do\s+not|don'?t)\s+(?:e?mail|contact|message|write\s+to|reach\s+out\s+to)\s+(?:me|us)\s*(?:again|anymore|any\s+more)?\b|\bno\s+more\s+e?mails?\b|\bstop\s+(?:e?mailing|contacting|messaging|writing|sending|reaching\s+out)\b|\bplease\s+stop\b(?!\s+(?:by|in|over|at)\b)/i;

const STANDALONE_STOP_LINE_RE = /^(?:please\s+)?stop\s*[.!]*$/i;

/**
 * True when a reply asks us to stop emailing ("stop", "unsubscribe", etc.).
 * Guarded against ordinary phrases like "stop by our office" or "don't stop".
 */
export function isOptOutReply(subject: string, body: string): boolean {
  if (OPT_OUT_SUBJECT_RE.test(subject)) return true;
  const cleaned = newText(body).replace(/\u2019/g, "'");
  if (!cleaned) return false;
  if (OPT_OUT_BODY_RE.test(cleaned)) return true;
  const firstLine = cleaned
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  return Boolean(firstLine && STANDALONE_STOP_LINE_RE.test(firstLine));
}
