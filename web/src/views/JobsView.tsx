import React, { useState, useMemo, useEffect } from "react";
import { filterCompanyJobs, matchesCompanyServices, rankCompanyJobs } from "@shared/relevance";
import { api, MAX_DRAFT_BATCH_SIZE, matchText, normalizeFitScore, STRONG_MATCH, type Job, type Health, type AutoFetchStatus } from "../api";
import { useToast } from "../components/Toast";
import { AddLeadModal, ImportLeadsCsvModal } from "../components/CompanyLeadsModals";
import {
  BulkDraftProgress,
  isDraftableJob,
  useBulkDraft,
} from "../components/BulkDraftControls";
import { Badge, Button, Card, CheckChip, Tabs, type BadgeTone } from "../primitives";

const STATUS_BADGE_TONE: Record<Job["status"], BadgeTone> = {
  NEW: "slate",
  DRAFTED: "purple",
  SENT: "emerald",
  REPLIED: "amber",
  REJECTED: "rose",
  GHOSTED: "slate",
};

interface JobsViewProps {
  jobs: Job[];
  health?: Health;
  isCompany?: boolean;
  onSelectJob: (job: Job, queue?: Job[]) => void;
  onReviewQueue?: (queue: Job[]) => void;
  onOpenNoEmailDrafts?: () => void;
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

export function JobsView({
  jobs,
  health: _health,
  isCompany = false,
  onSelectJob,
  onReviewQueue,
  onOpenNoEmailDrafts,
  onRefresh,
}: JobsViewProps) {
  const { toast } = useToast();
  const [viewMode, setViewMode] = useState<"day-wise" | "flat">("flat");
  const [filter, setFilter] = useState<"auto-apply" | "all" | "drafted" | "high-fit" | "poor-fit">(
    isCompany ? "all" : "auto-apply",
  );
  const [companyScope, setCompanyScope] = useState<"matching" | "all">("matching");
  const [companyFilter, setCompanyFilter] = useState<"all" | "contract" | "leads">("all");
  const [hasEmailOnly, setHasEmailOnly] = useState<boolean>(isCompany);
  const [fromSiteOnly, setFromSiteOnly] = useState(false);
  const [addLeadOpen, setAddLeadOpen] = useState(false);
  const [importCsvOpen, setImportCsvOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState<"newest" | "score" | "company" | "role" | "status">("score");
  const [showOld, setShowOld] = useState(false);
  const [showRepeats, setShowRepeats] = useState(false);
  const [draftingId, setDraftingId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [redraft, setRedraft] = useState(false);
  const [bulkActing, setBulkActing] = useState(false);
  const bulkDraft = useBulkDraft(onRefresh);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [collapsedDays, setCollapsedDays] = useState<Set<string>>(new Set());

  // Auto-Fetch background engine state
  const [autoFetch, setAutoFetch] = useState<AutoFetchStatus | null>(null);
  const [syncingAutoFetch, setSyncingAutoFetch] = useState(false);
  const [readingAlerts, setReadingAlerts] = useState(false);

  // Load auto-fetch status (personal profile only)
  const loadAutoFetchStatus = async () => {
    if (isCompany) return;
    try {
      const status = await api.getAutoFetch();
      setAutoFetch(status);
    } catch {
      // Backend auto-fetch endpoint optional
    }
  };

  useEffect(() => {
    if (isCompany) {
      setAutoFetch(null);
      setFilter("all");
      setCompanyScope("matching");
      setCompanyFilter("all");
      setHasEmailOnly(true);
      setViewMode("flat");
      return;
    }
    setFilter("auto-apply");
    setHasEmailOnly(false);
    void loadAutoFetchStatus();
  }, [isCompany]);

  // Counts for each filter tab
  const fromSiteCount = useMemo(() => jobs.filter((j) => j.contactEmailSource === "company-site").length, [jobs]);
  const staleCount = useMemo(() => jobs.filter((j) => j.stale).length, [jobs]);
  const repeatCount = useMemo(() => jobs.filter((j) => j.appliedBefore).length, [jobs]);
  const visible = useMemo(() => jobs.filter((j) => (showOld || !j.stale) && (showRepeats || !j.appliedBefore)), [jobs, showOld, showRepeats]);
  const companyScoped = useMemo(
    () => (isCompany ? filterCompanyJobs(visible, companyScope) : visible),
    [isCompany, visible, companyScope],
  );
  const companyMatchingCount = useMemo(
    () => (isCompany ? visible.filter(matchesCompanyServices).length : 0),
    [isCompany, visible],
  );
  const emailJobsCount = useMemo(() => visible.filter((j) => !!j.contactEmail).length, [visible]);
  const contractJobsCount = useMemo(
    () => companyScoped.filter((j) => j.kind === "contract" || j.kind === "project").length,
    [companyScoped],
  );
  const myLeadsCount = useMemo(
    () => companyScoped.filter((j) => j.kind === "lead").length,
    [companyScoped],
  );
  const companyFilteredEmailCount = useMemo(() => {
    if (!isCompany) return 0;
    return companyScoped.filter((j) => {
      if (companyFilter === "contract" && j.kind !== "contract" && j.kind !== "project") return false;
      if (companyFilter === "leads" && j.kind !== "lead") return false;
      return Boolean(j.contactEmail);
    }).length;
  }, [isCompany, companyScoped, companyFilter]);
  const draftedJobsCount = useMemo(() => visible.filter((j) => j.status === "DRAFTED").length, [visible]);
  const highFitCount = useMemo(() => visible.filter((j) => (j.fit?.score || 0) >= STRONG_MATCH).length, [visible]);
  // New jobs not worth keeping: a weak match, another kind of role, or somewhere you can't work.
  const isPoorFit = (j: Job) =>
    j.status === "NEW" && ((j.fit?.score ?? 0) < 35 || !!j.fit?.likelyMismatch || j.fit?.location?.ok === false);
  const poorFitCount = useMemo(() => visible.filter(isPoorFit).length, [visible]);

  // Filtered & Sorted jobs
  const processed = useMemo(() => {
    const q = search.trim().toLowerCase();
    const baseList = isCompany ? companyScoped : visible;
    const list = baseList.filter((job) => {
      if (fromSiteOnly && job.contactEmailSource !== "company-site") return false;
      if (isCompany) {
        if (companyFilter === "contract" && job.kind !== "contract" && job.kind !== "project") return false;
        if (companyFilter === "leads" && job.kind !== "lead") return false;
        if (hasEmailOnly && !job.contactEmail) return false;
      } else {
        if (filter === "auto-apply" && !job.contactEmail) return false;
        if (filter === "drafted" && job.status !== "DRAFTED") return false;
        if (filter === "high-fit" && (job.fit?.score || 0) < STRONG_MATCH) return false;
        if (filter === "poor-fit" && !isPoorFit(job)) return false;
        if (hasEmailOnly && !job.contactEmail) return false;
      }

      if (!q) return true;
      return (
        (job.role || "").toLowerCase().includes(q) ||
        (job.company || "").toLowerCase().includes(q) ||
        (job.contactEmail && job.contactEmail.toLowerCase().includes(q)) ||
        (job.location && job.location.toLowerCase().includes(q)) ||
        (job.notes && job.notes.toLowerCase().includes(q)) ||
        (isCompany &&
          ((job.relevance?.services ?? []).some((s) => s.toLowerCase().includes(q)) ||
            (job.relevance?.industries ?? []).some((i) => i.toLowerCase().includes(q))))
      );
    });

    if (isCompany && sortBy === "score") {
      return rankCompanyJobs(list);
    }

    return list.sort((a, b) => {
      if (sortBy === "newest") {
        const timeA = a.addedAt ? Date.parse(a.addedAt) : 0;
        const timeB = b.addedAt ? Date.parse(b.addedAt) : 0;
        return timeB - timeA;
      }
      if (sortBy === "score") {
        const scoreA = a.fit ? a.fit.score : -1;
        const scoreB = b.fit ? b.fit.score : -1;
        return scoreB - scoreA;
      }
      if (sortBy === "company") return (a.company || "").localeCompare(b.company || "");
      if (sortBy === "role") return (a.role || "").localeCompare(b.role || "");
      if (sortBy === "status") return a.status.localeCompare(b.status);
      return 0;
    });
  }, [visible, companyScoped, isCompany, companyFilter, hasEmailOnly, fromSiteOnly, filter, search, sortBy]);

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

  // Group processed jobs by day (YYYY-MM-DD) — skipped in company/flat mode to keep ~3200 rows responsive.
  const dayGroups = useMemo<DayGroup[]>(() => {
    if (isCompany || viewMode !== "day-wise") return [];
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
      const scored = dayJobs.filter((j) => !isCompany || j.fit != null);
      const avgScore =
        scored.length > 0
          ? Math.round(scored.reduce((acc, j) => acc + normalizeFitScore(j.fit?.score), 0) / scored.length)
          : -1;

      return {
        dateKey: key,
        title: formatDayTitle(key),
        jobs: dayJobs,
        emailCount,
        draftedCount,
        avgScore,
      };
    });
  }, [processed, isCompany, viewMode]);

  // Reset to page 1 on filter or search change
  useEffect(() => {
    setPage(1);
  }, [filter, companyScope, companyFilter, hasEmailOnly, showOld, showRepeats, search, sortBy, pageSize]);

  const totalPages = Math.max(1, Math.ceil(processed.length / pageSize));
  const paginatedJobs = useMemo(() => {
    const start = (page - 1) * pageSize;
    return processed.slice(start, start + pageSize);
  }, [processed, page, pageSize]);

  // Fetch manually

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

  // Read LinkedIn/Indeed job alert emails after explicit consent, then save via the alerts source.
  const handleReadAlerts = async () => {
    if (
      !confirm(
        "Read your job alert emails? Only LinkedIn and Indeed alert mail is opened (read-only), and only the listings are kept.",
      )
    ) {
      return;
    }
    setReadingAlerts(true);
    try {
      const scan = await api.readAlerts();
      const fetched = await api.fetchSources({
        keys: ["alerts"],
        consent: true,
        save: true,
        emailOnly: false,
      });
      const added = fetched.saved?.added ?? 0;
      toast(`Read ${scan.messages} alert email(s): ${added} new job(s) added.`, "success");
      if (added > 0) setFilter("all");
      onRefresh();
    } catch (err) {
      toast((err as Error).message || "Could not read job alerts", "error");
    } finally {
      setReadingAlerts(false);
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

  const draftableWithEmail = useMemo(
    () => processed.filter((j) => isDraftableJob(j) && Boolean(j.contactEmail)),
    [processed],
  );

  const readyDraftedQueue = useMemo(
    () => processed.filter((j) => j.status === "DRAFTED" && Boolean(j.contactEmail) && !j.blockedReason && !j.sentAt),
    [processed],
  );

  const selectAllWithEmail = () => {
    if (draftableWithEmail.length === 0) {
      toast("No draftable jobs with email match the current filters.", "info");
      return;
    }
    setSelectedIds(new Set(draftableWithEmail.slice(0, MAX_DRAFT_BATCH_SIZE).map((j) => j.id)));
    if (draftableWithEmail.length > MAX_DRAFT_BATCH_SIZE) {
      toast(`Selected the first ${MAX_DRAFT_BATCH_SIZE} of ${draftableWithEmail.length} jobs with email (bulk draft limit).`, "info");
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

  // Bulk actions
  const handleBulkDraft = async () => {
    if (selectedDraftableIds.length === 0) return;
    const started = await bulkDraft.startDraft(selectedDraftableIds, { force: redraft });
    if (started) setSelectedIds(new Set());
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

  const handleBulkDelete = async () => {
    if (selectedIds.size === 0) return;
    const n = selectedIds.size;
    if (!confirm(`Delete ${n} job(s)? Their drafts are deleted too, and the next fetch won't add them back.`)) return;
    setBulkActing(true);
    try {
      const { removed } = await api.deleteJobs(Array.from(selectedIds));
      toast(`Deleted ${removed} job(s)`, "success");
      setSelectedIds(new Set());
      onRefresh();
    } catch (err) {
      toast((err as Error).message || "Could not delete", "error");
    } finally {
      setBulkActing(false);
    }
  };

  const handleDeleteOne = async (e: React.MouseEvent, job: Job) => {
    e.stopPropagation();
    if (!confirm(`Delete "${job.role}" at ${job.company}? The next fetch won't add it back.`)) return;
    try {
      await api.deleteJob(job.id);
      toast(`Deleted ${job.company}`, "success");
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(job.id);
        return next;
      });
      onRefresh();
    } catch (err) {
      toast((err as Error).message || "Could not delete", "error");
    }
  };

  // Render a single Job Card with high visual hierarchy
  const renderJobCard = (job: Job) => {
    const isDraftingThis = draftingId === job.id;
    const isSelected = selectedIds.has(job.id);
    const hasScore = !isCompany || job.fit != null;
    const score = hasScore ? normalizeFitScore(job.fit?.score) : null;
    const displayTitle = isCompany
      ? job.role || job.company || job.contactEmail || job.applyUrl || "Unnamed lead"
      : job.role;
    const kindLabel =
      isCompany && job.kind
        ? job.kind.charAt(0).toUpperCase() + job.kind.slice(1)
        : null;
    const metaParts = isCompany
      ? [job.role ? job.company : "", job.location, job.source].filter(Boolean)
      : [job.company, job.location].filter(Boolean);

    const label = job.deadAddress ? "Dead address" : job.blockedReason ? "Needs fixing" : job.status.charAt(0) + job.status.slice(1).toLowerCase();
    const statusTone: BadgeTone = job.blockedReason || job.deadAddress
      ? "rose"
      : STATUS_BADGE_TONE[job.status];

    return (
      <Card
        key={job.id}
        variant={isSelected ? "selected" : "default"}
        radius="xl"
        padding="sm"
        interactive
        onClick={() => onSelectJob(job)}
        className="flex flex-col gap-1.5 min-w-0"
      >
        <div className="flex items-start gap-2 min-w-0">
          <input
            type="checkbox"
            checked={isSelected}
            readOnly
            aria-label={`Select ${displayTitle}`}
            onClick={(e) => toggleSelect(e, job.id)}
            className="mt-0.5 size-4 shrink-0 cursor-pointer"
          />
          <h3 className="flex-1 min-w-0 truncate text-sm font-semibold text-slate-900" title={displayTitle}>
            {displayTitle}
          </h3>
          {kindLabel && (
            <Badge tone="indigo" size="card" className="shrink-0">
              {kindLabel}
            </Badge>
          )}
          <Badge
            tone={job.contactEmail ? "emerald" : "slate"}
            size="card"
            bordered
            className="shrink-0"
          >
            {job.contactEmail ? "Email" : "No email"}
          </Badge>
          <Badge tone={statusTone} size="card" className="shrink-0">{label}</Badge>
        </div>

        <p className="truncate text-xs text-slate-600">
          {score !== null && (
            <span className={score >= STRONG_MATCH ? "font-bold text-emerald-700" : "font-bold text-indigo-700"}>{job.fit ? matchText(job.fit) : `${score}%`}</span>
          )}
          {metaParts.map((part, idx) => (score !== null || idx > 0 ? ` · ${part}` : part))}
          {isCompany && job.contactName ? `${score !== null || metaParts.length > 0 ? " · " : ""}${job.contactName}` : ""}
        </p>
        {isCompany && job.relevance && (job.relevance.services.length > 0 || job.relevance.industries.length > 0 || !job.relevance.relevant) && (
          <div className="flex flex-wrap gap-1">
            {job.relevance.services.map((svc) => (
              <Badge key={`svc-${svc}`} tone="sky" size="tag" bordered>
                {svc}
              </Badge>
            ))}
            {job.relevance.industries.map((ind) => {
              const matched = job.relevance?.companyIndustries?.some(
                (ci) => ci.toLowerCase() === ind.toLowerCase(),
              );
              return (
                <Badge
                  key={`ind-${ind}`}
                  tone={matched ? "emerald" : "slate"}
                  size="tag"
                  className={
                    matched
                      ? "font-bold border border-emerald-300"
                      : "border border-slate-200/70"
                  }
                >
                  {ind}
                </Badge>
              );
            })}
            {!job.relevance.relevant && job.kind !== "lead" && (
              <Badge tone="amber" size="tag" bordered>
                Off-field
              </Badge>
            )}
          </div>
        )}
        {!isCompany && (
          job.fit?.location?.ok === false ? (
            <p className="truncate text-xs text-rose-700">{job.fit.location.note}</p>
          ) : job.fit?.likelyMismatch ? (
            <p className="truncate text-xs text-slate-500">Different kind of role</p>
          ) : null
        )}

        <div className="mt-auto flex items-center gap-2 min-w-0">
          {job.contactEmail ? (
            <button
              type="button"
              onClick={(e) => handleCopyEmail(e, job.contactEmail!)}
              className="min-w-0 flex-1 truncate text-left text-xs text-slate-500 hover:text-indigo-700 cursor-pointer"
              title="Click to copy"
            >
              {job.contactEmail}
              {job.contactEmailSource === "company-site" && (
                <Badge tone="sky" size="micro" strong className="ml-1.5" title="Email read from the company's own website">
                  site
                </Badge>
              )}
            </button>
          ) : isCompany ? (
            <span className="flex-1 truncate text-xs text-slate-500">{job.applyUrl || "No email"}</span>
          ) : (
            <span className="flex-1 truncate text-xs text-slate-500">{job.companyUrl ? "Apply on website · company site found" : "Apply on website"}</span>
          )}
          <Button
            variant="danger-text"
            size="xs"
            onClick={(e) => void handleDeleteOne(e, job)}
            aria-label={`Delete ${displayTitle}`}
          >
            Delete
          </Button>
          {job.status === "DRAFTED" ? (
            <Button
              variant={job.contactEmail ? "success" : "dark"}
              size="xs"
              onClick={(e) => {
                e.stopPropagation();
                onSelectJob(job, job.contactEmail && !job.blockedReason ? readyDraftedQueue : undefined);
              }}
            >
              {job.contactEmail ? "Review & send" : "Open draft"}
            </Button>
          ) : !isCompany && job.status === "NEW" ? (
            <Button
              variant="primary"
              size="xs"
              loading={isDraftingThis}
              onClick={(e) => handleQuickDraft(e, job)}
            >
              {isDraftingThis ? "Writing…" : "Write letter"}
            </Button>
          ) : (
            <>
              {isCompany && job.status === "NEW" && (
                <Button
                  variant="primary"
                  size="xs"
                  loading={isDraftingThis}
                  onClick={(e) => handleQuickDraft(e, job)}
                >
                  {isDraftingThis ? "Drafting…" : "Draft pitch"}
                </Button>
              )}
              <Button variant="dark" size="xs">
                Open
              </Button>
            </>
          )}
        </div>
      </Card>
    );
  };

  return (
    <div className="space-y-3 animate-fade-in relative pb-16">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 leading-tight">{isCompany ? "Jobs & Leads" : "Jobs"}</h1>
          <p className="text-xs text-slate-600 mt-0.5">
            {isCompany ? (
              `${visible.length} total, ${emailJobsCount} have an email address.`
            ) : (
              <>
                {emailJobsCount} have an email address. New jobs are fetched
                {autoFetch?.intervalHours ? ` every ${autoFetch.intervalHours} hours` : ` daily at ${autoFetch?.fetchAt ?? "09:00"}`}.
              </>
            )}
          </p>
        </div>
        {isCompany ? (
          <div className="flex items-center gap-2">
            <Button variant="outline" size="md" onClick={() => setImportCsvOpen(true)}>
              Import CSV
            </Button>
            <Button variant="primary" size="md" onClick={() => setAddLeadOpen(true)}>
              Add lead
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="md"
              loading={readingAlerts}
              disabled={syncingAutoFetch || autoFetch?.running}
              onClick={handleReadAlerts}
            >
              {readingAlerts ? "Reading…" : "Read job alerts"}
            </Button>
            <Button
              variant="primary"
              size="md"
              loading={syncingAutoFetch}
              disabled={autoFetch?.running}
              onClick={handleTriggerAutoFetch}
            >
              {syncingAutoFetch ? "Fetching…" : "Fetch new jobs"}
            </Button>
          </div>
        )}
      </div>

      {/* Filter Tabs, Search Bar, Day-Wise Toggle, and Sort Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* Filter Pills */}
        {isCompany ? (
          <div className="flex flex-wrap items-center gap-2">
            <Tabs.List tone="indigo">
              <Tabs.Tab
                tone="indigo"
                active={companyScope === "matching"}
                onClick={() => setCompanyScope("matching")}
                count={companyMatchingCount}
              >
                Matching our services
              </Tabs.Tab>
              <Tabs.Tab
                active={companyScope === "all"}
                onClick={() => setCompanyScope("all")}
                count={visible.length}
              >
                All posts
              </Tabs.Tab>
            </Tabs.List>

            <Tabs.List>
              <Tabs.Tab
                active={companyFilter === "all"}
                onClick={() => setCompanyFilter("all")}
                count={companyScoped.length}
              >
                All
              </Tabs.Tab>
              <Tabs.Tab
                active={companyFilter === "contract"}
                onClick={() => setCompanyFilter("contract")}
                count={contractJobsCount}
              >
                Contract or freelance
              </Tabs.Tab>
              <Tabs.Tab
                active={companyFilter === "leads"}
                onClick={() => setCompanyFilter("leads")}
                count={myLeadsCount}
              >
                My leads
              </Tabs.Tab>
            </Tabs.List>

            <CheckChip
              tone="emerald"
              size="md"
              checked={hasEmailOnly}
              onChange={(e) => setHasEmailOnly(e.target.checked)}
              count={companyFilteredEmailCount}
            >
              Has email
            </CheckChip>
          </div>
        ) : (
        <Tabs.List>
          <Tabs.Tab
            active={filter === "auto-apply"}
            onClick={() => setFilter("auto-apply")}
            badge={
              <Badge
                tone={filter === "auto-apply" ? "emerald" : "slate"}
                size="pill"
                bordered={filter === "auto-apply"}
                strong={filter !== "auto-apply"}
              >
                {emailJobsCount}
              </Badge>
            }
          >
            ✉️ Has email
          </Tabs.Tab>

          <Tabs.Tab
            active={filter === "all"}
            onClick={() => setFilter("all")}
            count={visible.length}
          >
            All Openings
          </Tabs.Tab>

          <Tabs.Tab
            active={filter === "drafted"}
            onClick={() => setFilter("drafted")}
            badge={
              <Badge
                tone={filter === "drafted" ? "purple" : "slate"}
                size="pill"
                bordered={filter === "drafted"}
                strong={filter !== "drafted"}
              >
                {draftedJobsCount}
              </Badge>
            }
          >
            Drafted
          </Tabs.Tab>

          <Tabs.Tab
            active={filter === "high-fit"}
            onClick={() => setFilter("high-fit")}
            badge={
              <Badge
                tone={filter === "high-fit" ? "emerald" : "slate"}
                size="pill"
                bordered={filter === "high-fit"}
                strong={filter !== "high-fit"}
              >
                {highFitCount}
              </Badge>
            }
          >
            Strong ({STRONG_MATCH}%+)
          </Tabs.Tab>

          <Tabs.Tab
            active={filter === "poor-fit"}
            onClick={() => setFilter("poor-fit")}
            title="New jobs under 35%, another kind of role, or somewhere you can't work. Select all and delete to clean up."
            badge={
              <Badge
                tone={filter === "poor-fit" ? "rose" : "slate"}
                size="pill"
                bordered={filter === "poor-fit"}
                strong={filter !== "poor-fit"}
              >
                {poorFitCount}
              </Badge>
            }
          >
            Poor fit
          </Tabs.Tab>
        </Tabs.List>
        )}

        {/* View Mode Toggle + Search & Sort Controls */}
        <div className="flex flex-wrap items-center gap-2.5 w-full lg:w-auto">
          {/* Day-Wise vs Flat View Switcher (personal view only; company stays paged) */}
          {!isCompany && (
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
              <span className="text-xs opacity-75 font-mono">({dayGroups.length}d)</span>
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
          )}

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
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 px-1">
          <div className="flex flex-wrap items-center gap-3">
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
            {!isCompany && filter !== "auto-apply" && (
              <CheckChip
                tone="emerald"
                checked={hasEmailOnly}
                onChange={(e) => setHasEmailOnly(e.target.checked)}
              >
                Has email
              </CheckChip>
            )}
            {staleCount > 0 && (
              <label className="flex items-center gap-1.5 text-slate-600 cursor-pointer select-none">
                <input type="checkbox" checked={showOld} onChange={(e) => setShowOld(e.target.checked)} />
                {staleCount} older than 60 days
              </label>
            )}
            {repeatCount > 0 && (
              <label className="flex items-center gap-1.5 text-slate-600 cursor-pointer select-none">
                <input type="checkbox" checked={showRepeats} onChange={(e) => setShowRepeats(e.target.checked)} />
                {repeatCount} at places already applied to
              </label>
            )}
            {fromSiteCount > 0 && (
              <CheckChip
                tone="sky"
                checked={fromSiteOnly}
                onChange={(e) => setFromSiteOnly(e.target.checked)}
                title="Contact email was read from the company's own website"
              >
                Email from company site ({fromSiteCount})
              </CheckChip>
            )}
          </div>
          <span className="font-mono text-xs text-slate-500">
            Showing {processed.length} {isCompany ? "items" : "openings"} {!isCompany && viewMode === "day-wise" && `across ${dayGroups.length} discovery days`}
          </span>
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

      {/* Main Openings Content */}
      {processed.length === 0 ? (
        <Card radius="3xl" padding="lg" className="text-center space-y-4 shadow-sm">
          <div className="size-14 rounded-2xl bg-indigo-50 text-indigo-600 border border-indigo-100 mx-auto flex items-center justify-center text-xl shadow-xs">
            🔍
          </div>
          <h3 className="font-black text-slate-900 text-lg tracking-tight">
            {isCompany ? "No jobs or leads match your filter criteria" : "No openings match your filter criteria"}
          </h3>
          <p className="text-xs text-slate-500 max-w-sm mx-auto">
            {isCompany
              ? "Add a lead by hand, import a CSV file, or clear your search and filters."
              : "Try switching to \"Has email\" or \"All Openings\", clearing search terms, or triggering an auto-fetch scan."}
          </p>
          {isCompany ? (
            <div className="flex items-center justify-center gap-2">
              <Button variant="outline" size="compact" onClick={() => setImportCsvOpen(true)}>
                Import CSV
              </Button>
              <Button variant="primary" size="compact" onClick={() => setAddLeadOpen(true)}>
                Add lead
              </Button>
            </div>
          ) : (
            <Button
              variant="gradient"
              size="lg"
              loading={syncingAutoFetch}
              onClick={handleTriggerAutoFetch}
              className="transition-all inline-flex items-center gap-2"
            >
              ⚡ Scan for New Openings
            </Button>
          )}
        </Card>
      ) : !isCompany && viewMode === "day-wise" ? (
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
                          <span className="px-2 py-0.5 rounded-md bg-white border border-slate-200 text-xs font-mono text-slate-500">
                            {day.dateKey}
                          </span>
                        )}
                        <Badge tone="indigo" size="pill-md" strong>
                          {day.jobs.length} leads
                        </Badge>
                      </div>
                      <div className="flex items-center gap-2 text-xs text-slate-500 font-medium mt-0.5">
                        <span className="text-emerald-700 font-bold">✉️ {day.emailCount} Direct Emails</span>
                        {day.avgScore >= 0 && (
                          <>
                            <span>·</span>
                            <span>Avg Fit: {day.avgScore}%</span>
                          </>
                        )}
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
                    <Button
                      variant={isDayAllSelected ? "primary-bordered" : "outline-subtle"}
                      size="none"
                      onClick={() => toggleSelectDay(day.jobs)}
                      className="px-3 py-1.5 rounded-xl text-xs font-bold transition-all"
                    >
                      {isDayAllSelected ? "Deselect Day" : `Select Day (${day.jobs.length})`}
                    </Button>

                    <Button
                      variant="outline-muted"
                      size="icon-sm"
                      onClick={() => toggleCollapseDay(day.dateKey)}
                      className="transition-all"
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
                    </Button>
                  </div>
                </div>

                {/* Day Job Cards */}
                {!isCollapsed && (
                  <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
                    {day.jobs.map(renderJobCard)}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        /* Flat Paginated View */
        <div className="space-y-3">
          <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">{paginatedJobs.map(renderJobCard)}</div>

          {/* Pagination Controls */}
          <Card variant="flat" radius="2xl" padding="md" className="flex flex-col sm:flex-row items-center justify-between gap-4 text-xs">
            <div className="text-slate-500 flex items-center gap-3 font-mono">
              <span>
                Showing {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, processed.length)} of {processed.length} {isCompany ? "items" : "openings"}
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
              <Button
                variant="subtle"
                size="sm"
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page <= 1}
                className="transition-all"
              >
                ← Previous
              </Button>

              <span className="px-3 py-1.5 font-bold text-slate-900 font-mono">
                Page {page} of {totalPages}
              </span>

              <Button
                variant="subtle"
                size="sm"
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={page >= totalPages}
                className="transition-all"
              >
                Next →
              </Button>
            </div>
          </Card>
        </div>
      )}

      {/* Floating Bulk Action Bar */}
      {selectedIds.size > 0 && (
        <div className="fixed bottom-6 inset-x-0 mx-auto max-w-3xl z-40 animate-fade-in px-4">
          <div className="p-3 rounded-2xl bg-white text-slate-900 shadow-2xl border border-indigo-200 shadow-indigo-200/50 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 pl-2">
              <span className="size-2 rounded-full bg-indigo-600 animate-ping" />
              <span className="text-xs font-black tracking-tight text-slate-900">
                {selectedIds.size} selected
              </span>
              {selectedDraftableIds.length > MAX_DRAFT_BATCH_SIZE && (
                <span className="text-xs font-bold text-rose-700">
                  (Max {MAX_DRAFT_BATCH_SIZE} per bulk draft)
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <label
                className="flex items-center gap-1.5 text-xs font-semibold text-slate-600 cursor-pointer select-none px-1"
                title="By default, jobs that already have a draft are skipped."
              >
                <input
                  type="checkbox"
                  checked={redraft}
                  onChange={(e) => setRedraft(e.target.checked)}
                  className="size-3.5 accent-indigo-600 cursor-pointer"
                />
                <span>
                  Redraft
                  {selectedAlreadyDraftedCount > 0 && !redraft
                    ? ` (${selectedAlreadyDraftedCount} skip)`
                    : ""}
                </span>
              </label>

              <Button
                variant="gradient-violet"
                size="none"
                onClick={() => void handleBulkDraft()}
                disabled={
                  bulkActing ||
                  bulkDraft.running ||
                  selectedDraftableIds.length === 0 ||
                  selectedDraftableIds.length > MAX_DRAFT_BATCH_SIZE
                }
                className="px-4 py-2 rounded-xl text-xs font-black transition-all flex items-center gap-1.5"
              >
                <span>Draft selected ({selectedDraftableIds.length})</span>
              </Button>

              <Button
                variant="soft-emerald"
                size="none"
                onClick={handleBulkMarkSent}
                disabled={bulkActing}
                className="px-3.5 py-2 rounded-xl text-xs font-bold transition-all"
              >
                Mark Sent
              </Button>

              <Button
                variant="soft-danger"
                size="none"
                onClick={handleBulkDelete}
                disabled={bulkActing}
                className="px-3.5 py-2 rounded-xl text-xs font-bold transition-all"
              >
                Delete
              </Button>

              <Button
                variant="ghost"
                size="icon"
                onClick={() => setSelectedIds(new Set())}
                className="transition-colors"
                title="Clear selection"
              >
                ✕
              </Button>
            </div>
          </div>
        </div>
      )}
      <AddLeadModal
        open={addLeadOpen}
        onClose={() => setAddLeadOpen(false)}
        onSaved={onRefresh}
      />
      <ImportLeadsCsvModal
        open={importCsvOpen}
        onClose={() => setImportCsvOpen(false)}
        onImported={onRefresh}
      />
    </div>
  );
}
