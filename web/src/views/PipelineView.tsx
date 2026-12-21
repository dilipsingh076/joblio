import { api, type Job, type ReplyKind } from "../api";
import { useToast } from "../components/Toast";
import { Card, Input, Select } from "../primitives";

const KINDS: ReplyKind[] = ["interview", "question", "rejection", "automatic", "other"];
const COLUMNS = [
  { stage: "", title: "Replied, to sort" },
  { stage: "interview", title: "Interview" },
  { stage: "offer", title: "Offer" },
  { stage: "rejected", title: "Rejected" },
] as const;

/** Where each answered application stands, and what you have to do next. */
export function PipelineView({ jobs, onRefresh }: { jobs: Job[]; onRefresh: () => void }) {
  const { toast } = useToast();
  const open = jobs.filter((j) => j.stage || j.status === "REPLIED" || (j.status === "REJECTED" && j.sentAt));
  const today = new Date().toLocaleDateString("en-CA"); // yyyy-mm-dd, local
  const due = jobs
    .filter((j) => j.nextActionAt && j.nextActionAt <= today)
    .sort((a, b) => a.nextActionAt!.localeCompare(b.nextActionAt!));
  const stageOf = (j: Job) => j.stage ?? (j.status === "REJECTED" ? "rejected" : "");

  const save = async (job: Job, change: Parameters<typeof api.setPipeline>[1]) => {
    try {
      await api.setPipeline(job.id, change);
      onRefresh();
    } catch (error) {
      toast((error as Error).message || "Could not save", "error");
    }
  };

  const card = (job: Job) => (
    <Card key={job.id} radius="xl" padding="sm" className="space-y-2">
      <div>
        <div className="text-sm font-bold text-slate-900">{job.company || job.role}</div>
        <div className="text-xs text-slate-600">{job.role}</div>
        <div className="text-xs text-slate-500 break-all">{job.contactEmail}</div>
      </div>
      {job.replyText && <p className="text-xs text-slate-600 line-clamp-4 whitespace-pre-line">{job.replyText}</p>}
      <div className="flex flex-wrap gap-1.5">
        <Select variant="plain" size="xs" aria-label="Stage" value={stageOf(job)} onChange={(e) => void save(job, { stage: e.target.value })}>
          {COLUMNS.map((c) => (
            <option key={c.stage} value={c.stage}>{c.stage ? c.title : "No stage"}</option>
          ))}
        </Select>
        <Select variant="plain" size="xs" aria-label="Kind of reply" value={job.replyKind ?? "other"} onChange={(e) => void save(job, { replyKind: e.target.value as ReplyKind })}>
          {KINDS.map((k) => (
            <option key={k} value={k}>Reply: {k}</option>
          ))}
        </Select>
        <Input variant="plain" size="xs" fullWidth={false} type="date" aria-label="Next action date" defaultValue={job.nextActionAt ?? ""} key={`d${job.nextActionAt}`} onChange={(e) => void save(job, { nextActionAt: e.target.value })} />
      </div>
      <Input
        variant="plain"
        size="xs"
        placeholder="Next action, e.g. send times for a call"
        defaultValue={job.nextAction ?? ""}
        key={`n${job.nextAction}`}
        onBlur={(e) => e.target.value !== (job.nextAction ?? "") && void save(job, { nextAction: e.target.value })}
      />
    </Card>
  );

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-bold text-slate-900">Pipeline</h1>
        <p className="text-xs text-slate-500">Replies are sorted automatically. Correct any that are wrong.</p>
      </div>

      {due.length > 0 && (
        <section className="rounded-xl border border-amber-200 bg-amber-50 p-3 space-y-1">
          <h2 className="text-sm font-bold text-amber-900">Due today ({due.length})</h2>
          {due.map((j) => (
            <div key={j.id} className="text-xs text-amber-900">
              {j.company || j.role}: {j.nextAction || "follow up"} ({j.nextActionAt})
            </div>
          ))}
        </section>
      )}

      {open.length === 0 ? (
        <p className="text-sm text-slate-500">No replies yet. They appear here after the next mailbox check.</p>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4 items-start">
          {COLUMNS.map((column) => {
            const list = open.filter((j) => stageOf(j) === column.stage);
            return (
              <section key={column.stage} className="space-y-2">
                <h2 className="text-sm font-bold text-slate-700">{column.title} ({list.length})</h2>
                {list.map(card)}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
