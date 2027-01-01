import { useEffect, useMemo, useRef, useState } from "react";
import { buildChatEntries } from "@shared/outreach-chats";
import { api, streamBatch, type FollowUps, type Health, type Job, type OutreachContact, type Started } from "../api";
import { AccountSelect, useAccount } from "../components/AccountSelect";
import type { TabKey } from "../components/Header";
import { ChatInbox } from "../components/ChatInbox";
import { useToast } from "../components/Toast";
import { Badge, Button, Card, Tabs, type BadgeTone } from "../primitives";

interface InboxViewProps {
  jobs: Job[];
  health?: Health;
  isCompany?: boolean;
  onRefresh: () => void;
  onSelectJob?: (job: Job) => void;
  onNavigate?: (tab: TabKey) => void;
}

type InboxTab = "replies" | "followups" | "bounces";


function jobTitle(job: Pick<Job, "company" | "role">): string {
  const company = job.company?.trim();
  return company ? `${company} — ${job.role}` : job.role;
}


function formatDate(iso?: string): string {
  if (!iso) return "Recently";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Recently";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function formatRelative(iso?: string): string {
  if (!iso) return "Recent";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "Recent";
  const diffMin = Math.floor((Date.now() - ms) / 60_000);
  if (diffMin < 1) return "Just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return "Yesterday";
  if (diffDay < 14) return `${diffDay}d ago`;
  return formatDate(iso);
}

function formatDuration(totalSeconds: number): string {
  if (totalSeconds < 60) return `${Math.max(1, Math.round(totalSeconds))}s`;
  const mins = Math.ceil(totalSeconds / 60);
  return `~${mins} min`;
}

