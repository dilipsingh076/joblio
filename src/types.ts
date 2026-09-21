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
export interface JobRecord {
  id: string;
  company: string;
  role: string;
  contactEmail?: string;
  /** E.164, e.g. +971501234567. Used for the WhatsApp message. */
  contactPhone?: string;
  contactName?: string;
  applyUrl?: string;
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
}

/**
 * Human-readable label for a job. Many listings give only a role and a contact,
 * so company is often empty — never interpolate it directly into a message.
 */
export function jobLabel(job: Pick<JobRecord, "company" | "role">): string {
  return job.company?.trim() ? `${job.company} / ${job.role}` : job.role;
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
  generatedBy: "claude" | "ollama" | "template";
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
