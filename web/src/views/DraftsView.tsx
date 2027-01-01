import { useEffect, useMemo, useRef, useState } from "react";
import { filterCompanyJobs, matchesCompanyServices, rankCompanyJobs } from "@shared/relevance";
import { MAX_DRAFT_BATCH_SIZE, api, matchText, type Job, type Health } from "../api";
import { useToast } from "../components/Toast";
import {
  BulkDraftProgress,
  isDraftableJob,
  useBulkDraft,
} from "../components/BulkDraftControls";
import { Badge, Button, Card, CheckChip, Checkbox, Select, Tabs } from "../primitives";

interface DraftsViewProps {
  jobs: Job[];
  health?: Health;
  isCompany?: boolean;
  tabRequest?: { tab: Tab; seq: number } | null;
  bulkSendRunning?: boolean;
  bulkSendFinishedSeq?: number;
  onOpenBulkSend?: (jobIds: string[]) => void;
  onSelectJob: (job: Job, queue?: Job[]) => void;
  onReviewQueue?: (queue: Job[]) => void;
  onOpenNoEmailDrafts?: () => void;
  onRefresh: () => void;
}

type Tab = "ready" | "fix" | "website" | "todo";

const HELP: Record<Tab, string> = {
  ready: "Read each letter, then send it.",
  fix: "These say something your profile does not support. Rewrite them, or open one and edit it.",
  website: "No email address. Open one, copy the letter and apply on the company's site.",
  todo: "Jobs that fit you and have no letter yet.",
};

const COMPANY_HELP: Record<Tab, string> = {
  ready: "Pitch letters assembled from company.json and facts.md. Review and send one at a time or select multiple to review and send together.",
  fix: "These drafts say something not backed by company.json or facts.md. Rewrite or edit them.",
  website: "Jobs and leads with a drafted pitch and no email address.",
  todo: "Jobs, contracts, and leads with no pitch letter yet.",
};

