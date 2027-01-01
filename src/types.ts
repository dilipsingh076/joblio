export const STATUSES = [
  "NEW",
  "DRAFTED",
  "SENT",
  "REPLIED",
  "REJECTED",
  "GHOSTED",
] as const;

export type Status = (typeof STATUSES)[number];

export function isStatus(value: string): value is Status {
  return (STATUSES as readonly string[]).includes(value);
}

/**
 * One job opening. `raw` keeps the original line(s) it was parsed from so a
 * mis-parse is always recoverable without going back to the source list.
 */
export const JOB_KINDS = ["job", "contract", "project", "lead"] as const;

export type JobKind = (typeof JOB_KINDS)[number];

export function isJobKind(value: unknown): value is JobKind {
  return typeof value === "string" && (JOB_KINDS as readonly string[]).includes(value);
}

/** @deprecated Company profiles now see all non-lead job kinds plus their own leads. */
export const COMPANY_JOB_KINDS = new Set<JobKind>(["contract", "project", "lead"]);

const NEGATED_CONTRACT_RE =
  /\b(?:no|not\s+(?:a|an)?|without)\s+(?:contract(?:or|ors|ing)?|freelanc(?:e|er|ers|ing))\b/gi;
const SMART_CONTRACT_RE = /\bsmart\s+contracts?\b/gi;
const TITLE_CONTRACT_RE = /\b(?:contract(?:or|ors|ing)?|freelanc(?:e|er|ers|ing)|b2b\s+contract)\b/i;
const BODY_CONTRACT_RE =
  /\b(?:contract\s+(?:role|position|work|engagement|basis|to[- ]hire|developer|engineer|dev)|contractors?|contracting|freelanc(?:e|er|ers|ing)|b2b\s+contract|1099)\b/i;

/**
 * Classifies a fetched posting as "contract" when its title, employment note, or body
 * describes contract or freelance work. Negations ("no contractors") and Web3
 * "smart contract" mentions are ignored.
 */
export function inferJobKind(info: {
  role?: string;
  notes?: string;
  text?: string;
}): JobKind {
  const stripIgnored = (value: string | undefined) =>
    (value ?? "").replace(NEGATED_CONTRACT_RE, " ").replace(SMART_CONTRACT_RE, " ");
  if (TITLE_CONTRACT_RE.test(stripIgnored(info.role)) || TITLE_CONTRACT_RE.test(stripIgnored(info.notes))) {
    return "contract";
  }
  if (BODY_CONTRACT_RE.test(stripIgnored(info.text))) {
    return "contract";
  }
  return "job";
}

/**
 * Returns the stored `kind` when present, or derives it at read time from
 * `role`, `notes`, and `raw` for posts fetched before `kind` existed.
 */
export function effectiveJobKind(
  job: Partial<Pick<JobRecord, "kind" | "role" | "notes" | "raw">>,
): JobKind {
  return job.kind ?? inferJobKind({ role: job.role, notes: job.notes, text: job.raw });
}

export interface JobRecord {
  id: string;
  /** Kind of opportunity: job (default), contract, project, or lead. */
  kind?: JobKind;
  /**
   * Profile that owns a manually added or imported record (every company profile; every profile in
   * hosted mode). Owned records are
   * strictly invisible to every other profile in store.ts.
   */
  ownerProfileId?: string;
  company: string;
  role: string;
  contactEmail?: string;
  /** Per-profile override stored in `applications.data` so editing a shared job never alters another profile. */
  contactEmailOverride?: string;
  /** E.164, e.g. +971501234567. Used for the WhatsApp message. */
  contactPhone?: string;
  contactName?: string;
  applyUrl?: string;
  /** When the apply link was last checked by the link checker. */
  linkCheckedAt?: string;
  /** Consecutive blocked/unreachable link check failures (reset to 0 when alive). */
  linkFailures?: number;
  /** The hiring company's own website, careers page and contact page, found by the company lookup. */
  companyUrl?: string;
  careersUrl?: string;
  companyContactUrl?: string;
  /** When the company lookup last ran for this job, found or not, so it is not retried every fetch. */
  companyLookupAt?: string;
  /** Set when the contact email was read from the company's own website, not the job post. */
  contactEmailSource?: "company-site";
  location?: string;
  /** Where the record came from, e.g. "gemini-video-list". */
  source?: string;
  /**
   * The listing on the site it was found on.
   *
   * Distinct from `applyUrl`: that is where an application is submitted, and for a source like the
   * Hacker News hiring thread there is no such page — but there is always somewhere the posting can
   * be read. Without it a row is a role and a company with no way to check either.
   */
  sourceUrl?: string;
  notes?: string;
  raw?: string;

