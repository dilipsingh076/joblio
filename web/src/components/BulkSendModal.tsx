import { createPortal } from "react-dom";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  humanSeconds,
  streamBatch,
  type BatchItem,
  type Health,
  type Started,
} from "../api";
import { Badge, Button, IconButton, Modal } from "../primitives";
import { AccountSelect, useAccount } from "./AccountSelect";
import { useToast } from "./Toast";

export interface BulkSendRequest {
  jobIds: string[];
  seq: number;
}

export interface BulkSendModalProps {
  profileId: string;
  profileReady: boolean;
  request: BulkSendRequest | null;
  health?: Health;
  isCompany?: boolean;
  onRunningChange?: (running: boolean) => void;
  onFinished: () => void;
}

/** True the first time it is asked about this batch in this browser. */
function firstTimeSeen(batchId: string): boolean {
  const key = "joblio-interrupted-seen";
  try {
    if (localStorage.getItem(key) === batchId) return false;
    localStorage.setItem(key, batchId);
  } catch {
    // Without storage it is said again after a reload, which does no harm.
  }
  return true;
}

type ModalPhase = "loading" | "error" | "review" | "progress" | "result";

export function BulkSendModal({
  profileId,
  profileReady,
  request,
  health,
  isCompany = false,
  onRunningChange,
  onFinished,
}: BulkSendModalProps) {
  const { toast } = useToast();
  const [account, setAccount] = useAccount(health?.smtpAccounts);
  const [open, setOpen] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [reviewJobIds, setReviewJobIds] = useState<string[]>([]);
  const [previewSeq, setPreviewSeq] = useState(0);
  const [phase, setPhase] = useState<ModalPhase>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [previewBatch, setPreviewBatch] = useState<Started | null>(null);
  const [activeBatch, setActiveBatch] = useState<Started | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  const unsubRef = useRef<(() => void) | undefined>(undefined);
  const pollRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const mountedRef = useRef(true);
  const batchRef = useRef<Started | null>(null);
  batchRef.current = activeBatch;
  const phaseRef = useRef<ModalPhase>("loading");
  phaseRef.current = phase;
  const openRef = useRef(false);
  openRef.current = open;
  const profileIdRef = useRef(profileId);
  profileIdRef.current = profileId;
  const finishedNotifiedRef = useRef<string | null>(null);
  const lastHandledRequestSeqRef = useRef<number | null>(null);
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;
  const onRunningChangeRef = useRef(onRunningChange);
  onRunningChangeRef.current = onRunningChange;
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const stopWatching = useCallback(() => {
    unsubRef.current?.();
    unsubRef.current = undefined;
    if (pollRef.current !== undefined) {
      clearInterval(pollRef.current);
      pollRef.current = undefined;
    }
  }, []);

  const handleSnapshot = useCallback(
    (snapshot: Started, expectedProfile: string) => {
      if (!mountedRef.current || profileIdRef.current !== expectedProfile) return;
      if (snapshot.batch.profileId && snapshot.batch.profileId !== expectedProfile) return;
      batchRef.current = snapshot;
      setActiveBatch(snapshot);
      if (snapshot.batch.status !== "running") {
        stopWatching();
        setCancelling(false);
        setPhase("result");
        onRunningChangeRef.current?.(false);
        if (finishedNotifiedRef.current !== snapshot.batch.id) {
          finishedNotifiedRef.current = snapshot.batch.id;
          const parts = [`${snapshot.summary.sent} sent`];
          if (snapshot.summary.skipped > 0) parts.push(`${snapshot.summary.skipped} skipped`);
          if (snapshot.summary.failed > 0) parts.push(`${snapshot.summary.failed} failed`);
          const prefix =
            snapshot.batch.status === "cancelled" ? "Sending cancelled" : "Bulk send finished";
          toastRef.current(
            `${prefix}: ${parts.join(", ")}.`,
            snapshot.summary.failed > 0 || snapshot.batch.status === "cancelled"
              ? "info"
              : "success",
          );
          onFinishedRef.current();
        }
      }
    },
    [stopWatching],
  );

  const startPolling = useCallback(
    (id: string, expectedProfile: string) => {
      if (pollRef.current !== undefined) return;
      pollRef.current = setInterval(() => {
        void api
          .batch(id)
          .then((next) => handleSnapshot(next, expectedProfile))
          .catch(() => {
            stopWatching();
            if (mountedRef.current && profileIdRef.current === expectedProfile) {
              setCancelling(false);
            }
          });
      }, 2000);
    },
    [handleSnapshot, stopWatching],
  );

  const follow = useCallback(
    (id: string, expectedProfile: string) => {
      stopWatching();
      unsubRef.current = streamBatch(
        id,
        (snapshot) => handleSnapshot(snapshot, expectedProfile),
        () => {
          if (!mountedRef.current || profileIdRef.current !== expectedProfile) return;
          const current = batchRef.current;
          if (current?.batch.id === id && current.batch.status === "running") {
            startPolling(id, expectedProfile);
          }
        },
      );
    },
    [handleSnapshot, startPolling, stopWatching],
  );

  const handleMinimize = useCallback(() => {
    if (phaseRef.current !== "progress") return;
    setMinimized(true);
  }, []);

  const handleClose = useCallback(() => {
    if (phaseRef.current === "progress") {
      setMinimized(true);
      return;
    }
    stopWatching();
    setOpen(false);
    setMinimized(false);
    setReviewJobIds([]);
    setPreviewSeq(0);
    setPreviewBatch(null);
    batchRef.current = null;
    setActiveBatch(null);
    setErrorMessage(null);
    setSubmitting(false);
    setCancelling(false);
    setPhase("loading");
    finishedNotifiedRef.current = null;
    onRunningChangeRef.current?.(false);
  }, [stopWatching]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopWatching();
    };
  }, [stopWatching]);

  // On profile load/switch or page reload: clear previous profile's batch and resume any still-running send minimized.
  useEffect(() => {
    stopWatching();
    batchRef.current = null;
    setActiveBatch(null);
    setPreviewBatch(null);
    setReviewJobIds([]);
    setPreviewSeq(0);
    setOpen(false);
    setMinimized(false);
    setErrorMessage(null);
    setSubmitting(false);
    setCancelling(false);
    setPhase("loading");
    finishedNotifiedRef.current = null;
    onRunningChangeRef.current?.(false);

    if (!profileReady) return;
    let cancelled = false;
    const expectedProfile = profileId;

    void api
      .batches()
      .then(({ batches }) => {
        if (cancelled || !mountedRef.current || profileIdRef.current !== expectedProfile) return;
        if (batchRef.current !== null || openRef.current) return;
        const active = batches.find(
          (b) =>
            b.kind === "send" &&
            !b.dryRun &&
            b.status === "running" &&
            // Follow-up runs are shown in the Inbox.
            !b.items.some((item) => item.kind === "followup") &&
            (b.profileId ?? "me") === expectedProfile,
        );
        if (!active) {
          // Say once that the last bulk run was cut off, so it is not taken for finished.
          const last = batches.find((b) => !b.dryRun && !b.items.some((item) => item.kind === "followup"));
          if (last?.status === "interrupted" && firstTimeSeen(last.id)) {
            toastRef.current(
              `The last bulk ${last.kind === "draft" ? "drafting" : "send"} stopped when the app closed: ` +
                `${last.summary.sent} of ${last.summary.total} finished. Select the rest again to continue.`,
              "info",
            );
          }
          return;
        }
        const snapshot: Started = { batch: active, summary: active.summary };
        finishedNotifiedRef.current = null;
        batchRef.current = snapshot;
        setActiveBatch(snapshot);
        setPhase("progress");
        setOpen(true);
        setMinimized(true);
        onRunningChangeRef.current?.(true);
        follow(active.id, expectedProfile);
      })
      .catch(() => {
        // Ignore offline/initial fetch failures; user can retry manually.
      });

    return () => {
      cancelled = true;
    };
  }, [profileId, profileReady, follow, stopWatching]);

  // Handle open/reopen requests triggered by "Send selected" in views.
  useEffect(() => {
    if (!request) {
      lastHandledRequestSeqRef.current = null;
      return;
    }
    if (lastHandledRequestSeqRef.current === request.seq) return;
    lastHandledRequestSeqRef.current = request.seq;

    if (batchRef.current?.batch.status === "running") {
      setOpen(true);
      setMinimized(false);
      toastRef.current("A send batch is already running — showing its progress.", "info");
      return;
    }

    stopWatching();
    setReviewJobIds(request.jobIds);
    setOpen(true);
    setMinimized(false);
    setPreviewBatch(null);
    batchRef.current = null;
    setActiveBatch(null);
    setErrorMessage(null);
    setSubmitting(false);
    setCancelling(false);
    finishedNotifiedRef.current = null;
    onRunningChangeRef.current?.(false);

    if (request.jobIds.length === 0) {
      setPhase("error");
      setErrorMessage("Select at least one drafted email to send.");
    } else {
      setPhase("loading");
      setPreviewSeq((n) => n + 1);
    }
  }, [request, stopWatching]);

  // Run dry-run preview when a review opens (or when personal sender account changes during review).
  const idsKey = reviewJobIds.join(",");
  const effectiveAccount = isCompany ? "" : account;
  useEffect(() => {
    if (!open || reviewJobIds.length === 0 || previewSeq === 0) return;
    if (batchRef.current !== null || phaseRef.current === "progress" || phaseRef.current === "result") {
      return;
    }
    let cancelled = false;
    const expectedProfile = profileIdRef.current;
    setPhase("loading");
    setErrorMessage(null);
    setPreviewBatch(null);

    void api
      .send({
        targets: reviewJobIds.map((jobId) => ({ jobId, channels: ["email"] })),
        dryRun: true,
        account: effectiveAccount || undefined,
      })
      .then((res) => {
        if (cancelled || profileIdRef.current !== expectedProfile) return;
        if (batchRef.current !== null) return;
        setPreviewBatch(res);
        setPhase("review");
      })
      .catch((err) => {
        if (cancelled || profileIdRef.current !== expectedProfile) return;
        if (batchRef.current !== null) return;
        setErrorMessage(err instanceof Error ? err.message : "Could not build send preview.");
        setPhase("error");
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, idsKey, previewSeq, effectiveAccount]);

  if (!open) return null;

  const previewItems = previewBatch?.batch.items ?? [];
  const willSendItems = previewItems.filter((item) => item.wouldSend === true);
  const willSkipItems = previewItems.filter((item) => item.wouldSend !== true);
  const sendingArmed = health?.sendingArmed !== false;
  const canConfirm = willSendItems.length > 0 && sendingArmed && !submitting;

  const handleConfirmSend = async () => {
    if (!canConfirm) return;
    if (batchRef.current?.batch.status === "running") {
      setMinimized(false);
      return;
    }
    const expectedProfile = profileIdRef.current;
    setSubmitting(true);
    setErrorMessage(null);
    try {
      const started = await api.send({
        targets: willSendItems.map((item) => ({
          jobId: item.jobId,
          channels: ["email" as const],
          ...(item.previewHash ? { previewHash: item.previewHash } : {}),
        })),
        dryRun: false,
        confirm: true,
        account: isCompany ? undefined : account,
      });
      if (!mountedRef.current || profileIdRef.current !== expectedProfile) return;
      batchRef.current = started;
      setActiveBatch(started);
      if (started.batch.status === "running") {
        setPhase("progress");
        onRunningChangeRef.current?.(true);
        follow(started.batch.id, expectedProfile);
      } else {
        handleSnapshot(started, expectedProfile);
      }
    } catch (err) {
      if (!mountedRef.current || profileIdRef.current !== expectedProfile) return;
      const message = err instanceof Error ? err.message : "Could not start sending.";
      setErrorMessage(message);
      toast(message, "error");
    } finally {
      if (mountedRef.current && profileIdRef.current === expectedProfile) {
        setSubmitting(false);
      }
    }
  };

  const handleCancelBatch = async () => {
    const id = activeBatch?.batch.id;
    if (!id || activeBatch.batch.status !== "running") return;
    const expectedProfile = profileIdRef.current;
    setCancelling(true);
    try {
      await api.cancelBatch(id);
    } catch (err) {
      if (mountedRef.current && profileIdRef.current === expectedProfile) {
        setCancelling(false);
      }
      toast(err instanceof Error ? err.message : "Could not cancel batch.", "error");
    }
  };

  const statusBadge = (item: BatchItem) => {
    if (item.status === "sent") {
      return (
        <Badge tone="emerald" size="md" bordered className="shrink-0">
          Sent
        </Badge>
      );
    }
    if (item.status === "failed") {
      return (
        <Badge tone="rose" size="md" bordered className="shrink-0">
          Failed
        </Badge>
      );
    }
    if (item.status === "running") {
      return (
        <Badge tone="indigo" size="md" bordered className="shrink-0">
          Sending…
        </Badge>
      );
    }
    if (item.status === "skipped") {
      return (
        <Badge tone="slate" size="md" bordered className="shrink-0">
          Skipped
        </Badge>
      );
    }
    return (
      <Badge tone="muted" size="md" bordered className="shrink-0">
        Pending
      </Badge>
    );
  };

  const progressTotal = activeBatch?.summary.total ?? 0;
  const progressDone = progressTotal - (activeBatch?.summary.pending ?? 0);
  const progressPct =
    progressTotal > 0 ? Math.min(100, Math.round((progressDone / progressTotal) * 100)) : 0;
  const runningItem = activeBatch?.batch.items.find((item) => item.status === "running");
  const isCancelPending = Boolean(activeBatch?.batch.cancelRequested) || cancelling;

  if (minimized && activeBatch && (phase === "progress" || phase === "result")) {
    return createPortal(
      <div
        role="status"
        aria-live="polite"
        className={`fixed bottom-5 right-5 z-40 w-80 max-w-[calc(100vw-2.5rem)] rounded-2xl border bg-white shadow-2xl p-4 space-y-2.5 animate-fade-in ${
          phase === "result"
            ? activeBatch.summary.failed > 0
              ? "border-amber-300"
              : activeBatch.batch.status === "cancelled"
                ? "border-slate-300"
                : "border-emerald-200"
            : "border-slate-200"
        }`}
      >
        {phase === "progress" ? (
          <>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className="size-2 shrink-0 rounded-full bg-emerald-500 animate-pulse" />
                <p className="text-sm font-black text-slate-900 truncate">
                  Sending {progressDone} of {progressTotal}
                </p>
              </div>
              {activeBatch.summary.remainingSeconds > 0 && !isCancelPending && (
                <span className="shrink-0 text-[11px] font-semibold text-slate-500">
                  ~{humanSeconds(activeBatch.summary.remainingSeconds)}
                </span>
              )}
            </div>

            <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
              <div
                className="h-full rounded-full bg-emerald-600 transition-all duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </div>

            <div className="flex items-center justify-between gap-2 pt-0.5">
              <span className="text-[11px] font-semibold text-slate-500 truncate">
                {isCancelPending
                  ? "Stopping after current email…"
                  : runningItem
                    ? runningItem.label
                    : `${activeBatch.summary.sent} sent`}
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                <Button
                  variant="outline-danger"
                  size="xs-bold"
                  disabled={isCancelPending}
                  onClick={() => void handleCancelBatch()}
                >
                  {isCancelPending ? "Cancelling…" : "Cancel"}
                </Button>
                <Button
                  variant="dark"
                  size="xs-bold"
                  onClick={() => setMinimized(false)}
                >
                  Expand
                </Button>
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="space-y-1">
              <p className="text-sm font-black text-slate-900">
                {activeBatch.batch.status === "cancelled"
                  ? "Batch send cancelled"
                  : "Batch send complete"}
              </p>
              <p className="text-xs font-semibold flex flex-wrap items-center gap-1.5">
                <span className="text-emerald-700 font-bold">{activeBatch.summary.sent} sent</span>
                <span className="text-slate-300">·</span>
                <span
                  className={
                    activeBatch.summary.failed > 0 ? "text-rose-700 font-bold" : "text-slate-600"
                  }
                >
                  {activeBatch.summary.failed} failed
                </span>
                <span className="text-slate-300">·</span>
                <span className="text-slate-600">{activeBatch.summary.skipped} skipped</span>
              </p>
            </div>
            <div className="flex items-center justify-end gap-1.5 pt-0.5">
              <Button
                variant="outline-clean"
                size="xs-bold"
                onClick={handleClose}
              >
                Dismiss
              </Button>
              <Button
                variant="dark"
                size="xs-bold"
                onClick={() => setMinimized(false)}
              >
                View
              </Button>
            </div>
          </>
        )}
      </div>,
      document.body,
    );
  }

  const modalTitle =
    phase === "loading"
      ? "Checking selected emails…"
      : phase === "error"
        ? "Cannot send selected emails"
        : phase === "review"
          ? `Review & send (${willSendItems.length} ${willSendItems.length === 1 ? "email" : "emails"})`
          : phase === "progress"
            ? `Sending emails (${progressDone} of ${progressTotal})`
            : activeBatch?.batch.status === "cancelled"
              ? "Batch send cancelled"
              : "Batch send complete";

  const modalDescription =
    phase === "review"
      ? isCompany
        ? "Every message is checked against company.json, facts.md, suppression list, duplicates, and your daily limit."
        : "Nothing sends until you confirm below."
      : undefined;

  const footer = (
    <>
      {phase === "loading" && (
        <Button variant="outline-clean" size="compact" onClick={handleClose}>
          Close
        </Button>
      )}

      {phase === "error" && (
        <Button variant="dark" size="compact" onClick={handleClose}>
          Close
        </Button>
      )}

      {phase === "review" && (
        <>
          <Button variant="outline-clean" size="compact" onClick={handleClose}>
            Cancel
          </Button>
          <Button
            variant="success-fade"
            size="compact-strong"
            disabled={!canConfirm}
            onClick={() => void handleConfirmSend()}
          >
            {submitting
              ? "Starting…"
              : `Send ${willSendItems.length} ${willSendItems.length === 1 ? "email" : "emails"}`}
          </Button>
        </>
      )}

      {phase === "progress" && (
        <Button
          variant="outline-danger"
          size="compact"
          disabled={isCancelPending}
          onClick={() => void handleCancelBatch()}
        >
          {isCancelPending ? "Cancelling…" : "Cancel remaining"}
        </Button>
      )}

      {phase === "result" && (
        <Button variant="dark" size="compact-wide" onClick={handleClose}>
          Done
        </Button>
      )}
    </>
  );

  return (
    <Modal
      open
      onClose={handleClose}
      size="3xl"
      headerAlign="center"
      closeOnEscape={phase !== "progress"}
      closeOnOverlayClick={phase !== "progress"}
      closeTitle={phase === "progress" ? "Minimize" : "Close"}
      closeButtonVariant="ghost"
      closeButtonSize="md"
      title={modalTitle}
      description={modalDescription}
      descriptionClassName="text-xs text-slate-600 mt-0.5"
      headerRight={
        phase === "progress" ? (
          <IconButton
            variant="ghost"
            size="md"
            onClick={handleMinimize}
            aria-label="Minimize"
            title="Minimize"
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 12h14" />
            </svg>
          </IconButton>
        ) : undefined
      }
      overlayClassName="animate-fade-in"
      headerClassName="border-b border-slate-100 bg-slate-50/70"
      bodyClassName="p-6 space-y-5"
      footer={footer}
    >
      {phase === "loading" && (
        <div className="py-12 text-center space-y-3">
          <div className="inline-block size-8 rounded-full border-3 border-emerald-200 border-t-emerald-600 animate-spin" />
          <p className="text-sm font-semibold text-slate-600">
            Preparing exact previews for {reviewJobIds.length} selected{" "}
            {reviewJobIds.length === 1 ? "item" : "items"}…
          </p>
        </div>
      )}

      {phase === "error" && (
        <div className="p-4 rounded-2xl border border-rose-200 bg-rose-50 text-sm text-rose-800 whitespace-pre-wrap">
          {errorMessage || "Could not prepare selected emails."}
        </div>
      )}

      {phase === "review" && (
        <>
          {/* Sender mailbox bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-2xl bg-slate-50 border border-slate-200 text-xs">
            {isCompany ? (
              <div className="flex flex-wrap items-center gap-2 text-slate-700">
                <span className="font-bold">Send from:</span>
                <span className="font-mono font-semibold text-slate-900">
                  {health?.mailboxFrom ||
                    (health?.mailboxId ? `Mailbox ${health.mailboxId}` : "Company mailbox")}
                </span>
                {typeof health?.dailyLimit === "number" && health.dailyLimit > 0 && (
                  <span className="px-2 py-0.5 rounded-md bg-white border border-slate-200 text-slate-600 font-semibold">
                    {health.sentToday ?? 0} / {health.dailyLimit} used today
                  </span>
                )}
              </div>
            ) : health?.smtpAccounts && health.smtpAccounts.length > 0 ? (
              <AccountSelect
                accounts={health.smtpAccounts}
                value={account}
                onChange={setAccount}
              />
            ) : (
              <span className="font-semibold text-slate-600">
                {health?.smtp ? `Send from: ${health.smtp}` : "SMTP mailbox"}
              </span>
            )}

            <span className="text-slate-600 font-semibold">
              {willSendItems.length} will send · {willSkipItems.length} will skip
            </span>
          </div>

          {!sendingArmed && (
            <div className="p-3.5 rounded-2xl border border-amber-300 bg-amber-50 text-xs text-amber-900 font-semibold">
              {isCompany
                ? health?.mailboxProblem ||
                  "Sending is disabled. Set ALLOW_SEND=1 and configure your company mailbox (2–5) in .env."
                : "Sending is disabled. Set ALLOW_SEND=1 and configure SMTP credentials in .env."}
            </div>
          )}

          {errorMessage && (
            <div className="p-3.5 rounded-2xl border border-rose-200 bg-rose-50 text-xs text-rose-800 font-semibold whitespace-pre-wrap">
              {errorMessage}
            </div>
          )}

          {/* Will send list */}
          <section className="space-y-2.5">
            <h3 className="text-sm font-black text-emerald-900">
              Will send ({willSendItems.length})
            </h3>
            {willSendItems.length === 0 ? (
              <p className="p-4 rounded-xl border border-slate-200 bg-slate-50 text-xs text-slate-600">
                None of the selected items can be sent right now. Check the skipped reasons below.
              </p>
            ) : (
              <ul className="space-y-2">
                {willSendItems.map((item) => (
                  <li
                    key={item.jobId}
                    className="rounded-xl border border-emerald-200 bg-emerald-50/40 p-3 space-y-1.5"
                  >
                    <div className="flex items-start justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <p className="font-bold text-slate-900 truncate">
                          {item.subject || "(No subject)"}
                        </p>
                        <p className="text-slate-600 truncate">
                          To: <span className="font-mono text-emerald-800 font-semibold">{item.to}</span>
                          {item.label ? ` · ${item.label}` : ""}
                        </p>
                      </div>
                      <Badge tone="emerald" size="md" strong className="shrink-0">
                        Ready
                      </Badge>
                    </div>
                    {item.body && (
                      <details className="text-xs">
                        <summary className="cursor-pointer font-semibold text-indigo-700 hover:text-indigo-900 select-none">
                          View exact body
                        </summary>
                        <div className="mt-2 rounded-lg border border-slate-200 bg-white p-3 space-y-1.5">
                          {item.from && (
                            <p className="text-[11px] text-slate-500 font-mono border-b border-slate-100 pb-1">
                              From: {item.from}
                            </p>
                          )}
                          <pre className="whitespace-pre-wrap break-words font-sans text-xs text-slate-800 leading-relaxed">
                            {item.body}
                          </pre>
                        </div>
                      </details>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* Will be skipped list */}
          {willSkipItems.length > 0 && (
            <section className="space-y-2.5">
              <h3 className="text-sm font-black text-slate-800">
                Will be skipped ({willSkipItems.length})
              </h3>
              <ul className="space-y-1.5">
                {willSkipItems.map((item) => (
                  <li
                    key={`skip-${item.jobId}-${item.kind}`}
                    className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs flex items-start justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <p className="font-bold text-slate-900 truncate">{item.label}</p>
                      <p className="text-slate-600 mt-0.5 whitespace-pre-wrap">
                        {item.detail || "Skipped"}
                      </p>
                    </div>
                    <Badge tone="neutral" size="md" strong className="shrink-0">
                      Skip
                    </Badge>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}

      {phase === "progress" && activeBatch && (
        <div className="space-y-4">
          <div className="rounded-2xl border border-indigo-200 bg-indigo-50/80 p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-bold text-indigo-950">
                {runningItem
                  ? `Sending: ${runningItem.label}`
                  : isCancelPending
                    ? "Stopping after the current email finishes…"
                    : "Preparing next email…"}
              </p>
              {activeBatch.summary.remainingSeconds > 0 && !isCancelPending && (
                <span className="text-xs font-semibold text-indigo-800">
                  ~{humanSeconds(activeBatch.summary.remainingSeconds)} remaining
                </span>
              )}
            </div>
            <div className="h-2.5 rounded-full bg-indigo-100 overflow-hidden">
              <div
                className="h-full rounded-full bg-emerald-600 transition-all duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs font-semibold">
              <span className="text-emerald-700">{activeBatch.summary.sent} sent</span>
              <span className="text-slate-600">{activeBatch.summary.skipped} skipped</span>
              <span className="text-rose-700">{activeBatch.summary.failed} failed</span>
              <span className="text-slate-500">{activeBatch.summary.pending} remaining</span>
            </div>
          </div>

          <ul className="space-y-1.5 max-h-80 overflow-y-auto">
            {activeBatch.batch.items.map((item) => (
              <li
                key={`${item.jobId}-${item.kind}`}
                className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <p className="font-bold text-slate-900 truncate">{item.label}</p>
                  {item.to && (
                    <p className="text-[11px] text-slate-500 font-mono truncate">{item.to}</p>
                  )}
                  {item.detail && item.status !== "running" && (
                    <p className="text-[11px] text-slate-600 truncate mt-0.5">{item.detail}</p>
                  )}
                </div>
                {statusBadge(item)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {phase === "result" && activeBatch && (
        <div className="space-y-4">
          <div
            className={`rounded-2xl border p-4 text-xs font-semibold flex flex-wrap items-center gap-3 ${
              activeBatch.summary.failed > 0
                ? "border-amber-300 bg-amber-50 text-amber-950"
                : activeBatch.batch.status === "cancelled"
                  ? "border-slate-300 bg-slate-50 text-slate-800"
                  : "border-emerald-200 bg-emerald-50 text-emerald-950"
            }`}
          >
            <span className="text-emerald-700 font-black">{activeBatch.summary.sent} sent</span>
            <span>·</span>
            <span className="text-slate-700">{activeBatch.summary.skipped} skipped</span>
            <span>·</span>
            <span className={activeBatch.summary.failed > 0 ? "text-rose-700 font-black" : "text-slate-700"}>
              {activeBatch.summary.failed} failed
            </span>
          </div>

          <ul className="space-y-1.5">
            {activeBatch.batch.items.map((item) => (
              <li
                key={`${item.jobId}-${item.kind}`}
                className="rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-xs flex items-start justify-between gap-3"
              >
                <div className="min-w-0">
                  <p className="font-bold text-slate-900 truncate">{item.label}</p>
                  {item.to && (
                    <p className="text-[11px] text-slate-500 font-mono truncate">{item.to}</p>
                  )}
                  {item.detail && (
                    <p
                      className={`mt-0.5 whitespace-pre-wrap ${
                        item.status === "failed" ? "text-rose-700" : "text-slate-600"
                      }`}
                    >
                      {item.detail}
                    </p>
                  )}
                </div>
                {statusBadge(item)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Modal>
  );
}