export function DraftsView({
  jobs,
  health: _health,
  isCompany = false,
  tabRequest,
  bulkSendRunning = false,
  bulkSendFinishedSeq = 0,
  onOpenBulkSend,
  onSelectJob,
  onReviewQueue,
  onOpenNoEmailDrafts,
  onRefresh,
}: DraftsViewProps) {
  const { toast } = useToast();
  const [tab, setTab] = useState<Tab>("ready");
  const [companyScope, setCompanyScope] = useState<"matching" | "all">("matching");
  const [hasEmailOnly, setHasEmailOnly] = useState<boolean>(isCompany);
  const [draftingOneId, setDraftingOneId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [redraft, setRedraft] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const bulkDraft = useBulkDraft(onRefresh);
  const lastBulkSendFinishedRef = useRef(bulkSendFinishedSeq);
  useEffect(() => {
    if (bulkSendFinishedSeq !== lastBulkSendFinishedRef.current) {
      lastBulkSendFinishedRef.current = bulkSendFinishedSeq;
      setSelectedIds(new Set());
    }
  }, [bulkSendFinishedSeq]);
  useEffect(() => {
    setPage(1);
    setSelectedIds(new Set());
  }, [tab, companyScope, hasEmailOnly, pageSize, isCompany]);
  useEffect(() => {
    if (isCompany) {
      setCompanyScope("matching");
      setHasEmailOnly(true);
    } else {
      setHasEmailOnly(false);
    }
  }, [isCompany]);
  useEffect(() => {
    if (tabRequest) setTab(tabRequest.tab);
  }, [tabRequest]);

  const companyMatchingCount = useMemo(
    () => (isCompany ? jobs.filter(matchesCompanyServices).length : 0),
    [isCompany, jobs],
  );
  const scopedJobs = useMemo(
    () => (isCompany ? rankCompanyJobs(filterCompanyJobs(jobs, companyScope)) : jobs),
    [isCompany, jobs, companyScope],
  );

  const drafted = scopedJobs.filter((j) => j.status === "DRAFTED");
  const lists: Record<Tab, Job[]> = {
    ready: drafted.filter((j) => j.contactEmail && !j.blockedReason),
    fix: drafted.filter((j) => (isCompany || j.contactEmail) && j.blockedReason),
    website: drafted.filter((j) => !j.contactEmail && !(isCompany && j.blockedReason)),
    todo: scopedJobs.filter((j) =>
      isCompany
        ? j.status === "NEW"
        : j.status === "NEW" && j.contactEmail && !j.fit?.likelyMismatch && j.fit?.location?.ok !== false,
    ),
  };
  const running = bulkDraft.running;

  const write = async (targets: Job[], force = true) => {
    await bulkDraft.startDraft(
      targets.map((j) => j.id),
      { force },
    );
  };

  const writePitchOne = async (job: Job) => {
    setDraftingOneId(job.id);
    try {
      await api.draftOne(job.id, { force: true });
      toast("Pitch letter written.", "success");
      onRefresh();
    } catch (err) {
      toast((err as Error).message || "Could not draft pitch", "error");
    } finally {
      setDraftingOneId(null);
    }
  };

  const rawShown = lists[tab];
  const tabEmailCount = rawShown.filter((j) => Boolean(j.contactEmail)).length;
  const shown =
    hasEmailOnly && tab !== "website"
      ? rawShown.filter((j) => Boolean(j.contactEmail))
      : rawShown;
  const draftableWithEmail = shown.filter((j) => isDraftableJob(j) && Boolean(j.contactEmail));
  const totalPages = isCompany ? Math.max(1, Math.ceil(shown.length / pageSize)) : 1;
  const currentPage = Math.min(page, totalPages);
  const displayed = isCompany
    ? shown.slice((currentPage - 1) * pageSize, currentPage * pageSize)
    : shown;

  const shownDraftable = displayed.filter(isDraftableJob);
  const selectableShownIds = shownDraftable.slice(0, MAX_DRAFT_BATCH_SIZE).map((j) => j.id);
  const jobsById = useMemo(() => new Map(jobs.map((j) => [j.id, j])), [jobs]);
  const selectedDraftableIds = [...selectedIds].filter((id) => {
    const job = jobsById.get(id);
    return job !== undefined && isDraftableJob(job);
  });
  const selectedAlreadyDraftedCount = selectedDraftableIds.filter((id) => {
    const job = jobsById.get(id);
    return job !== undefined && (job.hasDraft || job.status === "DRAFTED");
  }).length;
  const selectedSendableIds = [...selectedIds].filter((id) => {
    const job = jobsById.get(id);
    return job !== undefined && job.status === "DRAFTED" && !job.sentAt;
  });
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
      toast(`Selected the first ${MAX_DRAFT_BATCH_SIZE} shown items (bulk draft limit).`, "info");
    }
  };

  const selectAllWithEmail = () => {
    if (draftableWithEmail.length === 0) {
      toast("No draftable items with email in this tab.", "info");
      return;
    }
    setSelectedIds(new Set(draftableWithEmail.slice(0, MAX_DRAFT_BATCH_SIZE).map((j) => j.id)));
    if (draftableWithEmail.length > MAX_DRAFT_BATCH_SIZE) {
      toast(`Selected the first ${MAX_DRAFT_BATCH_SIZE} of ${draftableWithEmail.length} items with email (bulk draft limit).`, "info");
    }
  };

  const handleDraftSelected = async () => {
    const started = await bulkDraft.startDraft(selectedDraftableIds, { force: redraft });
    if (started) setSelectedIds(new Set());
  };
  const tabs: Array<[Tab, string]> = isCompany
    ? [
        ["ready", "Drafted pitches"],
        ["fix", "Needs fixing"],
        ["website", "No email"],
        ["todo", "Not drafted yet"],
      ]
    : [
        ["ready", "Ready to send"],
        ["fix", "Needs fixing"],
        ["website", "Apply on website"],
        ["todo", "Not written yet"],
      ];

  return (
    <div className="space-y-5 animate-fade-in">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">{isCompany ? "Pitch Drafts" : "Drafts"}</h1>
        <p className="text-sm text-slate-600 mt-1">{isCompany ? COMPANY_HELP[tab] : HELP[tab]}</p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {isCompany && (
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
              count={jobs.length}
            >
              All posts
            </Tabs.Tab>
          </Tabs.List>
        )}

        {tab !== "website" && (
          <CheckChip
            tone="emerald"
            size="md"
            checked={hasEmailOnly}
            onChange={(e) => setHasEmailOnly(e.target.checked)}
            count={tabEmailCount}
          >
            Has email
          </CheckChip>
        )}
      </div>

      <div className="flex gap-1 overflow-x-auto border-b border-slate-200">
        {tabs.map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={`shrink-0 px-4 py-2.5 text-sm font-semibold border-b-2 cursor-pointer ${
              tab === key ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-600 hover:text-slate-900"
            }`}
          >
            {label} <span className="text-slate-500">({lists[key].length})</span>
          </button>
        ))}
      </div>

      <BulkDraftProgress
        batchState={bulkDraft.batchState}
        jobs={jobs}
        isCompany={isCompany}
        cancelling={bulkDraft.cancelling}
        onCancel={() => void bulkDraft.cancel()}
        onDismiss={bulkDraft.dismiss}
        onReviewQueue={onReviewQueue}
        onOpenNoEmailDrafts={onOpenNoEmailDrafts ?? (() => setTab("website"))}
      />

      {(shownDraftable.length > 0 || selectedDraftableIds.length > 0 || bulkSendRunning) && (
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 rounded-2xl bg-slate-50 border border-slate-200 text-xs">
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
                size="xs-bold"
                onClick={selectAllWithEmail}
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
              size="sm"
              disabled={
                running ||
                selectedDraftableIds.length === 0 ||
                selectedDraftableIds.length > MAX_DRAFT_BATCH_SIZE
              }
              onClick={() => void handleDraftSelected()}
            >
              Draft selected ({selectedDraftableIds.length})
            </Button>
            {tab === "ready" && (
              <Button
                variant="success-fade"
                size="sm"
                disabled={running || (!bulkSendRunning && selectedSendableIds.length === 0)}
                onClick={() => onOpenBulkSend?.(selectedSendableIds)}
                title={bulkSendRunning ? "A send batch is already running — click to reopen it" : undefined}
              >
                Send selected ({selectedSendableIds.length})
              </Button>
            )}
            {!isCompany && (tab === "fix" || tab === "todo") && shown.length > 0 && shown.length <= MAX_DRAFT_BATCH_SIZE && (
              <Button
                variant="outline-indigo"
                size="sm"
                disabled={running}
                onClick={() => void write(shown, true)}
              >
                {tab === "fix" ? "Rewrite" : "Write"} all {shown.length}
              </Button>
            )}
          </div>
        </div>
      )}

      {isCompany && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
          Pitch letters are assembled strictly from company.json and facts.md. Automatic sending (autopilot, follow-ups, outreach) stays disabled for company profiles.
        </div>
      )}

      <ul className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
        {displayed.map((job) => {
          const title = isCompany
            ? job.role || job.company || job.contactEmail || "Unnamed lead"
            : job.role;
          const draftable = isDraftableJob(job);
          const isSelected = draftable && selectedIds.has(job.id);
          return (
          <li
            key={job.id}
            className={`p-3 rounded-xl border flex flex-col justify-between gap-2 min-w-0 ${
              isSelected ? "border-indigo-400 bg-indigo-50/40" : "border-slate-200 bg-white"
            }`}
          >
            <div className="min-w-0">
              <div className="flex items-start gap-2 min-w-0">
                {draftable && (
                  <Checkbox
                    checked={isSelected}
                    onChange={() => toggleSelect(job.id)}
                    aria-label={`Select ${title}`}
                    className="mt-0.5 shrink-0"
                  />
                )}
                <p className="flex-1 min-w-0 truncate font-semibold text-slate-900" title={title}>{title}</p>
                {job.cvChanged && (
                  <Badge
                    tone="amber"
                    size="sm"
                    bordered
                    className="shrink-0 text-[11px]"
                    title="Your CV changed after this letter was written"
                  >
                    CV changed
                  </Badge>
                )}
                <Badge
                  tone={job.contactEmail ? "emerald" : "slate"}
                  size="sm"
                  bordered
                  className="shrink-0 text-[11px]"
                >
                  {job.contactEmail ? "Email" : "No email"}
                </Badge>
              </div>
              <p className="truncate text-xs text-slate-600">
                {[isCompany && !job.role ? "" : job.company, job.location, job.fit && (job.fit.skillsUnknown ? matchText(job.fit) : `${job.fit.score}% match`)].filter(Boolean).join(" · ")}
              </p>
              {job.contactEmail && <p className="truncate text-xs text-slate-500">{job.contactEmail}</p>}
              {isCompany && job.relevance && (job.relevance.services.length > 0 || job.relevance.industries.length > 0 || (!job.relevance.relevant && job.kind !== "lead")) && (
                <div className="flex flex-wrap gap-1 mt-1.5">
                  {job.relevance.services.map((svc) => (
                    <Badge key={`svc-${svc}`} tone="sky" size="tag" bordered>
                      {svc}
                    </Badge>
                  ))}
                  {job.relevance.industries.map((ind) => {
                    const matched = job.relevance?.companyIndustries?.some(
                      (ci) => ci.toLowerCase() === ind.toLowerCase(),
                    );
                    return matched ? (
                      <Badge
                        key={`ind-${ind}`}
                        tone="emerald"
                        size="sm"
                        className="text-[11px] border border-emerald-300"
                      >
                        {ind}
                      </Badge>
                    ) : (
                      <Badge
                        key={`ind-${ind}`}
                        tone="slate"
                        size="tag"
                        className="border border-slate-200/70"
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
              {tab === "fix" && <p className="text-xs text-rose-700 mt-1 line-clamp-2">{job.blockedReason}</p>}
            </div>
            <div className="flex justify-end gap-2">
              {isCompany && (tab === "fix" || tab === "todo") && (
                <Button
                  variant="outline-row"
                  size="row"
                  disabled={draftingOneId === job.id}
                  onClick={() => void writePitchOne(job)}
                >
                  {draftingOneId === job.id ? "Drafting…" : tab === "fix" ? "Rewrite pitch" : "Draft pitch"}
                </Button>
              )}
              {!isCompany && (tab === "fix" || tab === "todo") && (
                <Button
                  variant="outline-row"
                  size="row"
                  disabled={running}
                  onClick={() => void write([job])}
                >
                  {tab === "fix" ? "Rewrite" : "Write"}
                </Button>
              )}
              <Button
                variant={job.status === "DRAFTED" && job.contactEmail ? "success" : "dark"}
                size="row"
                onClick={() => onSelectJob(job, tab === "ready" ? lists.ready : undefined)}
              >
                {job.status === "DRAFTED"
                  ? job.contactEmail
                    ? "Review & send"
                    : "Open draft"
                  : "Open"}
              </Button>
            </div>
          </li>
          );
        })}
        {shown.length === 0 && <li className="col-span-full p-8 text-center text-sm text-slate-500">Nothing here.</li>}
      </ul>

      {isCompany && shown.length > pageSize && (
        <Card variant="flat" radius="2xl" padding="md" className="flex flex-col sm:flex-row items-center justify-between gap-4 text-xs">
          <div className="text-slate-500 flex items-center gap-3 font-mono">
            <span>
              Showing {(currentPage - 1) * pageSize + 1}–{Math.min(currentPage * pageSize, shown.length)} of {shown.length} items
            </span>
            <div className="flex items-center gap-1.5 font-sans">
              <span>Per page:</span>
              <Select
                variant="white"
                size="xs"
                value={pageSize}
                onChange={(e) => setPageSize(Number(e.target.value))}
                className="font-semibold"
              >
                <option value={25}>25</option>
                <option value={50}>50</option>
                <option value={100}>100</option>
              </Select>
            </div>
          </div>

          <div className="flex items-center gap-2 self-end sm:self-auto">
            <Button
              variant="subtle"
              size="sm"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={currentPage <= 1}
              className="transition-all"
            >
              ← Previous
            </Button>
            <span className="px-3 py-1.5 font-bold text-slate-900 font-mono">
              Page {currentPage} of {totalPages}
            </span>
            <Button
              variant="subtle"
              size="sm"
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={currentPage >= totalPages}
              className="transition-all"
            >
              Next →
            </Button>
          </div>
        </Card>
      )}
    </div>
  );
}
