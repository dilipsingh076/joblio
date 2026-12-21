import type { JobRecord, ReplyKind, Stage } from "./types.js";

/**
 * What a reply means for a job. Pure: every function returns the change to make.
 *
 * `replyAt` is when the message arrived. `repliedAt` means a person answered, so
 * an automatic acknowledgement leaves it empty and the job stays open to chase.
 */

export function applyKind(job: JobRecord, kind: ReplyKind): Partial<JobRecord> {
  const at = job.replyAt ?? job.repliedAt ?? new Date().toISOString();
  if (kind === "automatic") {
    return {
      replyKind: kind, replyAt: at, repliedAt: undefined, stage: undefined,
      status: job.status === "REPLIED" || job.status === "REJECTED" ? "SENT" : job.status,
    };
  }
  const stage: Stage | undefined =
    kind === "rejection" ? "rejected"
    : job.stage === "offer" || job.stage === "interview" ? job.stage
    : kind === "interview" ? "interview"
    : undefined;
  return {
    replyKind: kind, replyAt: at, repliedAt: at, stage,
    status: stage === "rejected" ? "REJECTED" : "REPLIED",
  };
}

export function applyStage(job: JobRecord, stage: Stage | undefined): Partial<JobRecord> {
  if (stage === "rejected") return { stage, status: "REJECTED", nextAction: undefined, nextActionAt: undefined };
  if (stage) return { stage, status: "REPLIED", repliedAt: job.repliedAt ?? job.replyAt ?? new Date().toISOString() };
  return { stage: undefined, status: job.repliedAt ? "REPLIED" : job.sentAt ? "SENT" : job.status };
}
