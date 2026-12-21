import { useCallback, useEffect, useRef, useState } from "react";
import {
  MAX_DRAFT_BATCH_SIZE,
  api,
  humanSeconds,
  streamBatch,
  type Job,
  type Started,
} from "../api";
import { useToast } from "./Toast";
import { Button } from "../primitives";

export function isDraftableJob(job: Job): boolean {
  return job.status === "NEW" || job.status === "DRAFTED";
}

export interface BulkDraftController {
  batchState: Started | null;
  starting: boolean;
  cancelling: boolean;
  running: boolean;
  startDraft: (jobIds: string[], options: { force: boolean }) => Promise<boolean>;
  cancel: () => Promise<void>;
  dismiss: () => void;
}

export function useBulkDraft(onFinished?: () => void): BulkDraftController {
  const { toast } = useToast();
  const [batchState, setBatchState] = useState<Started | null>(null);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  const unsubRef = useRef<(() => void) | undefined>(undefined);
  const pollRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const mountedRef = useRef(true);
  const notifiedIdRef = useRef<string | null>(null);
  const batchStateRef = useRef<Started | null>(null);
  batchStateRef.current = batchState;
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;

  const stopWatching = useCallback(() => {
    unsubRef.current?.();
    unsubRef.current = undefined;
    if (pollRef.current !== undefined) {
      clearInterval(pollRef.current);
      pollRef.current = undefined;
    }
  }, []);

  const handleSnapshot = useCallback(
    (snapshot: Started) => {
      if (!mountedRef.current) return;
      batchStateRef.current = snapshot;
      setBatchState(snapshot);
      if (snapshot.batch.status !== "running") {
        stopWatching();
        setCancelling(false);
        if (notifiedIdRef.current !== snapshot.batch.id) {
          notifiedIdRef.current = snapshot.batch.id;
          const succeeded = snapshot.summary.sent;
          const failed = snapshot.summary.failed;
          const skipped = snapshot.summary.skipped;
          const prefix =
            snapshot.batch.status === "cancelled" ? "Drafting cancelled" : "Drafting finished";
          const parts = [`${succeeded} succeeded`];
          if (skipped > 0) parts.push(`${skipped} skipped`);
          if (failed > 0) parts.push(`${failed} failed`);
          toast(
            `${prefix}: ${parts.join(", ")}.`,
            failed > 0 || snapshot.batch.status === "cancelled" ? "info" : "success",
          );
          onFinishedRef.current?.();
        }
      }
    },
    [stopWatching, toast],
  );

  const startPolling = useCallback(
    (id: string) => {
      if (pollRef.current !== undefined) return;
      pollRef.current = setInterval(() => {
        void api
          .batch(id)
          .then((next) => {
            handleSnapshot(next);
          })
          .catch(() => {
            stopWatching();
            if (mountedRef.current) {
              setCancelling(false);
            }
          });
      }, 2000);
    },
    [handleSnapshot, stopWatching],
  );

  const follow = useCallback(
    (id: string) => {
      stopWatching();
      unsubRef.current = streamBatch(
        id,
        (snapshot) => {
          handleSnapshot(snapshot);
        },
        () => {
          if (!mountedRef.current) return;
          // If the stream closed before we saw a terminal snapshot, fall back to polling.
          const current = batchStateRef.current;
          if (current?.batch.id === id && current.batch.status === "running") {
            startPolling(id);
          }
        },
      );
    },
    [handleSnapshot, startPolling, stopWatching],
  );

  useEffect(() => {
    mountedRef.current = true;
    void api
      .batches()
      .then(({ batches }) => {
        if (!mountedRef.current) return;
        const active = batches.find((b) => b.kind === "draft" && b.status === "running");
        if (!active) return;
        setBatchState({ batch: active, summary: active.summary });
        follow(active.id);
      })
      .catch(() => {
        // Ignore offline/initial fetch failures; user can retry manually.
      });
    return () => {
      mountedRef.current = false;
      stopWatching();
    };
  }, [follow, stopWatching]);

  const startDraft = useCallback(
    async (jobIds: string[], options: { force: boolean }): Promise<boolean> => {
      const uniqueIds = [...new Set(jobIds.filter((id) => id.trim() !== ""))];
      if (uniqueIds.length === 0) {
        toast("Select at least one job to draft.", "info");
        return false;
      }
      if (uniqueIds.length > MAX_DRAFT_BATCH_SIZE) {
        toast(`At most ${MAX_DRAFT_BATCH_SIZE} jobs can be drafted in one batch.`, "error");
        return false;
      }
      setStarting(true);
      setCancelling(false);
      try {
        const started = await api.draft({ jobIds: uniqueIds, force: options.force });
        notifiedIdRef.current = null;
        batchStateRef.current = started;
        setBatchState(started);
        if (started.batch.status === "running") {
          follow(started.batch.id);
        } else {
          handleSnapshot(started);
        }
        return true;
      } catch (err) {
        toast(err instanceof Error ? err.message : "Could not start bulk drafting.", "error");
        return false;
      } finally {
        if (mountedRef.current) setStarting(false);
      }
    },
    [follow, handleSnapshot, toast],
  );

  const cancel = useCallback(async () => {
    const id = batchState?.batch.id;
    if (!id || batchState.batch.status !== "running") return;
    setCancelling(true);
    try {
      await api.cancelBatch(id);
    } catch (err) {
      if (mountedRef.current) setCancelling(false);
      toast(err instanceof Error ? err.message : "Could not cancel drafting.", "error");
    }
  }, [batchState, toast]);

  const dismiss = useCallback(() => {
    if (batchState?.batch.status === "running") return;
    setBatchState(null);
  }, [batchState]);

  const running = starting || batchState?.batch.status === "running";

  return {
    batchState,
    starting,
    cancelling,
    running,
    startDraft,
    cancel,
    dismiss,
  };
}