  status: Status;
  addedAt: string;
  sentAt?: string;
  /** When a WhatsApp message was sent or marked as sent. */
  whatsappSentAt?: string;
  /** Last send failure, kept so a batch can continue past a bad address. */
  lastError?: string;

  /** When a reply from this recipient was seen in the inbox. */
  repliedAt?: string;
  /**
   * When mail to this address bounced. A dead address looks exactly like silence,
   * so recording it is what stops the queue behind it waiting forever.
   */
  bouncedAt?: string;
  /** When a follow-up nudge went out, so nobody gets two. */
  followUpSentAt?: string;

  /**
   * How the application was submitted.
   *
   * "email" is the automated path. "link" means the listing gave an apply URL and
   * no address, so the letter was written here and submitted by hand — which is
   * most of what the free global sources offer: of 108 listings parsed from one
   * Hacker News thread, only 25 carried an address.
   */
  appliedVia?: "email" | "mail" | "link" | "whatsapp";
  /** SMTP account the application went from, so a follow-up uses the same one. */
  sentFrom?: string;

  /** The latest message from this employer: when, what it said, and what it was. */
  replyAt?: string;
  replyText?: string;
  replyKind?: ReplyKind;
  /** You corrected the kind, so scanning leaves it alone. */
  replyKindByUser?: boolean;
  /** IMAP pointer & headers for reading the full reply message strictly within its mailbox/profile. */
  replyUid?: number;
  replyFolder?: string;
  replySubject?: string;
  replyFrom?: string;
  /** IMAP pointer for reading the full bounce notice strictly within its mailbox/profile. */
  bounceUid?: number;
  bounceFolder?: string;
  /** When an opt-out reply was detected for this job in this profile's mailbox. */
  optedOutAt?: string;
  stage?: Stage;
  nextAction?: string;
  /** yyyy-mm-dd */
  nextActionAt?: string;
}

export type ReplyKind = "interview" | "question" | "rejection" | "automatic" | "other";
export type Stage = "interview" | "offer" | "rejected";

/**
 * Human-readable label for a job. Many listings give only a role and a contact,
 * so company is often empty — never interpolate it directly into a message.
 */
export function jobLabel(job: Pick<JobRecord, "company" | "role">): string {
  const company = job.company?.trim() ?? "";
  const role = job.role?.trim() ?? "";
  if (company && role) return `${company} / ${role}`;
  return company || role || "Untitled";
}

export interface Draft {
  subject: string;
  emailBody: string;
  coverLetter: string;
  /**
   * Short WhatsApp opener — a different register from the email, not a copy of
   * it. Optional because drafts generated before this existed lack it.
   */
  whatsappMessage?: string;
  /**
   * Which resume this letter was written from.
   *
   * Recorded because the library makes "the CV" ambiguous: a letter quotes one specific document,
   * and after it has been sent the only way to know which is to have written it down. Optional
   * because drafts made before the library existed have no answer.
   */
  resumeId?: string;
  resumeLabel?: string;
  /** The CV facts it was written from (see `cvVersion`), to notice when they have changed since. */
  cvVersion?: string;
  generatedBy: "claude" | "ollama" | "groq" | "gemini" | "template" | "facts" | "pitch";
  /**
   * When the text was last changed by hand.
   *
   * Kept beside `generatedBy` rather than replacing it: the letter really was written by that model,
   * and then corrected by a person. Collapsing the two would lose which model to blame — or to keep
   * using — for the draft that needed correcting.
   */
  editedAt?: string;
  generatedAt: string;
  /** Which model produced it, when a model did. */
  model?: string;
  /** Present on Claude drafts — lets you confirm prompt caching is working. */
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheCreationInputTokens: number;
    cacheReadInputTokens: number;
  };
}

export interface SenderProfile {
  name: string;
  email: string;
  phone?: string;
  location?: string;
  links?: Record<string, string>;
}