export function InboxView({ jobs, health, onRefresh, onSelectJob, onNavigate, isCompany = false }: InboxViewProps) {
  const [account, setAccount] = useAccount(health?.smtpAccounts);
  const { toast } = useToast();

  const [activeTab, setActiveTab] = useState<InboxTab>("replies");
  const [bounceSearch, setBounceSearch] = useState("");

  const [scanning, setScanning] = useState(false);
  const [followUps, setFollowUps] = useState<FollowUps | null>(null);
  const [outreachContacts, setOutreachContacts] = useState<OutreachContact[]>([]);
  const [loadingFollowUps, setLoadingFollowUps] = useState(true);
  const [sendingFollowUps, setSendingFollowUps] = useState(false);
  /** The live follow-up run going on now, or the last one if the app closed during it. */
  const [run, setRun] = useState<Started | null>(null);
  const stopWatchingRef = useRef<(() => void) | null>(null);
  const [dryRunFollowUps, setDryRunFollowUps] = useState(true);
  const [confirmLiveSend, setConfirmLiveSend] = useState(false);
  const [notifPermission, setNotifPermission] = useState<NotificationPermission | "unsupported">(() =>
    typeof Notification === "undefined" ? "unsupported" : Notification.permission,
  );

  // Composer / Reply Helper state




  const bouncedJobs = useMemo(
    () =>
      jobs
        .filter((j) => Boolean(j.bouncedAt))
        .sort((a, b) => (Date.parse(b.bouncedAt ?? "") || 0) - (Date.parse(a.bouncedAt ?? "") || 0)),
    [jobs],
  );

  const filteredBounces = useMemo(() => {
    const q = bounceSearch.trim().toLowerCase();
    if (!q) return bouncedJobs;
    return bouncedJobs.filter((job) =>
      [job.contactEmail, job.company, job.role].filter(Boolean).some((v) => v!.toLowerCase().includes(q)),
    );
  }, [bouncedJobs, bounceSearch]);


  const jobsById = useMemo(() => new Map(jobs.map((j) => [j.id, j])), [jobs]);
  const accountsById = useMemo(
    () => new Map((health?.smtpAccounts ?? []).map((a) => [a.id, a.from])),
    [health?.smtpAccounts],
  );
  const showMailboxBadge = (health?.smtpAccounts?.length ?? 0) > 1;
  const waitDays = followUps?.waitDays ?? health?.followUpAfterDays ?? 7;

  const loadFollowUps = async () => {
    setLoadingFollowUps(true);
    try {
      const data = await api.followUps();
      setFollowUps(data);
    } catch {
      // Keep the inbox usable even if follow-ups fails to load.
    } finally {
      setLoadingFollowUps(false);
    }
  };

  const loadOutreach = async () => {
    if (isCompany) {
      setOutreachContacts([]);
      return;
    }
    try {
      const data = await api.outreach();
      setOutreachContacts(data.contacts ?? []);
    } catch {
      // Keep the inbox usable even if outreach fails to load.
    }
  };

  /** Follows a run on the server. Leaving or reloading the page does not stop it. */
  const watchRun = (started: Started) => {
    stopWatchingRef.current?.();
    setRun(started);
    stopWatchingRef.current = streamBatch(started.batch.id, (snapshot) => {
      if (snapshot.batch.status === "running") {
        setRun(snapshot);
        return;
      }
      setRun(null);
      const { sent, skipped, failed } = snapshot.summary;
      const parts = [`${sent} sent`];
      if (skipped > 0) parts.push(`${skipped} skipped`);
      if (failed > 0) parts.push(`${failed} failed`);
      const title = snapshot.batch.status === "cancelled" ? "Follow-ups stopped" : "Follow-ups finished";
      toast(`${title}: ${parts.join(", ")}.`, failed > 0 || snapshot.batch.status === "cancelled" ? "info" : "success");
      onRefresh();
      void loadFollowUps();
    });
  };

  useEffect(() => {
    let left = false;
    setRun(null);
    void loadFollowUps();
    void loadOutreach();
    // Pick up a run that was started before this page was opened.
    void api
      .batches()
      .then(({ batches }) => {
        const last = batches.find((b) => !b.dryRun && b.items.some((item) => item.kind === "followup"));
        if (left || stopWatchingRef.current || !last) return;
        const found: Started = { batch: last, summary: last.summary };
        if (last.status === "running") watchRun(found);
        else if (last.status === "interrupted") setRun(found);
      })
      .catch(() => {
        // The list still works without the progress line.
      });
    return () => {
      left = true;
      stopWatchingRef.current?.();
      stopWatchingRef.current = null;
    };
  }, [isCompany]);




  useEffect(() => {
    setConfirmLiveSend(false);
  }, [dryRunFollowUps, account, activeTab]);


  const inboxStatus: { label: string; tone: BadgeTone; dot: string } = (() => {
    if (health?.inbox === false) {
      return {
        label: "Not configured",
        tone: "amber-deep",
        dot: "bg-amber-500",
      };
    }
    if (health?.inboxLastScan?.error) {
      return {
        label: "Scan failed",
        tone: "rose",
        dot: "bg-rose-500",
      };
    }
    return {
      label: "IMAP connected",
      tone: "emerald",
      dot: "bg-emerald-500",
    };
  })();

  const copyText = (value: string, label: string) => {
    void navigator.clipboard.writeText(value);
    toast(`${label} copied.`, "success");
  };

  const handleScanInbox = async () => {
    setScanning(true);
    try {
      const res = await api.scanInbox();
      toast(
        `Scanned ${res.scanned} messages — found ${res.replies.length} replies and ${res.bounces.length} bounces.` +
          (res.failed?.length ? ` Not complete: ${res.failed.join(" ")}` : ""),
        res.failed?.length ? "error" : "success",
      );
      onRefresh();
      void loadFollowUps();
      void loadOutreach();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Inbox scan failed.", "error");
      onRefresh();
    } finally {
      setScanning(false);
    }
  };

  const handleSendFollowUps = async () => {
    const dueCount = followUps?.due.length ?? 0;
    if (dueCount === 0) return;

    if (!dryRunFollowUps && !confirmLiveSend) {
      setConfirmLiveSend(true);
      return;
    }

    if (isCompany && dryRunFollowUps) {
      const preview = followUps?.preview;
      if (preview) window.alert(`Preview (first of ${dueCount})\n\nSubject: ${preview.subject}\n\n${preview.body}`);
      return;
    }

    setSendingFollowUps(true);
    setConfirmLiveSend(false);
    try {
      const started = await api.sendFollowUps(dryRunFollowUps, isCompany ? undefined : account);
      if (dryRunFollowUps) {
        toast(`Started rehearsal for ${dueCount} follow-up${dueCount === 1 ? "" : "s"}.`, "success");
      } else {
        watchRun(started);
      }
      onRefresh();
      void loadFollowUps();
      void loadOutreach();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to send follow-ups.", "error");
    } finally {
      setSendingFollowUps(false);
    }
  };

  const handleStopRun = async () => {
    if (!run) return;
    try {
      await api.cancelBatch(run.batch.id);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not stop the run.", "error");
    }
  };

  const chatCount = useMemo(
    () => buildChatEntries(jobs, isCompany ? undefined : outreachContacts, isCompany).length,
    [jobs, outreachContacts, isCompany],
  );

  const dueFollowUps = followUps?.due ?? [];
  const nextFollowUp = followUps?.next;
  const runActive = run?.batch.status === "running";
  const selectedAccountLabel = accountsById.get(account) ?? "selected mailbox";
  const delaySeconds = health?.defaultDelaySeconds ?? 20;
  const estimatedFollowUpSeconds =
    dueFollowUps.length * 2 + Math.max(0, dueFollowUps.length - 1) * delaySeconds;

  return (
    <div className="space-y-4 animate-fade-in">
      {/* Header */}
      <Card variant="elevated" radius="3xl" padding="none" className="p-5 sm:p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-center gap-3.5 min-w-0">
          <div className="size-11 rounded-2xl bg-indigo-50 border border-indigo-200/80 text-indigo-600 flex items-center justify-center shrink-0">
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
            </svg>
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-2xl font-black text-slate-900 tracking-tight">Inbox</h1>
              <Badge tone={inboxStatus.tone} size="pill-bold" bordered className="inline-flex items-center gap-1.5">
                <span className={`size-1.5 rounded-full ${inboxStatus.dot}`} />
                {inboxStatus.label}
              </Badge>
              {!isCompany && showMailboxBadge && (
                <Badge tone="neutral" size="pill-bold" bordered>
                  {health?.smtpAccounts?.length} mailboxes
                </Badge>
              )}
            </div>
            <p className="text-xs text-slate-500 mt-0.5 truncate">
              {isCompany
                ? "Replies, bounces and follow-ups from the company mailbox."
                : health?.inbox === false
                ? "Add SMTP credentials in .env to check replies and bounces automatically."
                : health?.inboxLastScan
                  ? `Auto-checks every 30 min · Last checked ${formatRelative(health.inboxLastScan.at)}`
                  : "Auto-checks every 30 minutes while Joblio is running."}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          {onNavigate && (
            <Button
              variant="neutral"
              size="none"
              onClick={() => onNavigate("pipeline")}
              className="px-4 py-2.5 rounded-xl text-xs font-bold transition-colors"
            >
              Pipeline
            </Button>
          )}
          <Button
            variant="primary-solid"
            size="none"
            onClick={() => void handleScanInbox()}
            disabled={scanning || (!isCompany && health?.inbox === false)}
            className="px-4 py-2.5 rounded-xl text-xs font-black shadow-sm shadow-indigo-500/20 transition-all inline-flex items-center gap-2"
          >
            <svg className={`w-4 h-4 ${scanning ? "animate-spin" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
            <span>{scanning ? "Scanning…" : "Scan mailbox"}</span>
          </Button>
        </div>
      </Card>

      {/* Error banner if last scan failed */}
      {(!isCompany || health?.inbox) && health?.inboxLastScan?.error && (
        <div className="p-4 rounded-2xl bg-rose-50 border border-rose-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="text-xs text-rose-800">
            <span className="font-black">Last mailbox scan had a problem:</span> {health.inboxLastScan.error}
          </div>
          <button
            type="button"
            onClick={() => void handleScanInbox()}
            disabled={scanning}
            className="px-3 py-1.5 rounded-xl text-xs font-bold bg-white hover:bg-rose-100 border border-rose-300 text-rose-800 shrink-0 cursor-pointer"
          >
            Retry scan
          </button>
        </div>
      )}

      {/* Section Tabs + Shortcut hint */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs.List tone="slate-compact">
          {(
            [
              { key: "replies", label: "Chats", count: chatCount },
              { key: "followups", label: "Follow-ups", count: dueFollowUps.length },
              { key: "bounces", label: "Bounces", count: bouncedJobs.length },
            ] as const
          ).map((tab) => (
            <Tabs.Tab
              key={tab.key}
              tone="slate-compact"
              active={activeTab === tab.key}
              onClick={() => setActiveTab(tab.key)}
              className="whitespace-nowrap"
              badge={
                <Badge
                  tone={activeTab === tab.key ? "indigo" : "slate-soft"}
                  size="count"
                >
                  {tab.count}
                </Badge>
              }
            >
              {tab.label}
            </Tabs.Tab>
          ))}
        </Tabs.List>

        {activeTab === "replies" && notifPermission === "default" && (
          <Button
            variant="outline-ghost"
            size="xs-xl"
            onClick={() => {
              if (typeof Notification === "undefined") return;
              void Notification.requestPermission().then((permission) => setNotifPermission(permission));
            }}
            className="bg-white transition-colors"
          >
            Turn on notifications
          </Button>
        )}
      </div>

      {activeTab === "replies" && (
        <ChatInbox
          jobs={jobs}
          outreachContacts={isCompany ? undefined : outreachContacts}
          isCompany={isCompany}
          onRefresh={onRefresh}
          onSelectJob={onSelectJob}
        />
      )}

      {/* TAB 2: Follow-ups */}
      {activeTab === "followups" && (
        <section className="p-5 sm:p-6 rounded-3xl bg-white border border-slate-200/80 shadow-sm space-y-5">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-black text-slate-900">
                Follow-ups due after {waitDays} days silent
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Polite follow-up messages for applications with no reply or bounce yet.
              </p>
            </div>

            {dueFollowUps.length > 0 && (
              <div className="flex flex-wrap items-center gap-3">
                {!isCompany && <AccountSelect accounts={health?.smtpAccounts} value={account} onChange={setAccount} />}
                <label className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-slate-50 border border-slate-200 text-xs font-bold text-slate-700 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={dryRunFollowUps}
                    onChange={(e) => setDryRunFollowUps(e.target.checked)}
                    className="rounded text-indigo-600 focus:ring-indigo-500"
                  />
                  <span>Dry run</span>
                </label>
                <Button
                  variant="primary-solid"
                  size="compact-black"
                  onClick={() => void handleSendFollowUps()}
                  disabled={sendingFollowUps || runActive || (!dryRunFollowUps && health?.sendingArmed === false)}
                  className="shadow-sm shadow-indigo-500/20 transition-colors"
                >
                  {sendingFollowUps
                    ? "Sending…"
                    : dryRunFollowUps
                      ? `Preview run (${dueFollowUps.length})`
                      : `Send follow-ups (${dueFollowUps.length})`}
                </Button>
              </div>
            )}
          </div>

          {run && (runActive || dueFollowUps.length > 0) && (
            <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-700 flex items-center justify-between gap-3">
              <span>
                {runActive
                  ? `Sending follow-ups: ${run.summary.total - run.summary.pending} of ${run.summary.total} done. You can leave this page.`
                  : `The last run stopped when the app closed: ${run.summary.sent} of ${run.summary.total} were sent. The rest are still listed below.`}
              </span>
              {runActive && (
                <Button
                  variant="outline-clean"
                  size="xs-xl"
                  onClick={() => void handleStopRun()}
                  disabled={run.batch.cancelRequested}
                >
                  {run.batch.cancelRequested ? "Stopping…" : "Stop"}
                </Button>
              )}
            </div>
          )}

          {!dryRunFollowUps && health?.sendingArmed === false && dueFollowUps.length > 0 && (
            <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-xs font-semibold text-amber-900">
              Live sending is currently turned off (<code className="font-mono">ALLOW_SEND=1</code> is not active in <code className="font-mono">.env</code>). Use <span className="font-bold">Dry run</span> to preview instead.
            </div>
          )}

          {confirmLiveSend && !dryRunFollowUps && (
            <div className="p-4 rounded-2xl bg-amber-50 border border-amber-300 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-xs text-amber-950">
                Send <span className="font-black">{dueFollowUps.length}</span> real follow-up email{dueFollowUps.length === 1 ? "" : "s"} from{" "}
                <span className="font-mono font-bold">{isCompany ? "the company mailbox" : selectedAccountLabel}</span> ({formatDuration(estimatedFollowUpSeconds)} paced at {delaySeconds}s gap)?
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setConfirmLiveSend(false)}
                  className="px-3 py-1.5 rounded-xl text-xs font-bold bg-white border border-amber-300 text-amber-900 hover:bg-amber-100 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handleSendFollowUps()}
                  className="px-3.5 py-1.5 rounded-xl text-xs font-black bg-amber-600 hover:bg-amber-700 text-white cursor-pointer"
                >
                  Yes, send now
                </button>
              </div>
            </div>
          )}

          {loadingFollowUps ? (
            <div className="space-y-2.5 animate-pulse">
              <div className="h-16 rounded-2xl bg-slate-100" />
              <div className="h-16 rounded-2xl bg-slate-100" />
            </div>
          ) : dueFollowUps.length === 0 ? (
            <div className="py-12 px-6 text-center rounded-2xl bg-slate-50 border border-dashed border-slate-200 space-y-1.5">
              <p className="text-sm font-bold text-slate-900">You&apos;re all caught up</p>
              <p className="text-xs text-slate-500">
                {nextFollowUp
                  ? `Next follow-up due: "${nextFollowUp.role}" in ${nextFollowUp.inDays} day${nextFollowUp.inDays === 1 ? "" : "s"}.`
                  : `No applications have waited more than ${waitDays} days for a reply yet.`}
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {dueFollowUps.map((item) => {
                const job = jobsById.get(item.id);
                const sentFromLabel = job?.sentFrom ? accountsById.get(job.sentFrom) : undefined;
                return (
                  <div
                    key={item.id}
                    className="p-4 rounded-2xl border border-slate-200/80 bg-slate-50/50 hover:border-slate-300 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-bold text-slate-900 truncate">{item.role}</div>
                      <div className="flex items-center gap-2 flex-wrap mt-0.5 text-xs text-slate-500">
                        {item.address && (
                          <button
                            type="button"
                            onClick={() => copyText(item.address!, "Email address")}
                            className="font-mono text-slate-700 hover:text-indigo-700 break-all cursor-pointer text-left"
                            title="Click to copy"
                          >
                            {item.address}
                          </button>
                        )}
                        {showMailboxBadge && sentFromLabel && (
                          <span className="px-2 py-0.5 rounded-md bg-white border border-slate-200 text-slate-600 font-mono text-[11px]">
                            sent via {sentFromLabel}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <Badge tone="amber-deep" size="pill-xs-bold" bordered>
                        {item.daysWaiting}d waiting
                      </Badge>
                      {onSelectJob && job && (
                        <Button
                          variant="outline-clean"
                          size="xs-xl"
                          onClick={() => onSelectJob(job)}
                        >
                          Open job
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* TAB 3: Bounces */}
      {activeTab === "bounces" && (
        <section className="p-5 sm:p-6 rounded-3xl bg-white border border-slate-200/80 shadow-sm space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-black text-slate-900">Bounced email addresses</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Undeliverable addresses detected in your mailbox. Joblio permanently blocks these so they are never emailed again.
              </p>
            </div>
            {bouncedJobs.length > 0 && (
              <div className="flex items-center gap-2 flex-wrap">
                {bouncedJobs.length > 3 && (
                  <input
                    type="search"
                    value={bounceSearch}
                    onChange={(e) => setBounceSearch(e.target.value)}
                    placeholder="Filter bounces…"
                    className="px-3 py-1.5 rounded-xl border border-slate-200 bg-slate-50 text-xs text-slate-900 focus:bg-white focus:border-indigo-500 focus:outline-none"
                  />
                )}
                <Button
                  variant="neutral"
                  size="xs-xl"
                  onClick={() =>
                    copyText(
                      bouncedJobs.map((j) => j.contactEmail).filter(Boolean).join("\n"),
                      `${bouncedJobs.length} bounced addresses`,
                    )
                  }
                >
                  Copy all
                </Button>
              </div>
            )}
          </div>

          {bouncedJobs.length === 0 ? (
            <div className="py-12 px-6 text-center rounded-2xl bg-slate-50 border border-dashed border-slate-200 space-y-1.5">
              <p className="text-sm font-bold text-slate-900">No bounces recorded</p>
              <p className="text-xs text-slate-500">
                If any sent application bounces, it will show up here automatically after a mailbox scan.
              </p>
            </div>
          ) : filteredBounces.length === 0 ? (
            <div className="py-8 px-6 text-center rounded-2xl bg-slate-50 border border-dashed border-slate-200 text-xs text-slate-500">
              No bounced addresses match &ldquo;{bounceSearch}&rdquo;.
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredBounces.map((job) => (
                <div
                  key={job.id}
                  className="p-4 rounded-2xl border border-rose-200/80 bg-rose-50/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <button
                      type="button"
                      onClick={() => job.contactEmail && copyText(job.contactEmail, "Email address")}
                      className="text-xs font-mono font-bold text-rose-800 hover:text-rose-950 break-all cursor-pointer text-left"
                      title="Click to copy"
                    >
                      {job.contactEmail}
                    </button>
                    <div className="text-xs text-slate-600 mt-0.5">{jobTitle(job)}</div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-white text-rose-700 border border-rose-200">
                      Bounced {formatDate(job.bouncedAt)}
                    </span>
                    {onSelectJob && (
                      <Button
                        variant="outline-clean"
                        size="xs-xl"
                        onClick={() => onSelectJob(job)}
                      >
                        Open job
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
