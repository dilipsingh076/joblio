import { useState, useEffect, useRef } from "react";
import { api, type Job, type Health, type Started } from "../api";
import { useToast } from "../components/Toast";

interface DraftsViewProps {
  jobs: Job[];
  health?: Health;
  onSelectJob: (job: Job) => void;
  onRefresh: () => void;
}

export function DraftsView({ jobs, health, onSelectJob, onRefresh }: DraftsViewProps) {
  const { toast } = useToast();
  const [runningStarted, setRunningStarted] = useState<Started | null>(null);
  const [batchStarting, setBatchStarting] = useState(false);
  const [dryRun, setDryRun] = useState(false);
  const [activeSubTab, setActiveSubTab] = useState<"drafted" | "needs-draft">("drafted");
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [draftingOneId, setDraftingOneId] = useState<string | null>(null);
  const pollTimerRef = useRef<NodeJS.Timeout | null>(null);

  // Clean up poll interval on unmount
  useEffect(() => {
    return () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, []);

  const draftedJobs = jobs.filter((j) => j.status === "DRAFTED" && !!j.contactEmail);
  const undraftedEmailJobs = jobs.filter((j) => j.status === "NEW" && !!j.contactEmail);

  const handleStartBatchDraft = async () => {
    if (undraftedEmailJobs.length === 0) {
      toast("No undrafted email jobs to write", "info");
      return;
    }
    setBatchStarting(true);
    try {
      const started = await api.draft({
        jobIds: undraftedEmailJobs.map((j) => j.id),
        force: true,
      });
      setRunningStarted(started);
      toast("Ollama batch drafting started!", "success");
      pollBatch(started.batch.id);
    } catch (err) {
      toast((err as Error).message || "Batch draft failed", "error");
      setBatchStarting(false);
    }
  };

  const handleStartBatchSend = async () => {
    if (draftedJobs.length === 0) {
      toast("No drafted email jobs ready to send", "info");
      return;
    }
    if (!dryRun && !health?.sendingArmed) {
      toast("ALLOW_SEND is not 1 in .env — will run in dry-run mode", "info");
    }
    setBatchStarting(true);
    try {
      const started = await api.send({
        dryRun,
        targets: draftedJobs.map((j) => ({ jobId: j.id, channels: ["email"] })),
      });
      setRunningStarted(started);
      toast(dryRun ? "Dry run send batch started!" : "Batch sending started!", "success");
      pollBatch(started.batch.id);
    } catch (err) {
      toast((err as Error).message || "Batch send failed", "error");
      setBatchStarting(false);
    }
  };

  const pollBatch = (id: string) => {
    if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    pollTimerRef.current = setInterval(async () => {
      try {
        const s = await api.batch(id);
        setRunningStarted(s);
        if (s.batch.status === "done" || s.batch.status === "cancelled") {
          if (pollTimerRef.current) clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
          setBatchStarting(false);
          toast(`Batch ${s.batch.kind} ${s.batch.status}!`, "success");
          onRefresh();
        }
      } catch {
        if (pollTimerRef.current) clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
        setBatchStarting(false);
      }
    }, 2000);
  };

  const handleCancelBatch = async () => {
    if (!runningStarted) return;
    try {
      await api.cancelBatch(runningStarted.batch.id);
      toast("Cancellation requested", "info");
    } catch (err) {
      toast((err as Error).message || "Cancel failed", "error");
    }
  };

  const handleQuickSend = async (e: React.MouseEvent, job: Job) => {
    e.stopPropagation();
    if (!confirm(`Send application email to ${job.company} (${job.contactEmail}) now?`)) return;
    setSendingId(job.id);
    try {
      const res = await api.sendEmail(job.id, false);
      if (!res.dryRun && res.messageId) {
        toast(`Application sent to ${job.contactEmail}!`, "success");
      } else {
        toast("Send completed", "info");
      }
      onRefresh();
    } catch (err) {
      toast((err as Error).message || "Failed to send", "error");
    } finally {
      setSendingId(null);
    }
  };

  const handleQuickDraftOne = async (e: React.MouseEvent, job: Job) => {
    e.stopPropagation();
    setDraftingOneId(job.id);
    try {
      await api.draftOne(job.id, { force: true });
      toast(`Drafted application for ${job.company} with Ollama!`, "success");
      onRefresh();
    } catch (err) {
      toast((err as Error).message || "Drafting failed", "error");
    } finally {
      setDraftingOneId(null);
    }
  };

  const batch = runningStarted?.batch;
  const completedCount = batch?.items.filter((i) => i.status !== "pending" && i.status !== "running").length ?? 0;
  const totalItems = batch?.items.length ?? 0;
  const progressPercent = totalItems > 0 ? Math.round((completedCount / totalItems) * 100) : 0;

  return (
    <div className="space-y-6 animate-fade-in">
      {/* Studio Header */}
      <div className="p-6 rounded-3xl bg-white border border-slate-200/80 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-5">
        <div>
          <div className="flex items-center gap-2.5 flex-wrap">
            <span className="text-xl">⚡</span>
            <h1 className="text-2xl font-black text-slate-900 tracking-tight">
              Ollama Drafting Studio & Queue
            </h1>
            <span className="px-3 py-1 rounded-full text-xs font-black bg-purple-50 text-purple-700 border border-purple-200 shadow-xs">
              {health?.ollama?.model || "llama3.2:latest"}
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            Generate grounded applications citing real CV projects with zero hallucinations.
          </p>
        </div>

        {/* Action Controls */}
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handleStartBatchDraft}
            disabled={batchStarting || undraftedEmailJobs.length === 0}
            className="px-5 py-2.5 rounded-2xl bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-500 hover:to-indigo-500 text-white text-xs font-black shadow-md shadow-purple-500/20 disabled:opacity-50 transition-all flex items-center gap-2 hover:scale-[1.02] active:scale-[0.98] cursor-pointer"
          >
            <svg className="w-4 h-4 text-amber-300" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
            </svg>
            <span>Draft All Undrafted ({undraftedEmailJobs.length})</span>
          </button>

          <div className="flex items-center gap-3 pl-3 border-l border-slate-200">
            <label className="flex items-center gap-1.5 text-xs text-slate-600 hover:text-slate-900 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={dryRun}
                onChange={(e) => setDryRun(e.target.checked)}
                className="rounded text-indigo-600 focus:ring-indigo-500"
              />
              <span className="font-semibold">Dry Run</span>
            </label>

            <button
              type="button"
              onClick={handleStartBatchSend}
              disabled={batchStarting || draftedJobs.length === 0}
              className="px-5 py-2.5 rounded-2xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white text-xs font-black shadow-md shadow-emerald-500/20 disabled:opacity-50 transition-all flex items-center gap-2 hover:scale-[1.02] active:scale-[0.98] cursor-pointer"
            >
              <span>🚀</span>
              <span>Auto-Send Ready ({draftedJobs.length})</span>
            </button>
          </div>
        </div>
      </div>

      {/* Active Batch Progress Modal/Widget */}
      {batch && (
        <div className="p-5 rounded-3xl bg-white border border-indigo-200 shadow-sm space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="size-2.5 rounded-full bg-indigo-600 animate-ping" />
              <span className="font-black text-sm text-slate-900 uppercase tracking-wider">
                Batch {batch.kind === "draft" ? "Drafting with Ollama" : "Sending Applications"} ({batch.status})
              </span>
            </div>
            {batch.status === "running" && (
              <button
                type="button"
                onClick={handleCancelBatch}
                className="px-3 py-1 text-xs font-bold text-rose-600 hover:bg-rose-50 rounded-xl transition-colors border border-rose-200 cursor-pointer"
              >
                Stop Batch
              </button>
            )}
          </div>

          <div className="w-full bg-slate-100 rounded-full h-2.5 overflow-hidden border border-slate-200">
            <div
              className="bg-gradient-to-r from-indigo-500 via-purple-500 to-emerald-500 h-2.5 transition-all duration-300 rounded-full"
              style={{ width: `${progressPercent}%` }}
            />
          </div>

          <div className="flex items-center justify-between text-xs text-slate-500 font-mono">
            <span>Progress: {completedCount} / {totalItems} items completed ({progressPercent}%)</span>
            <span>Est. ~7s per item on local model</span>
          </div>
        </div>
      )}

      {/* Drafts Pipeline Section */}
      <div className="p-6 rounded-3xl bg-white border border-slate-200/80 shadow-sm space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-100 pb-4">
          <div className="flex items-center gap-1.5 p-1.5 rounded-2xl bg-slate-100/90 border border-slate-200/80 shadow-xs">
            <button
              type="button"
              onClick={() => setActiveSubTab("drafted")}
              className={`px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-2 cursor-pointer ${
                activeSubTab === "drafted"
                  ? "bg-white text-slate-900 shadow-sm font-black"
                  : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
              }`}
            >
              <span>Drafted (Ready to Send)</span>
              <span className={`px-2 py-0.5 rounded-full text-[10px] font-black ${
                activeSubTab === "drafted" ? "bg-purple-50 text-purple-700 border border-purple-200" : "bg-slate-200/80 text-slate-700"
              }`}>
                {draftedJobs.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setActiveSubTab("needs-draft")}
              className={`px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-2 cursor-pointer ${
                activeSubTab === "needs-draft"
                  ? "bg-white text-slate-900 shadow-sm font-black"
                  : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
              }`}
            >
              <span>Needs Drafting</span>
              <span className={`px-2 py-0.5 rounded-full text-[10px] font-black ${
                activeSubTab === "needs-draft" ? "bg-indigo-50 text-indigo-700 border border-indigo-200" : "bg-slate-200/80 text-slate-700"
              }`}>
                {undraftedEmailJobs.length}
              </span>
            </button>
          </div>

          <span className="text-xs text-slate-500 font-medium">
            {activeSubTab === "drafted"
              ? "All drafted applications include your active CV attachment."
              : "Generate customized pitch letters with local Ollama."}
          </span>
        </div>

        {/* List for SubTab 1: Drafted */}
        {activeSubTab === "drafted" && (
          <div>
            {draftedJobs.length === 0 ? (
              <div className="p-12 text-center rounded-3xl bg-slate-50 border border-slate-200 space-y-2">
                <p className="text-base font-bold text-slate-900">
                  No drafted applications yet
                </p>
                <p className="text-xs text-slate-500">
                  Click "Draft All Undrafted" above or switch to "Needs Drafting" to write emails.
                </p>
              </div>
            ) : (
              <div className="space-y-3.5">
                {draftedJobs.map((job) => {
                  const avatarGradients = [
                    "from-indigo-500 via-violet-600 to-purple-600",
                    "from-emerald-500 via-teal-600 to-cyan-600",
                    "from-violet-500 via-fuchsia-600 to-pink-600",
                    "from-amber-500 via-orange-600 to-red-600",
                  ];
                  const gradientIndex = Math.abs((job.company || "Direct").split("").reduce((acc, c) => acc + c.charCodeAt(0), 0)) % avatarGradients.length;
                  const avatarBg = avatarGradients[gradientIndex];
                  const companyInitials = (job.company || "Job").split(" ").map((w) => w[0]).filter(Boolean).slice(0, 2).join("").toUpperCase();

                  return (
                    <div
                      key={job.id}
                      onClick={() => onSelectJob(job)}
                      className="p-5 rounded-2xl border border-slate-200/90 hover:border-indigo-400 hover:shadow-lg bg-white transition-all cursor-pointer flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                    >
                      <div className="flex items-start gap-4 max-w-xl">
                        <div className={`size-12 shrink-0 rounded-2xl bg-gradient-to-tr ${avatarBg} flex items-center justify-center font-black text-sm text-white shadow-sm ring-2 ring-white`}>
                          {companyInitials}
                        </div>
                        <div className="space-y-1.5 min-w-0">
                          <div>
                            <h3 className="text-base font-black text-slate-900 group-hover:text-indigo-600 transition-colors truncate">
                              {job.role}
                            </h3>
                            <div className="flex items-center gap-2 text-xs text-slate-600 font-medium mt-0.5 flex-wrap">
                              <span className="font-extrabold text-indigo-600">
                                {job.company}
                              </span>
                              {job.location && (
                                <>
                                  <span className="text-slate-300">·</span>
                                  <span className="text-slate-500">📍 {job.location}</span>
                                </>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center gap-2 flex-wrap pt-0.5">
                            <span className="text-xs text-emerald-700 font-mono font-bold bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 rounded-xl flex items-center gap-1.5">
                              <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse" />
                              <span>Recipient: {job.contactEmail}</span>
                            </span>
                            <span className="text-[11px] font-bold text-slate-500 bg-slate-100 border border-slate-200 px-2 py-0.5 rounded-lg">
                              📎 PDF CV Attached
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                        <button
                          type="button"
                          onClick={(e) => handleQuickSend(e, job)}
                          disabled={sendingId === job.id}
                          className="px-4 py-2 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white text-xs font-black shadow-md shadow-emerald-500/20 hover:scale-[1.02] active:scale-[0.98] transition-all flex items-center gap-1.5 cursor-pointer"
                        >
                          {sendingId === job.id ? (
                            <span>Sending...</span>
                          ) : (
                            <span>🚀 Send via SMTP</span>
                          )}
                        </button>

                        <button
                          type="button"
                          onClick={() => onSelectJob(job)}
                          className="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 hover:text-slate-900 text-xs font-bold transition-all border border-slate-200 cursor-pointer flex items-center gap-1"
                        >
                          <span>Edit</span>
                          <span>→</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* List for SubTab 2: Needs Drafting */}
        {activeSubTab === "needs-draft" && (
          <div>
            {undraftedEmailJobs.length === 0 ? (
              <div className="p-12 text-center rounded-3xl bg-slate-50 border border-slate-200 space-y-2">
                <p className="text-base font-bold text-slate-900">
                  All email jobs are drafted!
                </p>
                <p className="text-xs text-slate-500">
                  Switch to the "Drafted" tab to review and send them.
                </p>
              </div>
            ) : (
              <div className="space-y-3.5">
                {undraftedEmailJobs.map((job) => {
                  const companyInitials = (job.company || "Job").split(" ").map((w) => w[0]).filter(Boolean).slice(0, 2).join("").toUpperCase();

                  return (
                    <div
                      key={job.id}
                      onClick={() => onSelectJob(job)}
                      className="p-5 rounded-2xl border border-slate-200/90 hover:border-purple-400 hover:shadow-lg bg-white transition-all cursor-pointer flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                    >
                      <div className="flex items-start gap-4 max-w-xl">
                        <div className="size-12 shrink-0 rounded-2xl bg-gradient-to-tr from-purple-500 to-indigo-600 flex items-center justify-center font-black text-sm text-white shadow-sm ring-2 ring-white">
                          {companyInitials}
                        </div>
                        <div className="space-y-1.5 min-w-0">
                          <div>
                            <h3 className="text-base font-black text-slate-900 group-hover:text-purple-600 transition-colors truncate">
                              {job.role}
                            </h3>
                            <div className="flex items-center gap-2 text-xs text-slate-600 font-medium mt-0.5 flex-wrap">
                              <span className="font-extrabold text-indigo-600">
                                {job.company}
                              </span>
                              {job.location && (
                                <>
                                  <span className="text-slate-300">·</span>
                                  <span className="text-slate-500">📍 {job.location}</span>
                                </>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center gap-2 flex-wrap pt-0.5">
                            <span className="text-xs text-slate-600 font-mono font-medium bg-slate-100 border border-slate-200 px-2.5 py-0.5 rounded-xl">
                              ✉️ {job.contactEmail}
                            </span>
                            <span className="text-[11px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-lg">
                              Awaiting AI Draft
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                        <button
                          type="button"
                          onClick={(e) => handleQuickDraftOne(e, job)}
                          disabled={draftingOneId === job.id}
                          className="px-4 py-2 rounded-xl bg-gradient-to-r from-violet-600 via-indigo-600 to-purple-600 hover:from-violet-500 hover:to-purple-500 text-white text-xs font-black shadow-md shadow-indigo-500/20 hover:scale-[1.02] active:scale-[0.98] transition-all flex items-center gap-1.5 cursor-pointer"
                        >
                          {draftingOneId === job.id ? (
                            <>
                              <svg className="w-3.5 h-3.5 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                              </svg>
                              <span>Writing...</span>
                            </>
                          ) : (
                            <>
                              <svg className="w-3.5 h-3.5 text-amber-300" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                              </svg>
                              <span>Draft with Ollama</span>
                            </>
                          )}
                        </button>

                        <button
                          type="button"
                          onClick={() => onSelectJob(job)}
                          className="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 hover:text-slate-900 text-xs font-bold transition-all border border-slate-200 cursor-pointer flex items-center gap-1"
                        >
                          <span>Details</span>
                          <span>→</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

