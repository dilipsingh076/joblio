import React, { useState, useMemo, useEffect } from "react";
import { api, type Job, type Health, type AutoFetchStatus } from "../api";
import { useToast } from "../components/Toast";

interface JobsViewProps {
  jobs: Job[];
  health?: Health;
  onSelectJob: (job: Job) => void;
  onRefresh: () => void;
}

interface DayGroup {
  dateKey: string;
  title: string;
  jobs: Job[];
  emailCount: number;
  draftedCount: number;
  avgScore: number;
}

export function JobsView({ jobs, health: _health, onSelectJob, onRefresh }: JobsViewProps) {
  const { toast } = useToast();
  const [viewMode, setViewMode] = useState<"day-wise" | "flat">("day-wise");
  const [filter, setFilter] = useState<"auto-apply" | "all" | "drafted" | "sent" | "high-fit">("auto-apply");
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState<"newest" | "score" | "company" | "role" | "status">("newest");
  const [fetching, setFetching] = useState(false);
  const [draftingId, setDraftingId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkActing, setBulkActing] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [collapsedDays, setCollapsedDays] = useState<Set<string>>(new Set());

  // Auto-Fetch background engine state
  const [autoFetch, setAutoFetch] = useState<AutoFetchStatus | null>(null);
  const [syncingAutoFetch, setSyncingAutoFetch] = useState(false);

  // Load auto-fetch status
  const loadAutoFetchStatus = async () => {
    try {
      const status = await api.getAutoFetch();
      setAutoFetch(status);
    } catch {
      // Backend auto-fetch endpoint optional
    }
  };

  useEffect(() => {
    void loadAutoFetchStatus();
  }, []);

  // Counts for each filter tab
  const emailJobsCount = useMemo(() => jobs.filter((j) => !!j.contactEmail).length, [jobs]);
  const draftedJobsCount = useMemo(() => jobs.filter((j) => j.status === "DRAFTED").length, [jobs]);
  const sentJobsCount = useMemo(() => jobs.filter((j) => j.status === "SENT").length, [jobs]);
  const highFitCount = useMemo(() => jobs.filter((j) => (j.fit?.score || 0) >= 40).length, [jobs]);

  // Filtered & Sorted jobs
  const processed = useMemo(() => {
    const list = jobs.filter((job) => {
      if (filter === "auto-apply" && !job.contactEmail) return false;
      if (filter === "drafted" && job.status !== "DRAFTED") return false;
      if (filter === "sent" && job.status !== "SENT") return false;
      if (filter === "high-fit" && (job.fit?.score || 0) < 40) return false;

      if (!search.trim()) return true;
      const q = search.toLowerCase();
      return (
        job.role.toLowerCase().includes(q) ||
        job.company.toLowerCase().includes(q) ||
        (job.contactEmail && job.contactEmail.toLowerCase().includes(q)) ||
        (job.location && job.location.toLowerCase().includes(q)) ||
        (job.notes && job.notes.toLowerCase().includes(q))
      );
    });

    return list.sort((a, b) => {
      if (sortBy === "newest") {
        const timeA = a.addedAt ? Date.parse(a.addedAt) : 0;
        const timeB = b.addedAt ? Date.parse(b.addedAt) : 0;
        return timeB - timeA;
      }
      if (sortBy === "score") return (b.fit?.score || 0) - (a.fit?.score || 0);
      if (sortBy === "company") return a.company.localeCompare(b.company);
      if (sortBy === "role") return a.role.localeCompare(b.role);
      if (sortBy === "status") return a.status.localeCompare(b.status);
      return 0;
    });
  }, [jobs, filter, search, sortBy]);

  // Format a date key into user-friendly title
  const formatDayTitle = (dateKey: string): string => {
    if (!dateKey || dateKey === "unknown") return "Previously Imported";
    const [yearStr, monthStr, dayStr] = dateKey.split("-");
    if (!yearStr || !monthStr || !dayStr) return dateKey;

    const date = new Date(Number(yearStr), Number(monthStr) - 1, Number(dayStr));
    const today = new Date();
    const isToday =
      date.getFullYear() === today.getFullYear() &&
      date.getMonth() === today.getMonth() &&
      date.getDate() === today.getDate();

    if (isToday) return "Today's Leads";

    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const isYesterday =
      date.getFullYear() === yesterday.getFullYear() &&
      date.getMonth() === yesterday.getMonth() &&
      date.getDate() === yesterday.getDate();

    if (isYesterday) return "Yesterday's Leads";

    return date.toLocaleDateString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: date.getFullYear() !== today.getFullYear() ? "numeric" : undefined,
    });
  };

  // Group processed jobs by day (YYYY-MM-DD)
  const dayGroups = useMemo<DayGroup[]>(() => {
    const groupsMap = new Map<string, Job[]>();

    for (const job of processed) {
      let key = "unknown";
      if (job.addedAt) {
        const d = new Date(job.addedAt);
        if (!isNaN(d.getTime())) {
          key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        }
      }
      if (!groupsMap.has(key)) groupsMap.set(key, []);
      groupsMap.get(key)!.push(job);
    }

    const sortedKeys = Array.from(groupsMap.keys()).sort().reverse();
    return sortedKeys.map((key) => {
      const dayJobs = groupsMap.get(key)!;
      const emailCount = dayJobs.filter((j) => !!j.contactEmail).length;
      const draftedCount = dayJobs.filter((j) => j.status === "DRAFTED").length;
      const avgScore =
        dayJobs.length > 0
          ? Math.round(dayJobs.reduce((acc, j) => acc + (j.fit?.score || 0), 0) / dayJobs.length)
          : 0;

      return {
        dateKey: key,
        title: formatDayTitle(key),
        jobs: dayJobs,
        emailCount,
        draftedCount,
        avgScore,
      };
    });
  }, [processed]);

  // Reset to page 1 on filter or search change
  useEffect(() => {
    setPage(1);
  }, [filter, search, sortBy, pageSize]);

  const totalPages = Math.max(1, Math.ceil(processed.length / pageSize));
  const paginatedJobs = useMemo(() => {
    const start = (page - 1) * pageSize;
    return processed.slice(start, start + pageSize);
  }, [processed, page, pageSize]);

  // Fetch manually
  const handleFetchEmailJobs = async () => {
    setFetching(true);
    try {
      const res = await api.fetchSources({ keys: [], emailOnly: true, save: true });
      toast(`Fetched ${res.saved?.added || 0} new auto-applicable email jobs!`, "success");
      onRefresh();
      void loadAutoFetchStatus();
    } catch (err) {
      toast((err as Error).message || "Fetch failed", "error");
    } finally {
      setFetching(false);
    }
  };

  // Trigger background auto-fetch cycle immediately
  const handleTriggerAutoFetch = async () => {
    setSyncingAutoFetch(true);
    try {
      const res = await api.triggerAutoFetch();
      toast(`Auto-Fetch scan complete: ${res.added} new openings added!`, "success");
      onRefresh();
      setAutoFetch(res.state);
    } catch (err) {
      toast((err as Error).message || "Auto-fetch cycle failed", "error");
    } finally {
      setSyncingAutoFetch(false);
    }
  };

  const handleQuickDraft = async (e: React.MouseEvent, job: Job) => {
    e.stopPropagation();
    setDraftingId(job.id);
    try {
      await api.draftOne(job.id, { force: true });
      toast(`Drafted application for ${job.company}!`, "success");
      onRefresh();
    } catch (err) {
      toast((err as Error).message || "Drafting failed", "error");
    } finally {
      setDraftingId(null);
    }
  };

  const handleCopyEmail = (e: React.MouseEvent, email: string) => {
    e.stopPropagation();
    navigator.clipboard.writeText(email);
    toast(`Copied ${email} to clipboard!`, "success");
  };

  // Selection toggle
  const toggleSelect = (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllShown = () => {
    if (selectedIds.size === processed.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(processed.map((j) => j.id)));
    }
  };

  const toggleSelectDay = (dayJobs: Job[]) => {
    const allSelected = dayJobs.every((j) => selectedIds.has(j.id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const j of dayJobs) {
        if (allSelected) next.delete(j.id);
        else next.add(j.id);
      }
      return next;
    });
  };

  const toggleCollapseDay = (dateKey: string) => {
    setCollapsedDays((prev) => {
      const next = new Set(prev);
      if (next.has(dateKey)) next.delete(dateKey);
      else next.add(dateKey);
      return next;
    });
  };

  // Bulk actions
  const handleBulkDraft = async () => {
    if (selectedIds.size === 0) return;
    setBulkActing(true);
    try {
      await api.draft({ jobIds: Array.from(selectedIds), force: true });
      toast(`Started batch drafting for ${selectedIds.size} jobs!`, "success");
      setSelectedIds(new Set());
      onRefresh();
    } catch (err) {
      toast((err as Error).message || "Bulk drafting failed", "error");
    } finally {
      setBulkActing(false);
    }
  };

  const handleBulkMarkSent = async () => {
    if (selectedIds.size === 0) return;
    setBulkActing(true);
    try {
      await Promise.all(Array.from(selectedIds).map((id) => api.setStatus(id, "SENT")));
      toast(`Marked ${selectedIds.size} jobs as SENT!`, "success");
      setSelectedIds(new Set());
      onRefresh();
    } catch (err) {
      toast((err as Error).message || "Bulk status update failed", "error");
    } finally {
      setBulkActing(false);
    }
  };

  // Render a single Job Card with high visual hierarchy
  const renderJobCard = (job: Job) => {
    const isDraftingThis = draftingId === job.id;
    const isSelected = selectedIds.has(job.id);
    const score = job.fit?.score || 0;

    const avatarGradients = [
      "from-indigo-500 via-violet-600 to-purple-600",
      "from-emerald-500 via-teal-600 to-cyan-600",
      "from-violet-500 via-fuchsia-600 to-pink-600",
      "from-amber-500 via-orange-600 to-red-600",
      "from-blue-500 via-indigo-600 to-violet-600",
      "from-rose-500 via-pink-600 to-purple-600",
    ];
    const gradientIndex =
      Math.abs((job.company || "Direct").split("").reduce((acc, c) => acc + c.charCodeAt(0), 0)) %
      avatarGradients.length;
    const avatarBg = avatarGradients[gradientIndex];
    const companyInitials = (job.company || "Job")
      .split(" ")
      .map((w) => w[0])
      .filter(Boolean)
      .slice(0, 2)
      .join("")
      .toUpperCase();

    return (
      <div
        key={job.id}
        onClick={() => onSelectJob(job)}
        className={`group p-4.5 sm:p-5 rounded-2xl border transition-all cursor-pointer flex flex-col lg:flex-row lg:items-center justify-between gap-4 ${
          isSelected
            ? "bg-indigo-50/70 border-indigo-400 shadow-md ring-1 ring-indigo-300"
            : "bg-white border-slate-200/90 hover:border-indigo-400 hover:shadow-lg hover:-translate-y-0.5"
        }`}
      >
        {/* Left: Checkbox + Avatar + Role & Core Details */}
        <div className="flex items-start gap-3.5 sm:gap-4 min-w-0 flex-1">
          {/* Select Checkbox */}
          <div onClick={(e) => toggleSelect(e, job.id)} className="pt-1.5 shrink-0">
            <input
              type="checkbox"
              checked={isSelected}
              readOnly
              className="size-4 rounded text-indigo-600 focus:ring-indigo-500 cursor-pointer border-slate-300 bg-white"
            />
          </div>

          {/* Company Monogram Avatar */}
          <div
            className={`size-11 sm:size-12 shrink-0 rounded-2xl bg-gradient-to-tr ${avatarBg} flex items-center justify-center font-black text-xs sm:text-sm text-white shadow-sm ring-2 ring-white group-hover:scale-105 transition-transform`}
          >
            {companyInitials || "JO"}
          </div>

          <div className="space-y-1.5 min-w-0 flex-1">
            {/* Primary Row: Job Role Title & Mobile Status */}
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-base sm:text-lg font-black text-slate-900 group-hover:text-indigo-600 transition-colors tracking-tight leading-snug line-clamp-1">
                  {job.role}
                </h3>
                {/* Company Name & Location Subtitle */}
                <div className="flex items-center gap-2 text-xs text-slate-600 font-medium mt-0.5 flex-wrap">
                  <span className="font-extrabold text-indigo-600 tracking-tight">{job.company}</span>
                  {job.location && (
                    <>
                      <span className="text-slate-300">·</span>
                      <span className="text-slate-500 flex items-center gap-1">📍 {job.location}</span>
                    </>
                  )}
                  {job.location?.toLowerCase().includes("remote") && (
                    <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-cyan-50 text-cyan-700 border border-cyan-200">
                      Remote
                    </span>
                  )}
                </div>
              </div>

              {/* Status Tag (mobile view) */}
              <span
                className={`shrink-0 lg:hidden px-2.5 py-1 rounded-lg text-[10px] font-black uppercase tracking-wider ${
                  job.status === "DRAFTED"
                    ? "bg-purple-50 text-purple-700 border border-purple-200"
                    : job.status === "SENT"
                    ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                    : job.status === "REPLIED"
                    ? "bg-amber-50 text-amber-700 border border-amber-200"
                    : job.status === "REJECTED"
                    ? "bg-rose-50 text-rose-700 border border-rose-200"
                    : "bg-slate-100 text-slate-600 border border-slate-200"
                }`}
              >
                {job.status === "DRAFTED" ? "⚡ Draft Ready" : job.status}
              </span>
            </div>

            {/* Metadata Strip: Match Score + Email/Portal Route */}
            <div className="flex items-center gap-2 flex-wrap pt-0.5">
              {/* Match Score Badge */}
              <div
                className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-xl text-xs font-bold ${
                  score >= 50
                    ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                    : score >= 40
                    ? "bg-indigo-50 text-indigo-700 border border-indigo-200"
                    : "bg-slate-100 text-slate-600 border border-slate-200"
                }`}
              >
                <span
                  className={`size-1.5 rounded-full ${
                    score >= 50 ? "bg-emerald-500" : score >= 40 ? "bg-indigo-500" : "bg-slate-400"
                  }`}
                />
                <span>{score}% Match</span>
              </div>

              {/* Application Route Pill */}
              {job.contactEmail ? (
                <div
                  onClick={(e) => handleCopyEmail(e, job.contactEmail!)}
                  className="inline-flex items-center gap-1.5 px-3 py-0.5 rounded-xl text-xs font-mono font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 hover:border-emerald-300 transition-all cursor-pointer"
                  title="Direct Recruiter Email: Click to copy"
                >
                  <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  <span>Direct: {job.contactEmail}</span>
                  <svg className="w-3 h-3 opacity-60 group-hover:opacity-100" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                  </svg>
                </div>
              ) : (
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-xl text-xs text-slate-500 bg-slate-100 border border-slate-200">
                  🌐 External Portal
                </span>
              )}

              {/* Ingestion Source */}
              {job.source && (
                <span className="text-[10px] text-slate-500 font-mono">
                  via {job.source === "hn" || job.source === "hn-who-is-hiring" ? "Hacker News" : job.source}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Right: Status Pill & Action Buttons */}
        <div className="flex items-center justify-between lg:justify-end gap-3 shrink-0 pt-2 lg:pt-0 border-t lg:border-t-0 border-slate-100">
          {/* Desktop Status Tag */}
          <span
            className={`hidden lg:inline-flex px-3 py-1 rounded-xl text-[11px] font-black uppercase tracking-wider ${
              job.status === "DRAFTED"
                ? "bg-purple-50 text-purple-700 border border-purple-200"
                : job.status === "SENT"
                ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                : job.status === "REPLIED"
                ? "bg-amber-50 text-amber-700 border border-amber-200"
                : job.status === "REJECTED"
                ? "bg-rose-50 text-rose-700 border border-rose-200"
                : "bg-slate-100 text-slate-600 border border-slate-200"
            }`}
          >
            {job.status === "DRAFTED" ? "⚡ Draft Ready" : job.status}
          </span>

          {/* Primary Action Button (State Aware) */}
          <div className="flex items-center gap-2">
            {job.status === "NEW" && (
              <button
                type="button"
                onClick={(e) => handleQuickDraft(e, job)}
                disabled={isDraftingThis}
                className="px-4 py-2 rounded-xl bg-gradient-to-r from-violet-600 via-indigo-600 to-purple-600 hover:from-violet-500 hover:to-purple-500 text-white text-xs font-black shadow-md shadow-indigo-500/20 hover:scale-[1.02] active:scale-[0.98] disabled:opacity-50 transition-all flex items-center gap-1.5 cursor-pointer"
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
              <button
                type="button"
                onClick={() => onSelectJob(job)}
                className="px-4 py-2 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white text-xs font-black shadow-md shadow-emerald-500/20 hover:scale-[1.02] active:scale-[0.98] transition-all flex items-center gap-1.5 cursor-pointer"
              >
                <span>🚀 Review & Send</span>
              </button>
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

            {job.status === "REJECTED" && (
              <span className="px-3 py-1.5 rounded-xl text-xs font-bold bg-rose-50 text-rose-700 border border-rose-200 flex items-center gap-1.5">
                <span>❌ Closed</span>
              </span>
            )}

            {/* Secondary Details Button */}
            <button
              type="button"
              onClick={() => onSelectJob(job)}
              className="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 hover:text-slate-900 text-xs font-bold transition-all border border-slate-200 flex items-center gap-1 cursor-pointer"
              title="Open full application details"
            >
              <span>Details</span>
              <span className="text-[10px]">→</span>
            </button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-6 animate-fade-in relative pb-16">
      {/* Top Banner with Auto-Fetch Engine Live Status */}
      <div className="p-6 rounded-3xl bg-white border border-slate-200/80 shadow-sm space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5 flex-wrap">
              <span className="text-xl">🎯</span>
              <h1 className="text-2xl font-black text-slate-900 tracking-tight">
                Auto-Apply Jobs Hub
              </h1>
              <span className="px-3 py-0.5 rounded-full text-xs font-extrabold bg-emerald-50 text-emerald-700 border border-emerald-200">
                {emailJobsCount} with Direct Recruiter Email
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-1">
              Automated background lead ingestion with day-wise tracking and 1-click SMTP application delivery.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleFetchEmailJobs}
              disabled={fetching}
              className="px-4 py-2.5 rounded-2xl bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 text-xs font-black transition-all flex items-center gap-2 cursor-pointer disabled:opacity-50"
            >
              <svg className={`w-4 h-4 ${fetching ? "animate-spin" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
              <span>{fetching ? "Scanning..." : "Manual Fetch"}</span>
            </button>
          </div>
        </div>

        {/* Regular Auto-Fetch Background Engine Bar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 px-4.5 rounded-2xl bg-gradient-to-r from-emerald-50/90 via-teal-50/60 to-indigo-50/50 border border-emerald-200/90 text-xs">
          <div className="flex items-center gap-3">
            <span className="relative flex h-2.5 w-2.5 shrink-0">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-500" />
            </span>
            <div>
              <span className="font-black text-emerald-950">
                Automatic Lead Ingestion: Active
              </span>
              <span className="text-emerald-800 ml-2 font-medium">
                (Runs every {autoFetch?.intervalHours ?? 4} hours automatically)
              </span>
              {autoFetch?.lastRunAt && (
                <div className="text-[11px] text-emerald-700 mt-0.5">
                  Last cycle: {new Date(autoFetch.lastRunAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · Added {autoFetch.lastAdded} leads ({autoFetch.totalRuns} cycles completed)
                </div>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={handleTriggerAutoFetch}
            disabled={syncingAutoFetch || autoFetch?.running}
            className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xs shadow-md shadow-emerald-500/20 hover:scale-[1.02] active:scale-[0.98] transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 shrink-0"
          >
            <svg className={`w-3.5 h-3.5 ${syncingAutoFetch ? "animate-spin" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
            <span>{syncingAutoFetch ? "Ingesting..." : "⚡ Run Auto-Fetch Now"}</span>
          </button>
        </div>
      </div>

      {/* Filter Tabs, Search Bar, Day-Wise Toggle, and Sort Controls */}
      <div className="flex flex-col lg:flex-row items-stretch lg:items-center justify-between gap-4">
        {/* Filter Pills */}
        <div className="flex items-center gap-1.5 p-1.5 rounded-2xl bg-slate-100/90 border border-slate-200/80 shadow-xs backdrop-blur-md overflow-x-auto">
          <button
            type="button"
            onClick={() => setFilter("auto-apply")}
            className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all shrink-0 flex items-center gap-1.5 cursor-pointer ${
              filter === "auto-apply"
                ? "bg-white text-slate-900 shadow-sm font-black"
                : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
            }`}
          >
            <span>🎯 100% Auto-Apply</span>
            <span
              className={`px-1.5 py-0.2 rounded-full text-[10px] font-extrabold ${
                filter === "auto-apply"
                  ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                  : "bg-slate-200/80 text-slate-700"
              }`}
            >
              {emailJobsCount}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setFilter("all")}
            className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all shrink-0 flex items-center gap-1.5 cursor-pointer ${
              filter === "all"
                ? "bg-white text-slate-900 shadow-sm font-black"
                : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
            }`}
          >
            <span>All Openings</span>
            <span className="text-[10px] opacity-75 font-mono">({jobs.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setFilter("drafted")}
            className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all shrink-0 flex items-center gap-1.5 cursor-pointer ${
              filter === "drafted"
                ? "bg-white text-slate-900 shadow-sm font-black"
                : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
            }`}
          >
            <span>Drafted</span>
            <span
              className={`px-1.5 py-0.2 rounded-full text-[10px] font-extrabold ${
                filter === "drafted"
                  ? "bg-purple-50 text-purple-700 border border-purple-200"
                  : "bg-slate-200/80 text-slate-700"
              }`}
            >
              {draftedJobsCount}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setFilter("sent")}
            className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all shrink-0 flex items-center gap-1.5 cursor-pointer ${
              filter === "sent"
                ? "bg-white text-slate-900 shadow-sm font-black"
                : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
            }`}
          >
            <span>Sent</span>
            <span
              className={`px-1.5 py-0.2 rounded-full text-[10px] font-extrabold ${
                filter === "sent"
                  ? "bg-indigo-50 text-indigo-700 border border-indigo-200"
                  : "bg-slate-200/80 text-slate-700"
              }`}
            >
              {sentJobsCount}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setFilter("high-fit")}
            className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all shrink-0 flex items-center gap-1.5 cursor-pointer ${
              filter === "high-fit"
                ? "bg-white text-slate-900 shadow-sm font-black"
                : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
            }`}
          >
            <span>High Fit (40%+)</span>
            <span
              className={`px-1.5 py-0.2 rounded-full text-[10px] font-extrabold ${
                filter === "high-fit"
                  ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                  : "bg-slate-200/80 text-slate-700"
              }`}
            >
              {highFitCount}
            </span>
          </button>
        </div>

        {/* View Mode Toggle + Search & Sort Controls */}
        <div className="flex flex-wrap items-center gap-2.5 w-full lg:w-auto">
          {/* Day-Wise vs Flat View Switcher */}
          <div className="flex items-center p-1 rounded-xl bg-slate-100 border border-slate-200 text-xs font-bold shrink-0">
            <button
              type="button"
              onClick={() => setViewMode("day-wise")}
              className={`px-3 py-1.5 rounded-lg transition-all flex items-center gap-1.5 cursor-pointer ${
                viewMode === "day-wise"
                  ? "bg-white text-indigo-700 shadow-xs font-black"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <span>📅 Day-Wise</span>
              <span className="text-[10px] opacity-75 font-mono">({dayGroups.length}d)</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode("flat")}
              className={`px-3 py-1.5 rounded-lg transition-all flex items-center gap-1 cursor-pointer ${
                viewMode === "flat"
                  ? "bg-white text-indigo-700 shadow-xs font-black"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <span>📋 Flat List</span>
            </button>
          </div>

          {/* Sort Selector */}
          <div className="relative shrink-0">
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as any)}
              className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white text-slate-900 text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-indigo-500 cursor-pointer shadow-xs"
            >
              <option value="newest">Sort: Discovery Date (Newest)</option>
              <option value="score">Sort: Match Score (Highest)</option>
              <option value="company">Sort: Company (A-Z)</option>
              <option value="role">Sort: Role (A-Z)</option>
              <option value="status">Sort: Status</option>
            </select>
          </div>

          {/* Search Input */}
          <div className="relative flex-1 sm:w-64">
            <input
              type="text"
              placeholder="Search role, company..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full pl-9 pr-4 py-2 rounded-xl border border-slate-200 bg-white text-slate-900 text-xs placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500 shadow-xs"
            />
            <svg
              className="w-4 h-4 text-slate-400 absolute left-3 top-2.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
              />
            </svg>
          </div>
        </div>
      </div>

      {/* Select All Toggle Strip */}
      {processed.length > 0 && (
        <div className="flex items-center justify-between text-xs text-slate-500 px-1">
          <button
            type="button"
            onClick={selectAllShown}
            className="flex items-center gap-2 font-semibold hover:text-slate-900 transition-colors cursor-pointer"
          >
            <input
              type="checkbox"
              readOnly
              checked={selectedIds.size > 0 && selectedIds.size === processed.length}
              className="rounded text-indigo-600 focus:ring-indigo-500 cursor-pointer"
            />
            <span>
              {selectedIds.size === processed.length ? "Deselect all" : `Select all ${processed.length} shown`}
            </span>
          </button>
          <span className="font-mono text-[11px] text-slate-500">
            Showing {processed.length} openings {viewMode === "day-wise" && `across ${dayGroups.length} discovery days`}
          </span>
        </div>
      )}

      {/* Main Openings Content */}
      {processed.length === 0 ? (
        <div className="p-12 text-center rounded-3xl bg-white border border-slate-200 space-y-4 shadow-sm">
          <div className="size-14 rounded-2xl bg-indigo-50 text-indigo-600 border border-indigo-100 mx-auto flex items-center justify-center text-xl shadow-xs">
            🔍
          </div>
          <h3 className="font-black text-slate-900 text-lg tracking-tight">No openings match your filter criteria</h3>
          <p className="text-xs text-slate-500 max-w-sm mx-auto">
            Try switching to "100% Auto-Apply" or "All Openings", clearing search terms, or triggering an auto-fetch scan.
          </p>
          <button
            type="button"
            onClick={handleTriggerAutoFetch}
            disabled={syncingAutoFetch}
            className="px-5 py-2.5 rounded-2xl bg-gradient-to-r from-indigo-600 to-violet-600 hover:from-indigo-500 hover:to-violet-500 text-white text-xs font-extrabold shadow-md shadow-indigo-500/20 transition-all inline-flex items-center gap-2 cursor-pointer"
          >
            ⚡ Scan for New Openings
          </button>
        </div>
      ) : viewMode === "day-wise" ? (
        /* Day-Wise Grouped View */
        <div className="space-y-6">
          {dayGroups.map((day) => {
            const isCollapsed = collapsedDays.has(day.dateKey);
            const daySelectedCount = day.jobs.filter((j) => selectedIds.has(j.id)).length;
            const isDayAllSelected = daySelectedCount === day.jobs.length && day.jobs.length > 0;

            return (
              <div key={day.dateKey} className="space-y-3.5">
                {/* Day Header Bar */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 px-5 rounded-2xl bg-gradient-to-r from-slate-50 via-indigo-50/30 to-purple-50/20 border border-slate-200/90 shadow-xs">
                  <div className="flex items-center gap-3">
                    <span className="text-lg">📅</span>
                    <div>
                      <div className="flex items-center gap-2.5 flex-wrap">
                        <h2 className="text-sm sm:text-base font-black text-slate-900 tracking-tight">
                          {day.title}
                        </h2>
                        {day.dateKey !== "unknown" && (
                          <span className="px-2 py-0.5 rounded-md bg-white border border-slate-200 text-[10px] font-mono text-slate-500">
                            {day.dateKey}
                          </span>
                        )}
                        <span className="px-2.5 py-0.5 rounded-full text-xs font-extrabold bg-indigo-100 text-indigo-800">
                          {day.jobs.length} leads
                        </span>
                      </div>
                      <div className="flex items-center gap-2 text-[11px] text-slate-500 font-medium mt-0.5">
                        <span className="text-emerald-700 font-bold">✉️ {day.emailCount} Direct Recruiter Emails</span>
                        <span>·</span>
                        <span>Avg Fit: {day.avgScore}%</span>
                        {day.draftedCount > 0 && (
                          <>
                            <span>·</span>
                            <span className="text-purple-700 font-bold">⚡ {day.draftedCount} Drafted</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 self-end sm:self-auto shrink-0">
                    <button
                      type="button"
                      onClick={() => toggleSelectDay(day.jobs)}
                      className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all border cursor-pointer ${
                        isDayAllSelected
                          ? "bg-indigo-600 text-white border-indigo-600 shadow-xs"
                          : "bg-white hover:bg-slate-100 text-slate-700 border-slate-200 shadow-xs"
                      }`}
                    >
                      {isDayAllSelected ? "Deselect Day" : `Select Day (${day.jobs.length})`}
                    </button>

                    <button
                      type="button"
                      onClick={() => toggleCollapseDay(day.dateKey)}
                      className="p-1.5 rounded-xl bg-white hover:bg-slate-100 text-slate-600 border border-slate-200 text-xs transition-all shadow-xs cursor-pointer"
                      title={isCollapsed ? "Expand Day" : "Collapse Day"}
                    >
                      <svg
                        className={`w-4 h-4 transition-transform duration-200 ${isCollapsed ? "-rotate-90" : ""}`}
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                      </svg>
                    </button>
                  </div>
                </div>

                {/* Day Job Cards */}
                {!isCollapsed && (
                  <div className="space-y-3 pl-2 sm:pl-4 border-l-2 border-indigo-100/80">
                    {day.jobs.map(renderJobCard)}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        /* Flat Paginated View */
        <div className="space-y-3.5">
          {paginatedJobs.map(renderJobCard)}

          {/* Pagination Controls */}
          <div className="p-4 rounded-2xl bg-white border border-slate-200/80 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs">
            <div className="text-slate-500 flex items-center gap-3 font-mono">
              <span>
                Showing {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, processed.length)} of {processed.length} openings
              </span>
              <div className="flex items-center gap-1.5 font-sans">
                <span>Per page:</span>
                <select
                  value={pageSize}
                  onChange={(e) => setPageSize(Number(e.target.value))}
                  className="px-2 py-1 rounded-lg border border-slate-200 bg-white text-slate-900 font-semibold focus:outline-none"
                >
                  <option value={25}>25</option>
                  <option value={50}>50</option>
                  <option value={100}>100</option>
                </select>
              </div>
            </div>

            <div className="flex items-center gap-2 self-end sm:self-auto">
              <button
                type="button"
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page <= 1}
                className="px-3.5 py-1.5 rounded-xl border border-slate-200 bg-slate-50 text-slate-700 font-bold disabled:opacity-30 hover:bg-slate-100 hover:text-slate-900 transition-all cursor-pointer"
              >
                ← Previous
              </button>

              <span className="px-3 py-1.5 font-bold text-slate-900 font-mono">
                Page {page} of {totalPages}
              </span>

              <button
                type="button"
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={page >= totalPages}
                className="px-3.5 py-1.5 rounded-xl border border-slate-200 bg-slate-50 text-slate-700 font-bold disabled:opacity-30 hover:bg-slate-100 hover:text-slate-900 transition-all cursor-pointer"
              >
                Next →
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Floating Bulk Action Bar */}
      {selectedIds.size > 0 && (
        <div className="fixed bottom-6 inset-x-0 mx-auto max-w-lg z-40 animate-fade-in px-4">
          <div className="p-3 rounded-2xl bg-white text-slate-900 shadow-2xl border border-indigo-200 shadow-indigo-200/50 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 pl-2">
              <span className="size-2 rounded-full bg-indigo-600 animate-ping" />
              <span className="text-xs font-black tracking-tight text-slate-900">
                {selectedIds.size} opening(s) selected
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleBulkDraft}
                disabled={bulkActing}
                className="px-4 py-2 rounded-xl bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-500 hover:to-indigo-500 text-white text-xs font-black shadow-md shadow-indigo-500/20 transition-all flex items-center gap-1.5 cursor-pointer"
              >
                <span>⚡ Batch Ollama</span>
              </button>

              <button
                type="button"
                onClick={handleBulkMarkSent}
                disabled={bulkActing}
                className="px-3.5 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 text-xs font-bold transition-all cursor-pointer"
              >
                Mark Sent
              </button>

              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="p-2 text-slate-400 hover:text-slate-700 rounded-xl hover:bg-slate-100 transition-colors cursor-pointer"
                title="Clear selection"
              >
                ✕
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