interface BulkDraftProgressProps {
  batchState: Started | null;
  jobs?: Job[];
  isCompany?: boolean;
  cancelling: boolean;
  onCancel: () => void;
  onDismiss: () => void;
  onReviewQueue?: (queue: Job[]) => void;
  onOpenNoEmailDrafts?: () => void;
}

export function BulkDraftProgress({
  batchState,
  jobs = [],
  isCompany = false,
  cancelling,
  onCancel,
  onDismiss,
  onReviewQueue,
  onOpenNoEmailDrafts,
}: BulkDraftProgressProps) {
  if (!batchState) return null;

  const { batch, summary } = batchState;
  const total = summary.total;
  const done = total - summary.pending;
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const activeItem = batch.items.find((item) => item.status === "running");
  const failedItems = batch.items.filter((item) => item.status === "failed");
  const skippedItems = batch.items.filter((item) => item.status === "skipped");
  const isRunning = batch.status === "running";
  const isCancelPending = Boolean(batch.cancelRequested) || cancelling;

  const jobsById = new Map(jobs.map((job) => [job.id, job]));
  const succeededJobs = batch.items
    .filter((item) => item.status === "sent")
    .map((item) => jobsById.get(item.jobId))
    .filter((job): job is Job => job !== undefined);
  const readyJobs = succeededJobs.filter(
    (job) => Boolean(job.contactEmail) && !job.blockedReason && !job.sentAt,
  );
  const needsFixJobs = succeededJobs.filter(
    (job) => Boolean(job.contactEmail) && Boolean(job.blockedReason) && !job.sentAt,
  );
  const noEmailJobs = succeededJobs.filter((job) => !job.contactEmail);

  if (isRunning) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="rounded-2xl border border-indigo-200 bg-indigo-50/90 p-4 space-y-2.5 shadow-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-black text-indigo-950">
              {isCompany ? "Drafting pitch letters in background…" : "Drafting letters in background…"} ({done} of {total})
            </p>
            <p className="text-xs text-indigo-800 mt-0.5 truncate">
              {activeItem
                ? `Current: ${activeItem.label}`
                : isCancelPending
                  ? "Stopping after the current draft finishes…"
                  : "Preparing next job…"}
              {summary.remainingSeconds > 0 && !isCancelPending
                ? ` · ~${humanSeconds(summary.remainingSeconds)} remaining`
                : ""}
            </p>
          </div>
          <Button
            variant="outline-danger"
            size="sm"
            disabled={isCancelPending}
            onClick={onCancel}
            className="shrink-0"
          >
            {isCancelPending ? "Cancelling…" : "Cancel"}
          </Button>
        </div>

        <div className="h-2 rounded-full bg-indigo-100 overflow-hidden">
          <div
            className="h-full rounded-full bg-indigo-600 transition-all duration-300"
            style={{ width: `${pct}%` }}
          />
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs font-semibold text-indigo-900">
          <span className="text-emerald-700">{summary.sent} succeeded</span>
          {summary.skipped > 0 && <span className="text-slate-600">{summary.skipped} skipped</span>}
          {summary.failed > 0 && <span className="text-rose-700">{summary.failed} failed</span>}
        </div>
      </div>
    );
  }

  return (
    <div
      role="status"
      className={`rounded-2xl border p-4 space-y-2.5 shadow-xs ${
        failedItems.length > 0
          ? "border-amber-300 bg-amber-50/90"
          : batch.status === "cancelled"
            ? "border-slate-300 bg-slate-50"
            : "border-emerald-200 bg-emerald-50/90"
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm font-black text-slate-900">
            {batch.status === "cancelled" ? "Drafting cancelled" : "Bulk drafting complete"}
          </p>
          <p className="text-xs font-semibold text-slate-700 mt-0.5 flex flex-wrap items-center gap-2">
            <span className="text-emerald-700">{summary.sent} succeeded</span>
            <span>·</span>
            <span className="text-slate-600">{summary.skipped} skipped</span>
            <span>·</span>
            <span className={failedItems.length > 0 ? "text-rose-700 font-bold" : "text-slate-600"}>
              {failedItems.length} failed
            </span>
          </p>
        </div>
        <Button
          variant="ghost-light"
          size="xs-bold"
          onClick={onDismiss}
          aria-label="Dismiss drafting summary"
        >
          Dismiss
        </Button>
      </div>

      {summary.sent > 0 && (
        <div className="flex flex-wrap items-center gap-2.5 rounded-xl bg-white/90 border border-slate-200/80 px-3 py-2.5 text-xs">
          <div className="flex items-center gap-2">
            <span className="font-bold text-emerald-800">
              {readyJobs.length} ready to send
            </span>
            {onReviewQueue && (
              <Button
                variant="success-fade"
                size="row-xs"
                disabled={readyJobs.length === 0}
                onClick={() => onReviewQueue(readyJobs)}
              >
                Review &amp; send
              </Button>
            )}
          </div>

          <span className="text-slate-300">|</span>

          <div className="flex items-center gap-2">
            <span className="font-bold text-slate-700">
              {noEmailJobs.length} without email
            </span>
            {onOpenNoEmailDrafts && (
              <Button
                variant="outline-strong"
                size="row-xs"
                onClick={onOpenNoEmailDrafts}
              >
                {isCompany ? "Open No email" : "Open Apply on website"}
              </Button>
            )}
          </div>

          {needsFixJobs.length > 0 && (
            <>
              <span className="text-slate-300">|</span>
              <span className="font-bold text-amber-800">
                {needsFixJobs.length} need fixing
              </span>
            </>
          )}
        </div>
      )}

      {failedItems.length > 0 && (
        <div className="rounded-xl border border-rose-200 bg-white/90 p-3 space-y-1.5 max-h-48 overflow-y-auto">
          <p className="text-xs font-bold text-rose-800">Failures ({failedItems.length}):</p>
          <ul className="space-y-1 text-xs text-slate-800">
            {failedItems.map((item) => (
              <li key={item.jobId} className="leading-snug">
                <span className="font-bold">{item.label}:</span>{" "}
                <span className="text-rose-700">{item.detail || "Unknown error"}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {skippedItems.length > 0 && (
        <details className="text-xs text-slate-600">
          <summary className="cursor-pointer font-semibold hover:text-slate-900">
            Show skipped ({skippedItems.length})
          </summary>
          <ul className="mt-1.5 space-y-1 pl-4 list-disc max-h-36 overflow-y-auto">
            {skippedItems.map((item) => (
              <li key={item.jobId}>
                <span className="font-semibold text-slate-700">{item.label}:</span>{" "}
                {item.detail || "Skipped"}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
