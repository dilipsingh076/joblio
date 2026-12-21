import type { JobRecord } from "./types.js";

/** What happened to what you sent, grouped so you can see where replies come from. */

export interface InsightRow {
  label: string;
  sent: number;
  /** A person answered. Automatic acknowledgements are not counted. */
  replied: number;
  /** Interview, offer, or a question for you. */
  positive: number;
  bounced: number;
}

export interface Insights {
  total: InsightRow;
  bySource: InsightRow[];
  byRole: InsightRow[];
  byMatch: InsightRow[];
}

export function roleFamily(title: string): string {
  if (/\b(?:ai|ml|llm|machine learning|data scien\w+)\b/i.test(title)) return "AI / ML";
  if (/full[- ]?stack/i.test(title)) return "Full stack";
  if (/front[- ]?end|\breact\b|\bui\b|\bweb\b/i.test(title)) return "Front end";
  if (/back[- ]?end|\bnode\b|\bpython\b|\bapi\b/i.test(title)) return "Back end";
  if (/engineer|developer|programmer|\bsre\b|devops|architect/i.test(title)) return "Other engineering";
  return "Other";
}

const band = (score: number | undefined) =>
  score === undefined ? "Not scored" : score >= 60 ? "60% and up" : score >= 40 ? "40–59%" : score > 25 ? "26–39%" : "25% and under";

function row(label: string, jobs: JobRecord[]): InsightRow {
  return {
    label,
    sent: jobs.length,
    replied: jobs.filter((j) => j.repliedAt).length,
    positive: jobs.filter((j) => j.repliedAt && (j.stage === "interview" || j.stage === "offer" || j.replyKind === "question")).length,
    bounced: jobs.filter((j) => j.bouncedAt).length,
  };
}

export function insights(all: JobRecord[], scores: Map<string, number>): Insights {
  const sent = all.filter((job) => job.sentAt);
  const group = (key: (job: JobRecord) => string) => {
    const groups = new Map<string, JobRecord[]>();
    for (const job of sent) groups.set(key(job), [...(groups.get(key(job)) ?? []), job]);
    return [...groups].map(([label, jobs]) => row(label, jobs)).sort((a, b) => b.sent - a.sent);
  };
  return {
    total: row("All", sent),
    bySource: group((job) => job.source?.trim() || "Added by hand"),
    byRole: group((job) => roleFamily(job.role)),
    byMatch: group((job) => band(scores.get(job.id))),
  };
}
