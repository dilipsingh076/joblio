import { InsightsReport } from "../components/InsightsReport";
import { useState, useEffect, useMemo, useRef } from "react";
import { matchesCompanyServices, rankCompanyJobs } from "@shared/relevance";
import {
  api,
  MAX_DRAFT_BATCH_SIZE,
  matchText,
  normalizeFitScore,
  isGoodMatch,
  isStale,
  GOOD_MATCH,
  STRONG_MATCH,
  type Job,
  type Health,
  type Stats,
  type CvStatus,
  type AutopilotStatus,
  type AutoFetchStatus,
} from "../api";
import type { TabKey } from "../components/Header";
import { useToast } from "../components/Toast";
import { Onboarding } from "../components/Onboarding";
import { WorkPreferences } from "../components/WorkPreferences";
import {
  BulkDraftProgress,
  isDraftableJob,
  useBulkDraft,
} from "../components/BulkDraftControls";
import { Badge, Button, Checkbox, CheckChip, Input, Select, Tabs } from "../primitives";

interface DashboardViewProps {
  jobs: Job[];
  health?: Health;
  stats?: Stats;
  cv?: CvStatus;
  isCompany?: boolean;
  bulkSendRunning?: boolean;
  bulkSendFinishedSeq?: number;
  onOpenBulkSend?: (jobIds: string[]) => void;
  onNavigate: (tab: TabKey) => void;
  onSelectJob: (job: Job, queue?: Job[]) => void;
  onReviewQueue?: (queue: Job[]) => void;
  onOpenNoEmailDrafts?: () => void;
  onRefresh?: () => void;
}

type TriageTab =
  | "fit-to-apply"
  | "email-leads"
  | "direct-apply"
  | "ready-to-send"
  | "sent"
  | "replied"
  | "all";

