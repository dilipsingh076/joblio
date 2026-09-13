import { useCallback, useEffect, useState } from "react";
import { api, type Job, type JobDetail } from "../api";
import { Button, Icon, Panel, Problem } from "../ui";
import { Letter } from "./Letter";

/**
 * One application at a time, with the keyboard.
 *
 * ── Why this exists ───────────────────────────────────────────────────────────
 *
 * 181 of 207 openings on this feed publish a form and no address, and each one is the same five
 * moves: find the row, open it, copy the letter, open the employer's form, come back and mark it.
 * Through a paginated list that is nine hundred interactions, and every one of them is a chance to
 * lose your place — the list reorders as rows are marked, so "where was I" is a real question.
 *
 * So this is the same work with the navigation taken out: one opening fills the screen, copying and
 * opening are a single action because they are never done apart, and marking it advances. The list
 * stays for browsing and deciding; this is for getting through them.
 */
export function FocusApply({
  jobs,
  onChanged,
  onExit,
}: {
  jobs: Job[];
  onChanged: () => void;
  onExit: () => void;
}) {
  const [index, setIndex] = useState(0);
  const [detail, setDetail] = useState<JobDetail>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [copied, setCopied] = useState(false);
  const [done, setDone] = useState(0);

  const job = jobs[index];

  // The letter for whichever opening is in front of you.
  useEffect(() => {
    if (!job) return;
    setDetail(undefined);
    setCopied(false);
    let current = true;
    void api
      .job(job.id)
      .then((next) => {
        if (current) setDetail(next);
      })
      .catch((error: unknown) => {
        if (current) setFailure(error instanceof Error ? error.message : "Could not load that letter.");
      });
    return () => {
      current = false;
    };
  }, [job?.id]);

  const advance = useCallback(() => {
    setIndex((current) => Math.min(current + 1, jobs.length));
  }, [jobs.length]);

  /**
   * Copy and open together.
   *
   * They are never done apart — the letter is copied *in order to* paste it into the form that
   * opens. Two buttons for one intention is two chances to do half of it.
   */
  const copyAndOpen = useCallback(async () => {
    const body = detail?.draft?.coverLetter?.trim() || detail?.draft?.emailBody || "";
    if (!body) return;
    try {
      await navigator.clipboard.writeText(body);
    } catch {
      const scratch = document.createElement("textarea");
      scratch.value = body;
      scratch.style.position = "fixed";
      scratch.style.opacity = "0";
      document.body.append(scratch);
      scratch.select();
      document.execCommand("copy");
      scratch.remove();
    }
    setCopied(true);
    if (job?.applyUrl) window.open(job.applyUrl, "_blank", "noreferrer,noopener");
  }, [detail, job?.applyUrl]);

  const markApplied = useCallback(async () => {
    if (!job) return;
    setBusy(true);
    setFailure(undefined);
    try {
      await api.markApplied(job.id);
      setDone((count) => count + 1);
      onChanged();
      advance();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not record that.");
    } finally {
      setBusy(false);
    }
  }, [job, onChanged, advance]);

  /**
   * The keyboard is the point.
   *
   * Bound on the window rather than a focused element, because the hands are moving between this
   * tab and the employer's form — there is nothing reliably focused to listen on when you come back.
   */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      // Never while typing: the letter is editable right there.
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === "Escape") return onExit();
      if (event.key === "c" || event.key === "C") return void copyAndOpen();
      if (event.key === "s" || event.key === "S") return advance();
      if (event.key === "m" || event.key === "M") return void markApplied();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [copyAndOpen, advance, markApplied, onExit]);

  if (!job) {
    return (
      <Panel tone="accent">
        <p className="text-sm text-indigo-900 dark:text-indigo-200">
          {done > 0
            ? `That is ${done} application${done === 1 ? "" : "s"} in. Nothing else is queued.`
            : "Nothing left in this queue."}
        </p>
        <div className="mt-3">
          <Button kind="primary" onClick={onExit}>
            Back to the list
          </Button>
        </div>
      </Panel>
    );
  }

  return (
    <div className="space-y-4">
      <Panel>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-sm text-neutral-500">
            {index + 1} of {jobs.length}
            {done > 0 ? <span className="text-neutral-400"> · {done} submitted</span> : null}
          </span>
          <Button size="sm" onClick={onExit}>
            Leave focus mode
          </Button>
        </div>
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800">
          <div
            className="h-full bg-indigo-600 transition-[width] duration-300"
            style={{ width: `${(index / jobs.length) * 100}%` }}
          />
        </div>

        <h2 className="mt-4 text-xl font-semibold tracking-tight">{job.role}</h2>
        <p className="mt-0.5 text-sm text-neutral-500">
          {job.company}
          {job.location ? <span className="text-neutral-400"> · {job.location}</span> : null}
        </p>
        {job.sourceUrl ? (
          <a
            href={job.sourceUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="mt-1 inline-flex items-center gap-1 text-xs text-indigo-700 hover:underline dark:text-indigo-400"
          >
            <Icon name="external" className="size-3" />
            View the original listing
          </a>
        ) : null}
      </Panel>

      {failure ? <Problem why={failure} /> : null}

      <Panel>
        {detail?.draft ? (
          <Letter jobId={job.id} detail={detail} onChanged={setDetail} />
        ) : detail ? (
          <div>
            <p className="text-sm text-neutral-600 dark:text-neutral-400">
              No letter for this one yet.
            </p>
            <div className="mt-3 flex gap-2">
              <Button
                kind="primary"
                onClick={() => {
                  setBusy(true);
                  void api
                    .draftOne(job.id)
                    .then(setDetail)
                    .catch((error: unknown) =>
                      setFailure(error instanceof Error ? error.message : "Could not write it."),
                    )
                    .finally(() => setBusy(false));
                }}
                disabled={busy}
              >
                {busy ? "Writing…" : "Write it now"}
              </Button>
              <Button onClick={advance}>Skip</Button>
            </div>
          </div>
        ) : (
          <p className="text-sm text-neutral-500">Loading…</p>
        )}
      </Panel>

      {/* The three moves, in the order the hand makes them. */}
      <Panel tone="accent">
        <div className="flex flex-wrap items-center gap-2">
          <Button kind="primary" onClick={() => void copyAndOpen()} disabled={!detail?.draft}>
            {copied ? "Copied ✓ — form opened" : "Copy letter & open their form"}
          </Button>
          <Button onClick={() => void markApplied()} disabled={busy || !detail?.draft}>
            {busy ? "Recording…" : "I submitted it"}
          </Button>
          <Button onClick={advance}>Skip</Button>

          <span className="ml-auto hidden items-center gap-2 text-xs text-indigo-900/70 sm:flex dark:text-indigo-200/70">
            <Key>C</Key> copy &amp; open
            <Key>M</Key> submitted
            <Key>S</Key> skip
            <Key>Esc</Key> leave
          </span>
        </div>
      </Panel>
    </div>
  );
}

function Key({ children }: { children: string }) {
  return (
    <kbd className="rounded border border-indigo-300 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold text-indigo-800 dark:border-indigo-800 dark:bg-neutral-900 dark:text-indigo-300">
      {children}
    </kbd>
  );
}
