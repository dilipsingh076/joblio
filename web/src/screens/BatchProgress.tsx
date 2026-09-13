import { useEffect, useState } from "react";
import { api, humanSeconds, streamBatch, type Started } from "../api";
import { Button, Panel } from "../ui";

/**
 * A run, while it runs.
 *
 * ── Why this is its own thing ─────────────────────────────────────────────────
 *
 * Drafting 83 letters on a local 3B model takes about ten minutes, and sending pauses twenty seconds
 * between messages on purpose. Both are long enough that a spinner is a lie: the user needs to know
 * it is moving, which one it is on, how much is left, and that stopping is allowed.
 *
 * The stream carries a full snapshot per message, so this component holds no accumulated state. A
 * reload mid-run reattaches and is instantly correct — which matters, because a ten-minute run is
 * long enough that people do reload.
 */
export function BatchProgress({
  started,
  onFinished,
  onDismiss,
}: {
  started: Started;
  /** Fires once when the run stops, so the step can refresh its counts. */
  onFinished: () => void;
  /**
   * Puts the panel away.
   *
   * Separate from `onFinished` on purpose: the run's result is the most useful thing on the screen
   * the moment it ends, so it stays until it has been read. Clearing it automatically would replace
   * the outcome with the controls before anyone had seen what happened.
   */
  onDismiss?: () => void;
}) {
  const [snapshot, setSnapshot] = useState<Started>(started);
  const [cancelling, setCancelling] = useState(false);

  useEffect(() => {
    setSnapshot(started);
    if (started.batch.status !== "running") {
      onFinished();
      return;
    }

    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      onFinished();
    };

    const close = streamBatch(
      started.batch.id,
      (next) => {
        setSnapshot(next);
        if (next.batch.status !== "running") done();
      },
      done,
    );
    return close;
    // Only the batch id identifies a run; onFinished is a fresh closure each render and would
    // otherwise tear down and reopen the stream on every snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started.batch.id]);

  const { batch, summary } = snapshot;
  const running = batch.status === "running";
  const doneCount = summary.total - summary.pending;
  const percent = summary.total > 0 ? Math.round((doneCount / summary.total) * 100) : 0;
  const current = batch.items.find((item) => item.status === "running");

  const cancel = () => {
    setCancelling(true);
    void api.cancelBatch(batch.id).catch(() => undefined);
  };

  return (
    <Panel>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold">
          {batch.kind === "draft" ? "Writing letters" : batch.dryRun ? "Rehearsing the send" : "Sending"}
          {batch.dryRun && batch.kind === "send" ? (
            <span className="ml-2 rounded-full border border-neutral-300 px-2 py-0.5 text-xs font-medium text-neutral-600 dark:border-neutral-700 dark:text-neutral-400">
              nothing leaves this machine
            </span>
          ) : null}
        </h2>
        <span className="text-sm tabular-nums text-neutral-500">
          {doneCount} of {summary.total}
          {running && summary.remainingSeconds > 0
            ? ` · about ${humanSeconds(summary.remainingSeconds)} left`
            : null}
        </span>
      </div>

      <div
        className="mt-3 h-2 overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800"
        role="progressbar"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className={`h-full transition-[width] duration-500 ${
            batch.status === "cancelled" ? "bg-neutral-500" : summary.failed > 0 ? "bg-amber-500" : "bg-indigo-600"
          }`}
          style={{ width: `${percent}%` }}
        />
      </div>

      <p className="mt-2 truncate text-sm text-neutral-600 dark:text-neutral-400">
        {running && current ? (
          <>Now: {current.label}</>
        ) : running ? (
          <>Starting…</>
        ) : batch.status === "cancelled" ? (
          <>Stopped. {summary.sent} finished before it stopped.</>
        ) : batch.dryRun ? (
          /*
            A rehearsal marks every message "skipped", because nothing was sent — but those are its
            successes. Reporting them as "0 rehearsed, 5 skipped" reads as a run that did nothing,
            which is the opposite of what happened.
          */
          <>
            Done. {summary.skipped + summary.sent} would go out — nothing left this machine.
            {summary.failed > 0 ? ` ${summary.failed} would have failed.` : ""}
          </>
        ) : (
          <>
            Done. {summary.sent} {batch.kind === "draft" ? "written" : "sent"}
            {summary.failed > 0 ? `, ${summary.failed} failed` : ""}
            {summary.skipped > 0 ? `, ${summary.skipped} skipped` : ""}.
          </>
        )}
      </p>

      {!running && onDismiss ? (
        <div className="mt-3">
          <Button kind="primary" onClick={onDismiss}>
            Done
          </Button>
        </div>
      ) : null}

      {running ? (
        <div className="mt-3">
          <Button onClick={cancel} disabled={cancelling || batch.cancelRequested === true}>
            {cancelling || batch.cancelRequested ? "Stopping after this one…" : "Stop"}
          </Button>
          {/* The loop can only break between items, and a draft takes ~13s — so the click has to say
              that it registered, or it reads as frozen and gets clicked again. */}
          {batch.cancelRequested ? (
            <span className="ml-3 text-xs text-neutral-500">
              It finishes the one in flight first.
            </span>
          ) : null}
        </div>
      ) : null}

      {/* Failures and skips are the only per-item detail worth the space: a success is the count above,
          but a failure is a specific employer that did not get applied to. */}
      {!running && (summary.failed > 0 || summary.skipped > 0) ? (
        <ul className="mt-3 space-y-1 border-t border-neutral-200 pt-3 text-sm dark:border-neutral-800">
          {batch.items
            .filter((item) => item.status === "failed" || item.status === "skipped")
            .slice(0, 12)
            .map((item, index) => (
              <li key={`${item.jobId}-${index}`} className="flex gap-2">
                <span
                  className={
                    item.status === "failed"
                      ? "shrink-0 font-medium text-red-700 dark:text-red-400"
                      : "shrink-0 text-neutral-500"
                  }
                >
                  {item.status === "failed" ? "failed" : batch.dryRun ? "would send" : "skipped"}
                </span>
                <span className="min-w-0">
                  <span className="text-neutral-700 dark:text-neutral-300">{item.label}</span>
                  {/* The server prefixes a rehearsal's detail with "dry run — ", which repeats the
                      label this row already carries. */}
                  {item.detail ? (
                    <span className="text-neutral-500">
                      {" — "}
                      {batch.dryRun ? item.detail.replace(/^dry run — /, "") : item.detail}
                    </span>
                  ) : null}
                </span>
              </li>
            ))}
        </ul>
      ) : null}
    </Panel>
  );
}