export function DashboardView({
  jobs,
  health: _health,
  stats: _stats,
  cv,
  isCompany = false,
  bulkSendRunning = false,
  bulkSendFinishedSeq = 0,
  onOpenBulkSend,
  onNavigate,
  onSelectJob,
  onReviewQueue,
  onOpenNoEmailDrafts,
  onRefresh,
}: DashboardViewProps) {
  const { toast } = useToast();

  // Active view tab & filters
  const [activeTab, setActiveTab] = useState<TriageTab>("fit-to-apply");
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState<"fit" | "newest" | "company">("newest");
  const [minFitFilter, setMinFitFilter] = useState<number>(0);
  const [hasEmailOnly, setHasEmailOnly] = useState<boolean>(isCompany);
  const [visibleLimit, setVisibleLimit] = useState<number>(15);

  useEffect(() => {
    setHasEmailOnly(isCompany);
  }, [isCompany]);

  // Loading & action states
  const [fetchingLeads, setFetchingLeads] = useState(false);
  const [draftingOneId, setDraftingOneId] = useState<string | null>(null);
  const [batchDrafting, setBatchDrafting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [redraft, setRedraft] = useState(false);
  const bulkDraft = useBulkDraft(onRefresh);
  const lastBulkSendFinishedRef = useRef(bulkSendFinishedSeq);
  useEffect(() => {
    if (bulkSendFinishedSeq !== lastBulkSendFinishedRef.current) {
      lastBulkSendFinishedRef.current = bulkSendFinishedSeq;
      setSelectedIds(new Set());
    }
  }, [bulkSendFinishedSeq]);

  // Background autopilot / autofetch state
  const [autopilot, setAutopilot] = useState<AutopilotStatus | null>(null);
  const [, setAutoFetch] = useState<AutoFetchStatus | null>(null);

  useEffect(() => {
    if (isCompany) {
      setAutopilot(null);
      setAutoFetch(null);
      return;
    }
    async function loadBackgroundState() {
      try {
        const [ap, af] = await Promise.all([
          api.getAutopilot().catch(() => null),
          api.getAutoFetch().catch(() => null),
        ]);
        if (ap) setAutopilot(ap);
        if (af) setAutoFetch(af);
      } catch {
        // Silently tolerate if offline
      }
    }
    void loadBackgroundState();
  }, [isCompany]);

  // Categorized Jobs
  const allNewJobs = useMemo(() => jobs.filter((j) => j.status === "NEW" && !j.hasDraft), [jobs]);

  // Jobs that fit the CV and still need an application: a good match, somewhere you can work.
  const fitJobsToApply = useMemo(
    () =>
      isCompany
        ? rankCompanyJobs(allNewJobs.filter(matchesCompanyServices))
        : allNewJobs.filter(isGoodMatch).sort((a, b) => (b.fit?.score || 0) - (a.fit?.score || 0)),
    [allNewJobs, isCompany],
  );

  const isNewToday = (job: Job) => !!job.addedAt && Date.now() - Date.parse(job.addedAt) < 24 * 3600_000;
  const newTodayCount = useMemo(() => fitJobsToApply.filter(isNewToday).length, [fitJobsToApply]);

  // Any score, but only jobs you could take: in your field, somewhere you can work, still recent.
  // The full unfiltered list lives on the Find Jobs tab.
  const worthALook = useMemo(
    () =>
      isCompany
        ? allNewJobs.filter(matchesCompanyServices)
        : allNewJobs.filter((j) => !j.fit?.likelyMismatch && j.fit?.location?.ok !== false && !isStale(j)),
    [allNewJobs, isCompany],
  );
  const newEmailJobs = useMemo(() => worthALook.filter((j) => !!j.contactEmail), [worthALook]);
  const newDirectApplyJobs = useMemo(
    () => worthALook.filter((j) => !j.contactEmail && !!j.applyUrl),
    [worthALook],
  );



  const draftedJobs = useMemo(
    () =>
      jobs
        .filter((j) => j.status === "DRAFTED")
        .sort((a, b) => (b.fit?.score || 0) - (a.fit?.score || 0)),
    [jobs],
  );

  const readyDraftedQueue = useMemo(
    () => draftedJobs.filter((j) => Boolean(j.contactEmail) && !j.blockedReason && !j.sentAt),
    [draftedJobs],
  );

  const sentJobs = useMemo(
    () =>
      jobs
        .filter((j) => j.sentAt || j.status === "SENT")
        .sort((a, b) => Date.parse(b.sentAt || b.addedAt || "0") - Date.parse(a.sentAt || a.addedAt || "0")),
    [jobs],
  );

  const repliedJobs = useMemo(
    () =>
      jobs
        .filter((j) => j.status === "REPLIED")
        .sort((a, b) => Date.parse(b.repliedAt || b.addedAt || "0") - Date.parse(a.repliedAt || a.addedAt || "0")),
    [jobs],
  );

  // Filtered list based on active tab & search (before Has email toggle)
  const tabFilteredJobs = useMemo(() => {
    let list: Job[] = [];

    if (activeTab === "fit-to-apply") {
      list = isCompany
        ? fitJobsToApply
        : fitJobsToApply.filter((j) => normalizeFitScore(j.fit?.score) >= minFitFilter);
    } else if (activeTab === "email-leads") {
      list = newEmailJobs;
    } else if (activeTab === "direct-apply") {
      list = newDirectApplyJobs;
    } else if (activeTab === "ready-to-send") {
      list = draftedJobs;
    } else if (activeTab === "sent") {
      list = sentJobs;
    } else if (activeTab === "replied") {
      list = repliedJobs;
    } else if (activeTab === "all") {
      list = jobs;
    }

    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter(
        (j) =>
          j.role.toLowerCase().includes(q) ||
          j.company.toLowerCase().includes(q) ||
          (j.location && j.location.toLowerCase().includes(q)) ||
          (j.contactEmail && j.contactEmail.toLowerCase().includes(q)) ||
          (j.fit?.matched && j.fit.matched.some((m) => m.toLowerCase().includes(q))) ||
          (j.raw && j.raw.toLowerCase().includes(q)) ||
          (j.notes && j.notes.toLowerCase().includes(q)),
      );
    }

    return list.sort((a, b) => {
      if (sortBy === "fit") {
        return (b.fit?.score || 0) - (a.fit?.score || 0);
      }
      if (sortBy === "newest") {
        // Newest day first; within a day, the best match first.
        return (
          (b.addedAt ?? "").slice(0, 10).localeCompare((a.addedAt ?? "").slice(0, 10)) ||
          (b.fit?.score || 0) - (a.fit?.score || 0)
        );
      }
      if (sortBy === "company") {
        return a.company.localeCompare(b.company);
      }
      return 0;
    });
  }, [
    activeTab,
    fitJobsToApply,
    newEmailJobs,
    newDirectApplyJobs,
    draftedJobs,
    sentJobs,
    repliedJobs,
    jobs,
    minFitFilter,
    search,
    sortBy,
  ]);

  const tabEmailCount = useMemo(
    () => tabFilteredJobs.filter((j) => Boolean(j.contactEmail)).length,
    [tabFilteredJobs],
  );

  const displayedJobs = useMemo(
    () =>
      hasEmailOnly && activeTab !== "direct-apply"
        ? tabFilteredJobs.filter((j) => Boolean(j.contactEmail))
        : tabFilteredJobs,
    [tabFilteredJobs, hasEmailOnly, activeTab],
  );

  const shownJobs = useMemo(() => displayedJobs.slice(0, visibleLimit), [displayedJobs, visibleLimit]);
  const shownDraftable = useMemo(() => shownJobs.filter(isDraftableJob), [shownJobs]);
  const draftableWithEmail = useMemo(
    () => displayedJobs.filter((j) => isDraftableJob(j) && Boolean(j.contactEmail)),
    [displayedJobs],
  );
  const selectableShownIds = useMemo(
    () => shownDraftable.slice(0, MAX_DRAFT_BATCH_SIZE).map((j) => j.id),
    [shownDraftable],
  );
  const jobsById = useMemo(() => new Map(jobs.map((j) => [j.id, j])), [jobs]);
  const selectedDraftableIds = useMemo(
    () =>
      [...selectedIds].filter((id) => {
        const job = jobsById.get(id);
        return job !== undefined && isDraftableJob(job);
      }),
    [selectedIds, jobsById],
  );
  const selectedAlreadyDraftedCount = useMemo(
    () =>
      selectedDraftableIds.filter((id) => {
        const job = jobsById.get(id);
        return job !== undefined && (job.hasDraft || job.status === "DRAFTED");
      }).length,
    [selectedDraftableIds, jobsById],
  );
  const selectedSendableIds = useMemo(
    () =>
      [...selectedIds].filter((id) => {
        const job = jobsById.get(id);
        return job !== undefined && job.status === "DRAFTED" && !job.sentAt;
      }),
    [selectedIds, jobsById],
  );
  const allShownSelected =
    selectableShownIds.length > 0 && selectableShownIds.every((id) => selectedIds.has(id));

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllShown = () => {
    if (allShownSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of selectableShownIds) next.delete(id);
        return next;
      });
      return;
    }
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of selectableShownIds) next.add(id);
      return next;
    });
    if (shownDraftable.length > MAX_DRAFT_BATCH_SIZE) {
      toast(`Selected the first ${MAX_DRAFT_BATCH_SIZE} shown jobs (bulk draft limit).`, "info");
    }
  };

  const selectAllWithEmail = () => {
    if (draftableWithEmail.length === 0) {
      toast("No draftable jobs with email in this list.", "info");
      return;
    }
    const next = new Set(draftableWithEmail.slice(0, MAX_DRAFT_BATCH_SIZE).map((j) => j.id));
    setSelectedIds(next);
    if (draftableWithEmail.length > MAX_DRAFT_BATCH_SIZE) {
      toast(`Selected the first ${MAX_DRAFT_BATCH_SIZE} of ${draftableWithEmail.length} jobs with email (bulk draft limit).`, "info");
    }
  };

  const handleBulkDraftSelected = async () => {
    const started = await bulkDraft.startDraft(selectedDraftableIds, { force: redraft });
    if (started) setSelectedIds(new Set());
  };

  // Format added date tag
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

  // 1-Click Action: Fetch Fresh Jobs from Sources
  const handleFetchLeads = async () => {
    setFetchingLeads(true);
    try {
      const { added } = await api.triggerAutoFetch();
      toast(added > 0 ? `${added} new jobs found.` : "No new jobs right now.", "success");
      onRefresh?.();
    } catch (err) {
      toast((err as Error).message || "Failed to fetch leads", "error");
    } finally {
      setFetchingLeads(false);
    }
  };

  // 1-Click Action: Draft Top 5 Fit Jobs
  const handleDraftTopFit = async () => {
    const targets = fitJobsToApply.slice(0, 5);
    if (targets.length === 0) {
      toast("No unapplied fit jobs found to draft!", "info");
      return;
    }
    setBatchDrafting(true);
    try {
      await api.draft({
        jobIds: targets.map((j) => j.id),
        force: true,
      });
      toast(`Started generating AI applications for top ${targets.length} matching jobs!`, "success");
      onRefresh?.();
    } catch (err) {
      toast((err as Error).message || "Drafting failed", "error");
    } finally {
      setBatchDrafting(false);
    }
  };

  // Quick Single Draft
  const handleQuickDraft = async (e: React.MouseEvent, job: Job) => {
    e.stopPropagation();
    setDraftingOneId(job.id);
    try {
      await api.draftOne(job.id, { force: true });
      toast(isCompany ? `Pitch drafted for ${job.company}. It is in Drafts.` : `Generated tailored application for ${job.company} with Ollama!`, "success");
      onRefresh?.();
    } catch (err) {
      toast((err as Error).message || "Draft generation failed", "error");
    } finally {
      setDraftingOneId(null);
    }
  };

  const [deletingId, setDeletingId] = useState<string | null>(null);
  const handleDelete = async (e: React.MouseEvent, job: Job) => {
    e.stopPropagation();
    if (!confirm(`Delete "${job.role}" at ${job.company}? Its draft is deleted too, and the next fetch won't add it back.`)) return;
    setDeletingId(job.id);
    try {
      await api.deleteJob(job.id);
      toast(`Deleted ${job.company}`, "success");
      setSelectedIds((prev) => {
        if (!prev.has(job.id)) return prev;
        const next = new Set(prev);
        next.delete(job.id);
        return next;
      });
      onRefresh?.();
    } catch (err) {
      toast((err as Error).message || "Could not delete", "error");
    } finally {
      setDeletingId(null);
    }
  };

  const handleCopyEmail = (e: React.MouseEvent, email: string) => {
    e.stopPropagation();
    navigator.clipboard.writeText(email);
    toast(`Copied ${email} to clipboard!`, "success");
  };

  const handleMarkApplied = async (e: React.MouseEvent, job: Job) => {
    e.stopPropagation();
    try {
      await api.setStatus(job.id, "SENT");
      toast(`Marked ${job.company} (${job.role}) as Applied!`, "success");
      onRefresh?.();
    } catch (err) {
      toast((err as Error).message || "Failed to update status", "error");
    }
  };

  const handleOpenApplyLink = (e: React.MouseEvent, url: string) => {
    e.stopPropagation();
    window.open(url, "_blank", "noopener,noreferrer");
  };

  // Toggle Background Auto-Fetch / Autopilot
  const handleToggleAutopilot = async () => {
    if (!autopilot) return;
    try {
      const updated = await api.updateAutopilotConfig(
        autopilot.enabled && autopilot.autoDraft ? { autoDraft: false } : { enabled: true, autoDraft: true },
      );
      setAutopilot(updated);
      toast(
        updated.autoDraft
          ? "Letters will be written automatically. Nothing is sent by itself."
          : "Automatic writing is off.",
        "info",
      );
    } catch (err) {
      toast((err as Error).message || "Failed to update autopilot", "error");
    }
  };

  // First run (personal profile): without a CV there is nothing to match, so ask for one before anything else.
  if (!isCompany && cv && cv.count === 0 && !cv.hasText) return <Onboarding onDone={onRefresh} />;

  return (
    <div className="space-y-6 animate-fade-in pb-16 max-w-[1600px] mx-auto">
      {!isCompany && <WorkPreferences compact onSaved={onRefresh} />}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">
            {isCompany ? "Company pipeline" : "Your job search"}
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            {isCompany ? (
              <>
                {jobs.length} tracked {jobs.length === 1 ? "record" : "records"} ·{" "}
                <button type="button" onClick={() => onNavigate("profile")} className="text-indigo-700 hover:underline cursor-pointer">
                  Edit company profile &amp; facts
                </button>
              </>
            ) : (
              <>
                {newTodayCount} new good {newTodayCount === 1 ? "match" : "matches"} in the last day · CV:{" "}
                <button type="button" onClick={() => onNavigate("profile")} className="text-indigo-700 hover:underline cursor-pointer">
                  {cv?.resumeLabel || "none yet"}
                </button>
              </>
            )}
          </p>
        </div>
        {!isCompany && (
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm text-slate-600 cursor-pointer" title="Writes letters for good matches while the app is open. It never sends.">
              <input type="checkbox" checked={!!(autopilot?.enabled && autopilot.autoDraft)} onChange={handleToggleAutopilot} />
              Write letters automatically
            </label>
            <Button
              variant="primary"
              size="md"
              onClick={handleFetchLeads}
              disabled={fetchingLeads}
            >
              {fetchingLeads ? "Fetching…" : "Fetch new jobs"}
            </Button>
            <Button
              variant="outline-clean"
              size="md"
              onClick={handleDraftTopFit}
              disabled={batchDrafting || fitJobsToApply.length === 0}
            >
              {batchDrafting ? "Writing…" : `Write top ${Math.min(5, fitJobsToApply.length)} letters`}
            </Button>
          </div>
        )}
      </div>

      <InsightsReport version={`${sentJobs.length}-${repliedJobs.length}`} />

      {/* ─────────────────────────────────────────────────────────────────────────
          3. JOBS LISTING SECTION: WHERE YOU NEED TO APPLY
          ───────────────────────────────────────────────────────────────────────── */}
      <div className="rounded-3xl bg-white border border-slate-200/90 shadow-sm p-6 sm:p-7 space-y-5">
        {/* Section Header with Tabs & Search */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-2 border-b border-slate-100">
          <div>
            <div className="flex items-center gap-2">
              <span className="text-lg">
                {activeTab === "fit-to-apply" && "🎯"}
                {activeTab === "email-leads" && "✉️"}
                {activeTab === "direct-apply" && "🌐"}
                {activeTab === "ready-to-send" && "⚡"}
                {activeTab === "sent" && "🚀"}
                {activeTab === "replied" && "📬"}
                {activeTab === "all" && "📋"}
              </span>
              <h2 className="text-xl font-black text-slate-900 tracking-tight">
                {activeTab === "fit-to-apply" && (isCompany ? "Jobs matching our services" : "Jobs Where You Need to Apply (Best Fit to CV)")}
                {activeTab === "email-leads" && "Direct Recruiter Email Leads (Cold Outreach)"}
                {activeTab === "direct-apply" && "Direct Apply Opportunities (Website Applications)"}
                {activeTab === "ready-to-send" && "Your drafts"}
                {activeTab === "sent" && "Already Applied Jobs"}
                {activeTab === "replied" && "Recruiter Responses"}
                {activeTab === "all" && "All Tracked Job Leads"}
              </h2>
            </div>
            <p className="text-xs text-slate-500 mt-0.5 font-medium">
              {isCompany
                ? "Matched to the company's services, industry matches first. Click any job for details."
                : "Ranked by compatibility with your CV. Click any job to inspect details or customize your pitch."}
            </p>
          </div>

          {/* View Tab Buttons */}
          <Tabs.List tone="slate-soft">
            <Tabs.Tab
              tone="slate-soft"
              size="sm"
              active={activeTab === "fit-to-apply"}
              onClick={() => setActiveTab("fit-to-apply")}
            >
              🎯 {isCompany ? "Matching" : "Best Fit"} ({fitJobsToApply.length})
            </Tabs.Tab>
            <Tabs.Tab
              tone="emerald-soft"
              size="sm"
              active={activeTab === "email-leads"}
              onClick={() => setActiveTab("email-leads")}
            >
              ✉️ Email ({newEmailJobs.length})
            </Tabs.Tab>
            <Tabs.Tab
              tone="blue-soft"
              size="sm"
              active={activeTab === "direct-apply"}
              onClick={() => {
                setHasEmailOnly(false);
                setActiveTab("direct-apply");
              }}
            >
              🌐 Apply Link ({newDirectApplyJobs.length})
            </Tabs.Tab>
            <Button
              variant="ghost-indigo"
              size="xs-xl"
              onClick={() => onNavigate("jobs")}
              className="transition-all"
              title="Open full database view"
            >
              All jobs →
            </Button>
          </Tabs.List>
        </div>

        {/* Filter / Search Bar */}
        <div className="flex flex-col sm:flex-row items-center justify-between gap-3">
          {/* Live Search */}
          <div className="relative w-full sm:w-80">
            <span className="absolute inset-y-0 left-3 flex items-center text-slate-400 text-sm">
              🔍
            </span>
            <Input
              type="text"
              variant="soft-search"
              size="search-md"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search role, company, skill..."
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                className="absolute inset-y-0 right-2.5 flex items-center text-slate-400 hover:text-slate-600 text-xs cursor-pointer"
              >
                ✕
              </button>
            )}
          </div>

          {/* Quick Controls: Has email, Fit filter & Sort */}
          <div className="flex items-center gap-2.5 w-full sm:w-auto justify-end flex-wrap">
            {activeTab !== "direct-apply" && (
              <CheckChip
                tone="emerald"
                size="compact"
                checked={hasEmailOnly}
                onChange={(e) => setHasEmailOnly(e.target.checked)}
              >
                Has email ({tabEmailCount})
              </CheckChip>
            )}

            {!isCompany && activeTab === "fit-to-apply" && (
              <div className="flex items-center gap-1.5 text-xs text-slate-600 font-bold">
                <span>Min Match:</span>
                <Select
                  variant="soft-plain"
                  size="sm-xl"
                  value={minFitFilter}
                  onChange={(e) => setMinFitFilter(Number(e.target.value))}
                  aria-label="Filter jobs by minimum match percentage"
                >
                  <option value={0}>All good matches (≥60%)</option>
                  <option value={70}>Strong (≥70%)</option>
                  <option value={75}>Best (≥75%)</option>
                </Select>
              </div>
            )}

            <div className="flex items-center gap-1.5 text-xs text-slate-600 font-bold">
              <span>Sort:</span>
              <Select
                variant="soft-plain"
                size="sm-xl"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as "fit" | "newest" | "company")}
                aria-label="Sort jobs by fit score, newest, or company"
              >
                {!isCompany && <option value="fit">Match Fit (High to Low)</option>}
                <option value="newest">Recently Added</option>
                <option value="company">Company Name</option>
              </Select>
            </div>
          </div>
        </div>

        {/* Multi-select Bulk Drafting Bar */}
        {(shownDraftable.length > 0 || selectedDraftableIds.length > 0 || bulkSendRunning) && (
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 rounded-2xl bg-slate-50 border border-slate-200/90 text-xs">
            <div className="flex flex-wrap items-center gap-3">
              {shownDraftable.length > 0 && (
                <Checkbox checked={allShownSelected} onChange={toggleSelectAllShown}>
                  Select all shown (
                  {shownDraftable.length > MAX_DRAFT_BATCH_SIZE
                    ? `first ${MAX_DRAFT_BATCH_SIZE} of ${shownDraftable.length}`
                    : shownDraftable.length}
                  )
                </Checkbox>
              )}
              {draftableWithEmail.length > 0 && (
                <Button
                  variant="soft-emerald-chip"
                  size="none"
                  onClick={selectAllWithEmail}
                  className="px-2.5 py-1 rounded-lg font-bold"
                >
                  Select all with email (
                  {draftableWithEmail.length > MAX_DRAFT_BATCH_SIZE
                    ? `first ${MAX_DRAFT_BATCH_SIZE} of ${draftableWithEmail.length}`
                    : draftableWithEmail.length}
                  )
                </Button>
              )}
              <span className="font-mono font-bold text-slate-600">
                {selectedDraftableIds.length} selected
              </span>
              {selectedDraftableIds.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set())}
                  className="text-slate-500 hover:text-slate-800 font-semibold cursor-pointer"
                >
                  Clear
                </button>
              )}
              {selectedDraftableIds.length > MAX_DRAFT_BATCH_SIZE && (
                <span className="font-bold text-rose-700">
                  Max {MAX_DRAFT_BATCH_SIZE} jobs per bulk draft
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <label
                className="flex items-center gap-1.5 font-semibold text-slate-600 cursor-pointer select-none"
                title="By default, jobs that already have a draft are skipped."
              >
                <Checkbox
                  size="sm"
                  checked={redraft}
                  onChange={(e) => setRedraft(e.target.checked)}
                />
                <span>
                  Redraft
                  {selectedAlreadyDraftedCount > 0 && !redraft
                    ? ` (${selectedAlreadyDraftedCount} already drafted will skip)`
                    : ""}
                </span>
              </label>
              <Button
                variant="primary-fade"
                size="none"
                onClick={() => void handleBulkDraftSelected()}
                disabled={
                  bulkDraft.running ||
                  selectedDraftableIds.length === 0 ||
                  selectedDraftableIds.length > MAX_DRAFT_BATCH_SIZE
                }
                className="px-3.5 py-1.5 rounded-xl text-xs font-black transition-colors"
              >
                Draft selected ({selectedDraftableIds.length})
              </Button>
              {(activeTab === "ready-to-send" || selectedSendableIds.length > 0 || bulkSendRunning) && (
                <Button
                  variant="success-fade"
                  size="none"
                  onClick={() => onOpenBulkSend?.(selectedSendableIds)}
                  disabled={bulkDraft.running || (!bulkSendRunning && selectedSendableIds.length === 0)}
                  title={bulkSendRunning ? "A send batch is already running — click to reopen it" : undefined}
                  className="px-3.5 py-1.5 rounded-xl text-xs font-black transition-colors"
                >
                  Send selected ({selectedSendableIds.length})
                </Button>
              )}
            </div>
          </div>
        )}

        <BulkDraftProgress
          batchState={bulkDraft.batchState}
          jobs={jobs}
          isCompany={isCompany}
          cancelling={bulkDraft.cancelling}
          onCancel={() => void bulkDraft.cancel()}
          onDismiss={bulkDraft.dismiss}
          onReviewQueue={onReviewQueue}
          onOpenNoEmailDrafts={onOpenNoEmailDrafts}
        />

        {/* Empty State */}
        {displayedJobs.length === 0 && (
          <div className="p-12 text-center rounded-2xl border-2 border-dashed border-slate-200 bg-slate-50/50 space-y-3">
            <div className="text-4xl">🔍</div>
            <h3 className="text-base font-black text-slate-800">No matching jobs found</h3>
            <p className="text-xs text-slate-500 max-w-sm mx-auto">
              {search
                ? `No roles match your search term "${search}". Try clearing your query.`
                : "No listings in this category. Click Fetch New Jobs to discover fresh opportunities."}
            </p>
            <div className="pt-2">
              <Button
                variant="primary"
                size="compact"
                onClick={handleFetchLeads}
                disabled={fetchingLeads}
                className="transition-all"
              >
                Fetch New Jobs Now
              </Button>
            </div>
          </div>
        )}

        {/* Job Cards List */}
        <div className="grid gap-2 xl:grid-cols-2">
          {shownJobs.map((job) => {
            const score = normalizeFitScore(job.fit?.score);
            const matchedSkills = job.fit?.matched || [];
            const isDraftingThis = draftingOneId === job.id;
            const draftable = isDraftableJob(job);
            const isSelected = draftable && selectedIds.has(job.id);

            // Fit pill styling based on match score
            const isHighFit = score >= STRONG_MATCH;
            const isMediumFit = score >= GOOD_MATCH;

            // Extract brief excerpt of description for instant context

            return (
              <div
                key={job.id}
                onClick={() => onSelectJob(job)}
                className={`p-5 rounded-2xl border transition-all duration-200 cursor-pointer flex flex-col justify-between gap-4 group ${
                  isSelected
                    ? "border-indigo-500 ring-2 ring-indigo-500/20 bg-indigo-50/40"
                    : "border-slate-200/90 hover:border-indigo-400 bg-white hover:shadow-md"
                }`}
              >
                {/* Left Side: Job Info & Relevance Breakdown */}
                <div className="space-y-2 min-w-0 flex-1">
                  {/* Top line: Role, Company, Location */}
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      {draftable && (
                        <Checkbox
                          checked={isSelected}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => toggleSelect(job.id)}
                          aria-label={`Select ${job.role} at ${job.company}`}
                          className="shrink-0"
                        />
                      )}
                      <h3 className="text-base font-black text-slate-900 group-hover:text-indigo-600 transition-colors truncate tracking-tight">
                        {job.role}
                      </h3>
                      {job.status === "NEW" && isNewToday(job) && (
                        <Badge tone="emerald-solid" size="md-extrabold" className="uppercase tracking-wider">
                          New
                        </Badge>
                      )}
                      {job.location?.toLowerCase().includes("remote") && (
                        <Badge tone="cyan" size="md-extrabold" bordered className="uppercase tracking-wider">
                          Remote
                        </Badge>
                      )}
                    </div>

                    <div className="flex items-center gap-2 text-xs text-slate-600 font-medium mt-0.5 flex-wrap">
                      <span className="font-extrabold text-indigo-600">{job.company}</span>
                      {job.location && (
                        <>
                          <span className="text-slate-300">·</span>
                          <span className="text-slate-500">📍 {job.location}</span>
                        </>
                      )}
                      {job.addedAt && (
                        <>
                          <span className="text-slate-300">·</span>
                          <span className="text-slate-400">{formatAddedDate(job.addedAt)}</span>
                        </>
                      )}
                    </div>
                  </div>


                  {/* Relevance & Contact strip */}
                  <div className="flex items-center gap-2 flex-wrap pt-0.5">
                    {isCompany ? (
                      <>
                        {job.relevance?.services.map((svc) => (
                          <Badge key={svc} tone="sky" size="chip" className="border border-sky-200">
                            {svc}
                          </Badge>
                        ))}
                        {job.relevance?.industries.map((ind) => (
                          <Badge key={ind} tone="emerald" size="chip" bordered>
                            {ind}
                          </Badge>
                        ))}
                      </>
                    ) : (
                      <>
                    {/* Match Score Badge */}
                    <Badge
                      tone={isHighFit ? "emerald" : isMediumFit ? "indigo" : "slate"}
                      size="pill-xl-black"
                      bordered
                      className="inline-flex items-center gap-1.5"
                    >
                      <span
                        className={`size-1.5 rounded-full ${
                          isHighFit ? "bg-emerald-500" : isMediumFit ? "bg-indigo-500" : "bg-slate-400"
                        }`}
                      />
                      <span>{job.fit?.skillsUnknown ? matchText(job.fit) : `${score}% Match`}</span>
                    </Badge>

                    {/* Matched CV Skills Pills */}
                    {matchedSkills.slice(0, 4).map((skill) => (
                      <Badge
                        key={skill}
                        tone="neutral"
                        size="chip"
                        className="border border-slate-200/80"
                      >
                        ✓ {skill}
                      </Badge>
                    ))}

                    {/* Where you can work, and what the CV lacks */}
                    {job.fit?.location && (
                      job.fit.location.ok === true ? (
                        <Badge
                          tone="emerald"
                          size="chip"
                          bordered
                          title="Checked against the country in your preferences"
                        >
                          {job.fit.location.note}
                        </Badge>
                      ) : job.fit.location.ok === false ? (
                        <Badge
                          tone="rose"
                          size="chip"
                          bordered
                          title="Checked against the country in your preferences"
                        >
                          {job.fit.location.note}
                        </Badge>
                      ) : (
                        <Badge
                          tone="amber-deep"
                          size="chip"
                          bordered
                          title="Checked against the country in your preferences"
                        >
                          {job.fit.location.note}
                        </Badge>
                      )
                    )}
                    {!!job.fit?.missing?.length && (
                      <span
                        className="px-2 py-0.5 rounded-lg text-xs font-semibold text-slate-500"
                        title="Skills the listing names that your CV does not"
                      >
                        Not on CV: {job.fit.missing.slice(0, 3).join(", ")}
                      </span>
                    )}
                      </>
                    )}

                    {/* Email availability badge */}
                    {job.contactEmail ? (
                      <Badge
                        tone="emerald"
                        size="chip"
                        bordered
                        onClick={(e) => handleCopyEmail(e, job.contactEmail!)}
                        className="inline-flex items-center gap-1 hover:bg-emerald-100 transition-colors cursor-pointer"
                        title={`Click to copy ${job.contactEmail}`}
                      >
                        <span>✉ Email</span>
                        <span className="font-mono font-semibold truncate max-w-[180px]">{job.contactEmail}</span>
                      </Badge>
                    ) : (
                      <Badge
                        tone="slate"
                        size="chip"
                        bordered
                        className="inline-flex items-center gap-1"
                      >
                        No email
                      </Badge>
                    )}
                  </div>
                </div>

                {/* Right Side: Action Buttons */}
                <div
                  className="flex items-center gap-2 shrink-0 pt-2 lg:pt-0 border-t lg:border-t-0 border-slate-100 flex-wrap"
                  onClick={(e) => e.stopPropagation()}
                >
                  {/* Status: NEW */}
                  {job.status === "NEW" && (
                    <div className="flex items-center gap-2 flex-wrap">
                      {job.contactEmail ? (
                        <Button
                          variant="gradient-purple"
                          size="compact-black"
                          onClick={(e) => handleQuickDraft(e, job)}
                          disabled={isDraftingThis}
                          className="hover:scale-[1.02] active:scale-[0.98] transition-all flex items-center gap-1.5"
                          title="Write an application email from this job's description"
                        >
                          {isDraftingThis ? (
                            <>
                              <svg
                                className="w-3.5 h-3.5 animate-spin"
                                fill="none"
                                viewBox="0 0 24 24"
                                stroke="currentColor"
                              >
                                <path
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  strokeWidth={2}
                                  d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
                                />
                              </svg>
                              <span>{isCompany ? "Drafting…" : "Drafting with AI..."}</span>
                            </>
                          ) : (
                            <>
                              <span className="text-amber-300">✨</span>
                              <span>{isCompany ? "Draft pitch" : "Draft with AI"}</span>
                            </>
                          )}
                        </Button>
                      ) : (
                        <>
                          {job.applyUrl && (
                            <Button
                              variant="gradient-blue"
                              size="sm-tall-black"
                              onClick={(e) => handleOpenApplyLink(e, job.applyUrl!)}
                              className="hover:scale-[1.02] active:scale-[0.98] transition-all flex items-center gap-1.5"
                              title="Open application link in new tab"
                            >
                              <span>🔗 Apply on Site ↗</span>
                            </Button>
                          )}
                          <Button
                            variant="neutral-flat-strong"
                            size="sm-xl"
                            onClick={(e) => handleQuickDraft(e, job)}
                            disabled={isDraftingThis}
                            className="transition-all flex items-center gap-1.5"
                            title={isCompany ? "Draft a company pitch" : "Generate tailored cover letter with AI"}
                          >
                            {isDraftingThis ? (
                              <span className="animate-spin text-xs">⏳</span>
                            ) : (
                              <span className="text-amber-500">✨</span>
                            )}
                            <span>{isDraftingThis ? "Drafting..." : isCompany ? "Draft pitch" : "AI Cover Letter"}</span>
                          </Button>
                          <Button
                            variant="soft-emerald"
                            size="none"
                            onClick={(e) => handleMarkApplied(e, job)}
                            className="px-2.5 py-2 rounded-xl text-xs font-bold transition-all"
                            title="Mark as already applied"
                          >
                            <span>Applied ✓</span>
                          </Button>
                        </>
                      )}
                    </div>
                  )}

                  {/* Status: DRAFTED */}
                  {job.status === "DRAFTED" && (
                    <div className="flex items-center gap-2 flex-wrap">
                      <Badge tone="purple" size="chip-xl" bordered>
                        {job.blockedReason ? "Needs fixing" : "⚡ Draft Ready"}
                      </Badge>
                      {job.contactEmail ? (
                        <Button
                          variant="gradient-emerald"
                          size="compact-black"
                          onClick={() => onSelectJob(job, !job.blockedReason ? readyDraftedQueue : undefined)}
                          className="hover:scale-[1.02] active:scale-[0.98] transition-all flex items-center gap-1.5"
                          title="Read the exact email preview, edit it, then send"
                        >
                          <span>Review &amp; send</span>
                        </Button>
                      ) : (
                        <>
                          <Button
                            variant="dark"
                            size="compact-black"
                            onClick={() => onSelectJob(job)}
                            className="transition-all flex items-center gap-1.5"
                            title="Open the drafted letter to copy, add a recipient email, or mark as applied"
                          >
                            <span>Open draft</span>
                          </Button>
                          {job.applyUrl && (
                            <Button
                              variant="soft-indigo"
                              size="none"
                              onClick={(e) => handleOpenApplyLink(e, job.applyUrl!)}
                              className="px-3 py-2 rounded-xl text-xs font-bold transition-all"
                              title="Open application link in new tab"
                            >
                              <span>Apply on Site ↗</span>
                            </Button>
                          )}
                          <Button
                            variant="soft-emerald"
                            size="none"
                            onClick={(e) => handleMarkApplied(e, job)}
                            className="px-2.5 py-2 rounded-xl text-xs font-bold transition-all"
                            title="Mark as already applied"
                          >
                            <span>Mark Applied ✓</span>
                          </Button>
                        </>
                      )}
                    </div>
                  )}

                  {/* Status: SENT */}
                  {job.status === "SENT" && (
                    <div className="flex items-center gap-2">
                      <Badge tone="emerald" size="status-xl" bordered className="flex items-center gap-1">
                        <span>✅ Applied</span>
                      </Badge>
                      {job.applyUrl && !job.contactEmail && (
                        <button
                          type="button"
                          onClick={(e) => handleOpenApplyLink(e, job.applyUrl!)}
                          className="px-2 py-1 rounded-lg text-xs font-semibold text-slate-500 hover:text-slate-800 transition-colors"
                          title="View job posting"
                        >
                          <span>Site ↗</span>
                        </button>
                      )}
                    </div>
                  )}

                  {/* Status: REPLIED */}
                  {job.status === "REPLIED" && (
                    <Badge tone="amber" size="status-xl" bordered className="flex items-center gap-1">
                      <span>📬 Replied</span>
                    </Badge>
                  )}

                  {/* Inspect Button */}
                  <Button
                    variant="neutral-flat"
                    size="sm-xl"
                    onClick={() => onSelectJob(job)}
                    className="transition-colors flex items-center gap-1"
                    title="View full job details & customize draft"
                  >
                    <span>Inspect</span>
                    <span>→</span>
                  </Button>

                  <Button
                    variant="danger-ghost"
                    size="sm-xl"
                    onClick={(e) => void handleDelete(e, job)}
                    disabled={deletingId === job.id}
                    className="transition-colors"
                    title="Delete this job. It won't come back on the next fetch."
                    aria-label={`Delete ${job.role} at ${job.company}`}
                  >
                    {deletingId === job.id ? "Deleting…" : "Delete"}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>

        {/* Load More Pagination */}
        {displayedJobs.length > visibleLimit && (
          <div className="pt-4 text-center border-t border-slate-100">
            <Button
              variant="neutral-flat"
              size="wide-tall-black"
              onClick={() => setVisibleLimit((prev) => prev + 20)}
              className="transition-all"
            >
              Show More Jobs ({displayedJobs.length - visibleLimit} remaining) ↓
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
