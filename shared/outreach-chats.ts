/**
 * Merges sent job applications and sent personal outreach contacts into a single
 * ChatInbox conversation list, deduplicating outreach entries whose email address
 * already appears in a job conversation.
 */

export interface ChatJobLike {
  id: string;
  company?: string;
  role?: string;
  contactEmail?: string;
  sentAt?: string;
  followUpSentAt?: string;
  replyAt?: string;
  bouncedAt?: string;
  replyKind?: string;
  replyText?: string;
}

export interface ChatOutreachLike {
  email: string;
  name?: string;
  company?: string;
  status: string;
  sentAt?: string;
}

export type ChatListEntry<
  TJob extends ChatJobLike = ChatJobLike,
  TContact extends ChatOutreachLike = ChatOutreachLike,
> =
  | {
      kind: "job";
      id: string;
      email: string;
      title: string;
      lastActivity: number;
      job: TJob;
    }
  | {
      kind: "outreach";
      id: string;
      email: string;
      title: string;
      lastActivity: number;
      contact: TContact;
      sentAt: string;
    };

export function jobLastActivity(job: ChatJobLike): number {
  return Math.max(
    ...[job.sentAt, job.followUpSentAt, job.replyAt, job.bouncedAt].map((d) => Date.parse(d ?? "") || 0),
  );
}

export function buildChatEntries<TJob extends ChatJobLike, TContact extends ChatOutreachLike>(
  jobs: readonly TJob[],
  outreachContacts: readonly TContact[] | undefined,
  isCompany: boolean,
): Array<ChatListEntry<TJob, TContact>> {
  const entries: Array<ChatListEntry<TJob, TContact>> = [];
  const jobEmails = new Set<string>();

  for (const job of jobs) {
    if (!job.sentAt || !job.contactEmail?.trim()) continue;
    const email = job.contactEmail.trim().toLowerCase();
    jobEmails.add(email);
    entries.push({
      kind: "job",
      id: job.id,
      email,
      title: job.company?.trim() || job.role?.trim() || job.contactEmail.trim() || "?",
      lastActivity: jobLastActivity(job),
      job,
    });
  }

  if (!isCompany && outreachContacts && outreachContacts.length > 0) {
    const seenOutreach = new Set<string>();
    for (const contact of outreachContacts) {
      const email = contact.email?.trim().toLowerCase();
      if (!email || !contact.sentAt) continue;
      if (jobEmails.has(email) || seenOutreach.has(email)) continue;
      seenOutreach.add(email);
      entries.push({
        kind: "outreach",
        id: `outreach:${email}`,
        email,
        title: contact.company?.trim() || contact.email.trim(),
        lastActivity: Date.parse(contact.sentAt) || 0,
        contact,
        sentAt: contact.sentAt,
      });
    }
  }

  entries.sort((a, b) => b.lastActivity - a.lastActivity);
  return entries;
}
