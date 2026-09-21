import { useState, useEffect } from "react";
import { api, type Job, type Health, type Stats, type CvStatus, type AutopilotStatus } from "../api";
import type { TabKey } from "../components/Header";
import { useToast } from "../components/Toast";

interface DashboardViewProps {
  jobs: Job[];
  health?: Health;
  stats?: Stats;
  cv?: CvStatus;
  onNavigate: (tab: TabKey) => void;
  onSelectJob: (job: Job) => void;
  onRefresh?: () => void;
}

export function DashboardView({
  jobs,
  health,
  cv,
  onNavigate,
  onSelectJob,
  onRefresh,
}: DashboardViewProps) {
  const { toast } = useToast();
  const [draftingOneId, setDraftingOneId] = useState<string | null>(null);
  const [batchDrafting, setBatchDrafting] = useState(false);
  const [batchSending, setBatchSending] = useState(false);
  const [fetchingLeads, setFetchingLeads] = useState(false);
  const [autopilot, setAutopilot] = useState<AutopilotStatus | null>(null);
  const [runningAutopilot, setRunningAutopilot] = useState(false);
  const [followUpsDue, setFollowUpsDue] = useState<number>(0);

  useEffect(() => {
    async function loadCoPilot() {
      try {
        const ap = await api.getAutopilot();
        setAutopilot(ap);
        const fu = await api.followUps();
        setFollowUpsDue(fu.due.length);
      } catch {
        // Silently tolerate if offline
      }
    }
    void loadCoPilot();
  }, []);

  const handleToggleAutopilot = async () => {
    if (!autopilot) return;
    try {
      const updated = await api.updateAutopilotConfig({ enabled: !autopilot.enabled });
      setAutopilot(updated);
      toast(updated.enabled ? "Autopilot activated!" : "Autopilot paused.", "info");
    } catch (err) {
      toast((err as Error).message || "Failed to update autopilot", "error");
    }
  };

  const handleToggleAutoDraft = async () => {
    if (!autopilot) return;
    try {
      const updated = await api.updateAutopilotConfig({ autoDraft: !autopilot.autoDraft });
      setAutopilot(updated);
      toast(updated.autoDraft ? "Auto-Drafting enabled (≥60% fit)!" : "Auto-Drafting paused.", "info");
    } catch (err) {
      toast((err as Error).message || "Failed to update auto-draft", "error");
    }
  };

  const handleToggleAutoSend = async () => {
    if (!autopilot) return;
    if (!autopilot.autoSend && !confirm("Enable Hands-Free Auto-Sending for high-fit leads (≥80%)? Emails will be sent automatically with human-spaced intervals within your daily limit.")) {
      return;
    }
    try {
      const updated = await api.updateAutopilotConfig({ autoSend: !autopilot.autoSend });
      setAutopilot(updated);
      toast(updated.autoSend ? "Safe Auto-Sending enabled!" : "Auto-Sending paused (Manual approval mode).", "info");
    } catch (err) {
      toast((err as Error).message || "Failed to update auto-send", "error");
    }
  };

  const handleTriggerAutopilotNow = async () => {
    setRunningAutopilot(true);
    try {
      const res = await api.triggerAutopilot();
      setAutopilot(res.state);
      toast(`Autopilot run complete: Drafted ${res.drafted}, Sent ${res.sent}`, "success");
      onRefresh?.();
    } catch (err) {
      toast((err as Error).message || "Autopilot run failed", "error");
    } finally {
      setRunningAutopilot(false);
    }
  };

  const emailJobs = jobs.filter((j) => !!j.contactEmail);
  const draftedJobs = jobs.filter((j) => j.status === "DRAFTED" && !!j.contactEmail);
  const pendingDraftJobs = jobs.filter((j) => j.status === "NEW" && !!j.contactEmail);
  const sentJobs = jobs.filter((j) => j.status === "SENT");
  const repliedJobs = jobs.filter((j) => j.status === "REPLIED");

  const topOpportunities = emailJobs.slice(0, 6);

  const formatAddedDate = (addedAt?: string): string => {
    if (!addedAt) return "";
    const date = new Date(addedAt);
    if (isNaN(date.getTime())) return "";
    const today = new Date();
    if (
      date.getFullYear() === today.getFullYear() &&
      date.getMonth() === today.getMonth() &&
      date.getDate() === today.getDate()
    ) {
      return "Added Today";
    }
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    if (
      date.getFullYear() === yesterday.getFullYear() &&
      date.getMonth() === yesterday.getMonth() &&
      date.getDate() === yesterday.getDate()
    ) {
      return "Added Yesterday";
    }
    return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  };

  // 1-Click Action: Batch Draft all pending with Ollama
  const handleBatchDraft = async () => {
    if (pendingDraftJobs.length === 0) {
      toast("All direct email leads already have drafts generated!", "info");
      return;
    }
    setBatchDrafting(true);
    try {
      await api.draft({
        jobIds: pendingDraftJobs.map((j) => j.id),
        force: true,
      });
      toast(`Started batch Ollama drafting for ${pendingDraftJobs.length} openings!`, "success");
      onRefresh?.();
    } catch (err) {
      toast((err as Error).message || "Batch draft failed", "error");
    } finally {
      setBatchDrafting(false);
    }
  };

  // 1-Click Action: Batch Send ready applications
  const handleBatchSend = async () => {
    if (draftedJobs.length === 0) {
      toast("No drafted applications ready to send. Draft some first!", "info");
      return;
    }
    if (!confirm(`Deliver ${draftedJobs.length} drafted applications via Gmail SMTP with attached CV?`)) {
      return;
    }
    setBatchSending(true);
    try {
      await api.send({
        dryRun: !health?.sendingArmed,
        targets: draftedJobs.map((j) => ({ jobId: j.id, channels: ["email"] })),
      });
      toast(health?.sendingArmed ? `Dispatched ${draftedJobs.length} applications via SMTP!` : "Started dry run dispatch!", "success");
      onRefresh?.();
    } catch (err) {
      toast((err as Error).message || "Batch send failed", "error");
    } finally {
      setBatchSending(false);
    }
  };

  // 1-Click Action: Fetch new email jobs
  const handleFetchLeads = async () => {
    setFetchingLeads(true);
    try {
      const res = await api.fetchSources({ keys: [], emailOnly: true, save: true });
      toast(`Fetched ${res.saved?.added || 0} new recruiter openings!`, "success");
      onRefresh?.();
    } catch (err) {
      toast((err as Error).message || "Failed to fetch leads", "error");
    } finally {
      setFetchingLeads(false);
    }
  };

  // Quick single draft
  const handleQuickDraft = async (e: React.MouseEvent, job: Job) => {
    e.stopPropagation();
    setDraftingOneId(job.id);
    try {
      await api.draftOne(job.id, { force: true });
      toast(`Drafted cover letter for ${job.company} with Ollama!`, "success");
      onRefresh?.();
    } catch (err) {
      toast((err as Error).message || "Drafting failed", "error");
    } finally {
      setDraftingOneId(null);
    }
  };

  const handleCopyEmail = (e: React.MouseEvent, email: string) => {
    e.stopPropagation();
    navigator.clipboard.writeText(email);
    toast(`Copied ${email} to clipboard!`, "success");
  };

  return (
    <div className="space-y-8 animate-fade-in pb-12">
      {/* Autonomous Single-Person Career Co-Pilot Widget */}
      <div className="p-6 sm:p-7 rounded-3xl bg-gradient-to-br from-indigo-950 via-slate-900 to-slate-950 text-white shadow-2xl border border-indigo-500/30 relative overflow-hidden">
        <div className="absolute top-0 right-0 w-80 h-80 bg-indigo-500/15 rounded-full blur-3xl pointer-events-none" />
        <div className="absolute bottom-0 left-1/4 w-72 h-72 bg-purple-500/10 rounded-full blur-3xl pointer-events-none" />

        <div className="relative z-10 flex flex-col lg:flex-row lg:items-center justify-between gap-6">
          {/* Left Column: Status & Pitch */}
          <div className="space-y-2 max-w-2xl">
            <div className="flex items-center gap-2.5 flex-wrap">
              <span className="px-3 py-1 rounded-xl text-xs font-black uppercase tracking-wider bg-indigo-500/30 text-indigo-200 border border-indigo-400/40 flex items-center gap-1.5 shadow-xs">
                <span className={`size-2 rounded-full ${autopilot?.enabled ? "bg-emerald-400 animate-pulse" : "bg-slate-400"}`} />
                <span>🤖 Autopilot Co-Pilot: {autopilot?.enabled ? "Active" : "Paused"}</span>
              </span>
              {autopilot?.lastAction && (
                <span className="text-xs text-slate-300 font-mono">
                  {autopilot.lastAction}
                </span>
              )}
            </div>

            <h2 className="text-xl sm:text-2xl font-black text-white tracking-tight">
              Personal Autonomous Job Hunting Engine
            </h2>
            <p className="text-xs sm:text-sm text-slate-300 leading-relaxed font-medium">
              Continuously discovers matching leads, automatically drafts personalized pitches from your verified CV facts, and applies with safety rate-limiting to safeguard your sender reputation.
            </p>
          </div>

          {/* Right Column: Quota & Action */}
          <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3 shrink-0">
            {/* Daily Send Quota Progress */}
            <div className="bg-white/10 backdrop-blur-md px-4 py-3 rounded-2xl border border-white/15 text-xs space-y-1.5 min-w-[170px]">
              <div className="flex items-center justify-between font-bold">
                <span className="text-slate-300">Daily Quota</span>
                <span className="text-white font-mono">{autopilot?.todaySends ?? 0} / {autopilot?.maxDailySends ?? 15} sent</span>
              </div>
              <div className="w-full h-1.5 bg-white/20 rounded-full overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-emerald-400 to-teal-400 transition-all duration-500"
                  style={{ width: `${Math.min(100, (((autopilot?.todaySends ?? 0) / (autopilot?.maxDailySends ?? 15)) * 100))}%` }}
                />
              </div>
            </div>

            {/* Run Cycle Button */}
            <button
              type="button"
              onClick={handleTriggerAutopilotNow}
              disabled={runningAutopilot}
              className="px-5 py-3 rounded-2xl bg-gradient-to-r from-indigo-500 to-purple-600 hover:from-indigo-400 hover:to-purple-500 text-white text-xs font-black shadow-lg shadow-indigo-500/30 hover:scale-[1.02] active:scale-[0.98] transition-all flex items-center gap-2 cursor-pointer disabled:opacity-50"
            >
              <span className={runningAutopilot ? "animate-spin" : ""}>⚡</span>
              <span>{runningAutopilot ? "Evaluating Leads..." : "Run Autopilot Now"}</span>
            </button>
          </div>
        </div>

        {/* Feature Switches Row */}
        <div className="mt-6 pt-5 border-t border-white/10 grid grid-cols-1 sm:grid-cols-3 gap-3">
          {/* Switch 1: Master Autopilot */}
          <button
            type="button"
            onClick={handleToggleAutopilot}
            className={`p-3.5 rounded-2xl border text-left transition-all cursor-pointer flex items-center justify-between ${
              autopilot?.enabled
                ? "bg-indigo-500/20 border-indigo-400/40 text-white"
                : "bg-white/5 border-white/10 text-slate-400"
            }`}
          >
            <div>
              <div className="font-extrabold text-xs">Autonomous Pipeline</div>
              <div className="text-[11px] text-slate-300 mt-0.5">
                {autopilot?.enabled ? "Background worker active" : "Pipeline paused"}
              </div>
            </div>
            <span className={`size-3 rounded-full ${autopilot?.enabled ? "bg-emerald-400" : "bg-slate-500"}`} />
          </button>

          {/* Switch 2: Auto-Draft */}
          <button
            type="button"
            onClick={handleToggleAutoDraft}
            className={`p-3.5 rounded-2xl border text-left transition-all cursor-pointer flex items-center justify-between ${
              autopilot?.autoDraft
                ? "bg-purple-500/20 border-purple-400/40 text-white"
                : "bg-white/5 border-white/10 text-slate-400"
            }`}
          >
            <div>
              <div className="font-extrabold text-xs">Auto-Draft Matches</div>
              <div className="text-[11px] text-slate-300 mt-0.5">
                Drafts roles with fit score ≥ {autopilot?.minDraftScore ?? 60}%
              </div>
            </div>
            <span className={`size-3 rounded-full ${autopilot?.autoDraft ? "bg-purple-400" : "bg-slate-500"}`} />
          </button>

          {/* Switch 3: Auto-Send Guardrail */}
          <button
            type="button"
            onClick={handleToggleAutoSend}
            className={`p-3.5 rounded-2xl border text-left transition-all cursor-pointer flex items-center justify-between ${
              autopilot?.autoSend
                ? "bg-emerald-500/20 border-emerald-400/40 text-white"
                : "bg-white/5 border-white/10 text-slate-400"
            }`}
          >
            <div>
              <div className="font-extrabold text-xs">Auto-Apply High Fit</div>
              <div className="text-[11px] text-slate-300 mt-0.5">
                {autopilot?.autoSend ? `Sending fit ≥ ${autopilot.minSendScore}%` : "Manual approval required"}
              </div>
            </div>
            <span className={`size-3 rounded-full ${autopilot?.autoSend ? "bg-emerald-400" : "bg-slate-500"}`} />
          </button>
        </div>

        {/* Follow-up Banner inside Co-Pilot Card if due */}
        {followUpsDue > 0 && (
          <div className="mt-4 p-3.5 rounded-2xl bg-amber-500/20 border border-amber-400/30 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span>⏳</span>
              <span className="text-xs font-bold text-amber-200">
                {followUpsDue} applied role(s) awaiting recruiter reply for &gt; 5 days
              </span>
            </div>
            <button
              type="button"
              onClick={() => onNavigate("jobs")}
              className="px-3.5 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-black transition-all cursor-pointer shadow-xs"
            >
              Review Follow-Ups →
            </button>
          </div>
        )}
      </div>

      {/* Visual Product Flow Pipeline Banner - Light Luxury Canvas */}
      <div className="p-6 sm:p-8 rounded-3xl bg-white border border-indigo-100/90 shadow-xl shadow-indigo-100/30 text-slate-900 relative overflow-hidden">
        <div className="absolute top-0 right-0 -mt-16 -mr-16 w-96 h-96 bg-indigo-100/60 rounded-full blur-3xl pointer-events-none" />
        <div className="absolute bottom-0 left-1/3 w-80 h-80 bg-purple-100/50 rounded-full blur-3xl pointer-events-none" />

        <div className="relative z-10 space-y-6">
          {/* Header Row */}
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 mb-1.5 flex-wrap">
                <span className="px-2.5 py-0.5 rounded-md text-[11px] font-extrabold uppercase tracking-wider bg-indigo-50 text-indigo-700 border border-indigo-200">
                  Auto-Apply Pipeline
                </span>
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                  <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  {health?.sendingArmed ? "Live SMTP Armed" : "Dry Run Safe"}
                </span>
              </div>
              <h1 className="text-2xl sm:text-3xl font-black tracking-tight text-slate-900">
                Direct Recruiter Application Engine
              </h1>
              <p className="text-xs sm:text-sm text-slate-600 max-w-2xl mt-1 font-medium">
                From profile setup to direct Gmail delivery with attached PDF CV and local Ollama (<span className="text-indigo-600 font-mono font-bold">{health?.ollama?.model || "llama3.2:latest"}</span>).
              </p>
            </div>

            {/* Quick Action Dock */}
            <div className="flex items-center gap-2.5 flex-wrap shrink-0">
              <button
                type="button"
                onClick={handleBatchDraft}
                disabled={batchDrafting || pendingDraftJobs.length === 0}
                className="px-4 py-2.5 rounded-xl bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 text-white text-xs font-black shadow-lg shadow-purple-500/25 hover:scale-[1.02] active:scale-[0.98] disabled:opacity-50 transition-all flex items-center gap-2 cursor-pointer"
                title="Draft personalized cold emails for all pending recruiter leads"
              >
                <span className={batchDrafting ? "animate-spin" : ""}>⚡</span>
                <span>{batchDrafting ? "Drafting with Ollama..." : `Auto-Draft All (${pendingDraftJobs.length})`}</span>
              </button>

              <button
                type="button"
                onClick={handleBatchSend}
                disabled={batchSending || draftedJobs.length === 0}
                className="px-4 py-2.5 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white text-xs font-black shadow-lg shadow-emerald-500/25 hover:scale-[1.02] active:scale-[0.98] disabled:opacity-50 transition-all flex items-center gap-2 cursor-pointer"
                title="Send all drafted applications via authenticated Gmail SMTP"
              >
                <span className={batchSending ? "animate-pulse" : ""}>🚀</span>
                <span>{batchSending ? "Sending via SMTP..." : `Deliver Drafts (${draftedJobs.length})`}</span>
              </button>
            </div>
          </div>

          {/* Interactive 4-Step Pipeline Flow Ribbon */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-2">
            {/* Step 1: Profile & CV */}
            <div
              onClick={() => onNavigate("profile")}
              className="p-4 rounded-2xl bg-slate-50/80 border border-slate-200/80 hover:border-indigo-400 hover:bg-white hover:shadow-md transition-all cursor-pointer group relative overflow-hidden"
            >
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-black uppercase tracking-wider text-indigo-600">
                  Step 1
                </span>
                <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                  {cv?.hasAttachment ? "CV Attached" : "Setup CV"}
                </span>
              </div>
              <div className="mt-2.5 flex items-center gap-3">
                <div className="size-9 rounded-xl bg-indigo-100 text-indigo-600 flex items-center justify-center text-base group-hover:scale-110 transition-transform">
                  📄
                </div>
                <div className="min-w-0">
                  <h4 className="text-sm font-black text-slate-900 truncate group-hover:text-indigo-600 transition-colors">
                    Profile & CV
                  </h4>
                  <p className="text-xs text-slate-500 truncate">
                    {cv?.resumeLabel || "Full Stack Web Developer"}
                  </p>
                </div>
              </div>
            </div>

            {/* Step 2: Openings */}
            <div
              onClick={() => onNavigate("jobs")}
              className="p-4 rounded-2xl bg-slate-50/80 border border-slate-200/80 hover:border-emerald-400 hover:bg-white hover:shadow-md transition-all cursor-pointer group relative overflow-hidden"
            >
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-black uppercase tracking-wider text-emerald-700">
                  Step 2
                </span>
                <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                  {emailJobs.length} Direct Leads
                </span>
              </div>
              <div className="mt-2.5 flex items-center gap-3">
                <div className="size-9 rounded-xl bg-emerald-100 text-emerald-700 flex items-center justify-center text-base group-hover:scale-110 transition-transform">
                  ✉️
                </div>
                <div className="min-w-0">
                  <h4 className="text-sm font-black text-slate-900 truncate group-hover:text-emerald-700 transition-colors">
                    Source Leads
                  </h4>
                  <p className="text-xs text-slate-500 truncate">
                    Recruiter emails ready
                  </p>
                </div>
              </div>
            </div>

            {/* Step 3: Ollama Drafting */}
            <div
              onClick={() => onNavigate("drafts")}
              className="p-4 rounded-2xl bg-slate-50/80 border border-slate-200/80 hover:border-purple-400 hover:bg-white hover:shadow-md transition-all cursor-pointer group relative overflow-hidden"
            >
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-black uppercase tracking-wider text-purple-700">
                  Step 3
                </span>
                <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-purple-50 text-purple-700 border border-purple-200">
                  {draftedJobs.length} Ready
                </span>
              </div>
              <div className="mt-2.5 flex items-center gap-3">
                <div className="size-9 rounded-xl bg-purple-100 text-purple-700 flex items-center justify-center text-base group-hover:scale-110 transition-transform">
                  ⚡
                </div>
                <div className="min-w-0">
                  <h4 className="text-sm font-black text-slate-900 truncate group-hover:text-purple-700 transition-colors">
                    Ollama Drafts
                  </h4>
                  <p className="text-xs text-slate-500 truncate">
                    {pendingDraftJobs.length} awaiting AI draft
                  </p>
                </div>
              </div>
            </div>

            {/* Step 4: SMTP Send & Inbox */}
            <div
              onClick={() => onNavigate("inbox")}
              className="p-4 rounded-2xl bg-slate-50/80 border border-slate-200/80 hover:border-amber-400 hover:bg-white hover:shadow-md transition-all cursor-pointer group relative overflow-hidden"
            >
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-black uppercase tracking-wider text-amber-700">
                  Step 4
                </span>
                <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200">
                  {sentJobs.length} Sent · {repliedJobs.length} Replies
                </span>
              </div>
              <div className="mt-2.5 flex items-center gap-3">
                <div className="size-9 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center text-base group-hover:scale-110 transition-transform">
                  🚀
                </div>
                <div className="min-w-0">
                  <h4 className="text-sm font-black text-slate-900 truncate group-hover:text-amber-700 transition-colors">
                    Dispatch & Track
                  </h4>
                  <p className="text-xs text-slate-500 truncate">
                    Inbox & replies live
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* KPI Stats Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* KPI 1: Auto-Apply Ready */}
        <div
          onClick={() => onNavigate("jobs")}
          className="p-5 rounded-2xl bg-white border border-slate-200/80 hover:border-emerald-400 shadow-sm hover:shadow-md transition-all cursor-pointer group relative overflow-hidden"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-500">Direct Email Jobs</span>
            <div className="size-10 rounded-xl bg-emerald-100 text-emerald-700 flex items-center justify-center text-base shadow-xs group-hover:scale-110 transition-transform">
              ✉️
            </div>
          </div>
          <div className="text-3xl font-black text-slate-900 mt-2 tracking-tight">
            {emailJobs.length}
          </div>
          <div className="mt-1.5 flex items-center gap-1.5 text-xs text-emerald-600 font-bold">
            <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse" />
            100% Auto-Applicable
          </div>
        </div>

        {/* KPI 2: Drafted by Ollama */}
        <div
          onClick={() => onNavigate("drafts")}
          className="p-5 rounded-2xl bg-white border border-slate-200/80 hover:border-purple-400 shadow-sm hover:shadow-md transition-all cursor-pointer group relative overflow-hidden"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-500">Drafted with AI</span>
            <div className="size-10 rounded-xl bg-purple-100 text-purple-700 flex items-center justify-center text-base shadow-xs group-hover:scale-110 transition-transform">
              ⚡
            </div>
          </div>
          <div className="text-3xl font-black text-slate-900 mt-2 tracking-tight">
            {draftedJobs.length}
          </div>
          <div className="mt-1.5 flex items-center gap-1.5 text-xs text-purple-600 font-bold">
            <span className="size-1.5 rounded-full bg-purple-500" />
            {pendingDraftJobs.length} pending generation
          </div>
        </div>

        {/* KPI 3: Sent Applications */}
        <div
          onClick={() => onNavigate("jobs")}
          className="p-5 rounded-2xl bg-white border border-slate-200/80 hover:border-indigo-400 shadow-sm hover:shadow-md transition-all cursor-pointer group relative overflow-hidden"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-500">Applications Sent</span>
            <div className="size-10 rounded-xl bg-indigo-100 text-indigo-700 flex items-center justify-center text-base shadow-xs group-hover:scale-110 transition-transform">
              🚀
            </div>
          </div>
          <div className="text-3xl font-black text-slate-900 mt-2 tracking-tight">
            {sentJobs.length}
          </div>
          <div className="mt-1.5 flex items-center gap-1.5 text-xs text-indigo-600 font-bold">
            <span className="size-1.5 rounded-full bg-indigo-500" />
            Delivered via Gmail SMTP
          </div>
        </div>

        {/* KPI 4: Recruiter Replies */}
        <div
          onClick={() => onNavigate("inbox")}
          className="p-5 rounded-2xl bg-white border border-slate-200/80 hover:border-amber-400 shadow-sm hover:shadow-md transition-all cursor-pointer group relative overflow-hidden"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-500">Recruiter Replies</span>
            <div className="size-10 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center text-base shadow-xs group-hover:scale-110 transition-transform">
              📬
            </div>
          </div>
          <div className="text-3xl font-black text-slate-900 mt-2 tracking-tight">
            {repliedJobs.length}
          </div>
          <div className="mt-1.5 flex items-center gap-1.5 text-xs text-amber-600 font-bold">
            <span className="size-1.5 rounded-full bg-amber-500 animate-pulse" />
            Responses monitored
          </div>
        </div>
      </div>

      {/* Top Auto-Apply Opportunities Section */}
      <div className="p-6 sm:p-7 rounded-3xl bg-white border border-slate-200/80 shadow-sm space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <span className="text-lg">🎯</span>
              <h2 className="text-lg font-black text-slate-900">
                High-Fit Auto-Apply Openings
              </h2>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Ranked by semantic match against your CV. Take action directly or open to customize.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleFetchLeads}
              disabled={fetchingLeads}
              className="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold border border-slate-200 transition-all flex items-center gap-1.5 cursor-pointer"
            >
              <span className={fetchingLeads ? "animate-spin" : ""}>🔄</span>
              <span>{fetchingLeads ? "Fetching..." : "Fetch New Leads"}</span>
            </button>
            <button
              type="button"
              onClick={() => onNavigate("jobs")}
              className="text-xs font-bold text-indigo-600 hover:text-indigo-700 hover:underline px-2 py-1 cursor-pointer"
            >
              View all {emailJobs.length} leads →
            </button>
          </div>
        </div>

        <div className="space-y-3 pt-2">
          {topOpportunities.map((job) => {
            const score = job.fit?.score || 0;
            const isDraftingThis = draftingOneId === job.id;

            return (
              <div
                key={job.id}
                onClick={() => onSelectJob(job)}
                className="p-5 rounded-2xl border border-slate-200/90 hover:border-indigo-400 bg-white hover:shadow-lg transition-all duration-200 cursor-pointer flex flex-col md:flex-row md:items-center justify-between gap-4 group"
              >
                {/* Job Info Block */}
                <div className="space-y-2 min-w-0 flex-1">
                  <div>
                    <h3 className="text-base font-black text-slate-900 group-hover:text-indigo-600 transition-colors truncate tracking-tight">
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
                      {job.location?.toLowerCase().includes("remote") && (
                        <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-cyan-50 text-cyan-700 border border-cyan-200">
                          Remote
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Metadata Strip */}
                  <div className="flex items-center gap-2.5 flex-wrap pt-0.5">
                    {/* Match Score */}
                    <div className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-xl text-xs font-bold ${
                      score >= 50
                        ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                        : "bg-indigo-50 text-indigo-700 border border-indigo-200"
                    }`}>
                      <span className={`size-1.5 rounded-full ${score >= 50 ? "bg-emerald-500" : "bg-indigo-500"}`} />
                      <span>{score}% Match</span>
                    </div>

                    {/* Email Pill */}
                    {job.contactEmail && (
                      <span
                        onClick={(e) => handleCopyEmail(e, job.contactEmail!)}
                        className="inline-flex items-center gap-1.5 text-xs text-emerald-700 font-mono font-bold bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 rounded-xl hover:bg-emerald-100 hover:border-emerald-300 transition-colors cursor-pointer"
                        title="Click to copy recruiter email"
                      >
                        <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse" />
                        <span>Direct: {job.contactEmail}</span>
                      </span>
                    )}

                    {/* Day Tag */}
                    {job.addedAt && formatAddedDate(job.addedAt) && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-slate-500 font-medium bg-slate-100/90 border border-slate-200 px-2 py-0.5 rounded-xl">
                        <span>📅</span>
                        <span>{formatAddedDate(job.addedAt)}</span>
                      </span>
                    )}
                  </div>
                </div>

                {/* Direct Inline Action Buttons */}
                <div className="flex items-center gap-2.5 shrink-0" onClick={(e) => e.stopPropagation()}>
                  {job.status === "NEW" && (
                    <button
                      type="button"
                      onClick={(e) => handleQuickDraft(e, job)}
                      disabled={isDraftingThis}
                      className="px-4 py-2 rounded-xl bg-gradient-to-r from-violet-600 via-indigo-600 to-purple-600 hover:from-violet-500 hover:to-purple-500 text-white text-xs font-black shadow-md shadow-indigo-500/20 hover:scale-[1.02] active:scale-[0.98] transition-all flex items-center gap-1.5 cursor-pointer"
                    >
                      {isDraftingThis ? (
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
                  )}

                  {job.status === "DRAFTED" && (
                    <div className="flex items-center gap-2">
                      <span className="px-2.5 py-1 rounded-xl text-xs font-bold bg-purple-50 text-purple-700 border border-purple-200">
                        ⚡ Draft Ready
                      </span>
                      <button
                        type="button"
                        onClick={() => onSelectJob(job)}
                        className="px-4 py-2 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white text-xs font-black shadow-md shadow-emerald-600/20 hover:scale-[1.02] active:scale-[0.98] transition-all flex items-center gap-1.5 cursor-pointer"
                      >
                        <span>🚀 Send (SMTP)</span>
                      </button>
                    </div>
                  )}

                  {job.status === "SENT" && (
                    <span className="px-3 py-1.5 rounded-xl text-xs font-black bg-emerald-50 text-emerald-700 border border-emerald-200 flex items-center gap-1.5">
                      <span>✅ Sent via SMTP</span>
                    </span>
                  )}

                  {job.status === "REPLIED" && (
                    <span className="px-3 py-1.5 rounded-xl text-xs font-black bg-amber-50 text-amber-700 border border-amber-200 flex items-center gap-1.5">
                      <span>📬 Replied</span>
                    </span>
                  )}

                  <button
                    type="button"
                    onClick={() => onSelectJob(job)}
                    className="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 hover:text-slate-900 border border-slate-200 text-xs font-bold transition-colors cursor-pointer flex items-center gap-1"
                    title="Open details"
                  >
                    <span>Details</span>
                    <span>→</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

