import { useEffect, useState } from "react";
import { api, routeOf, type Job, type JobDetail } from "../api";
import { Button, Icon, Nothing } from "../ui";
import { FocusApply } from "./FocusApply";
import { JobStatus } from "./JobStatus";
import { Letter } from "./Letter";
import type { StepKey } from "../flow";

/**
 * Applying to the openings that publish no address — most of them.
 *
 * ── Why this screen exists ────────────────────────────────────────────────────
 *
 * 78 of the 87 openings on this feed publish a form and no address, and solo writes a letter for
 * every one of them. Until this screen there was nowhere to read those letters: the app wrote 78
 * letters and then offered no way to use any of them, which made the majority route a dead end and
 * the tool look like it only worked on the 9 it could email.
 *
 * The work here is genuinely manual — the employer's form has to be filled in by a person. So this
 * does the three things software can do for it: hand over the text, open the form, and record that it
 * went in. In that order, one opening at a time, because that is the order the hand does them in.
 */

const PAGE = 20;

export function ByForm({
  jobs,
  resumeId,
  onChanged,
  go,
}: {
  jobs: Job[];
  /** Which resume letters are being written from, so a switch can drop what was read under the old one. */
  resumeId?: string;
  onChanged: () => void;
  go: (key: StepKey) => void;
}) {
  const [open, setOpen] = useState<string>();
  const [details, setDetails] = useState<Record<string, JobDetail>>({});
  const [loading, setLoading] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [search, setSearch] = useState("");
  const [showing, setShowing] = useState(PAGE);
  const [focus, setFocus] = useState(false);
  const [onePerCompany, setOnePerCompany] = useState(true);

  /**
   * A letter read under one resume is not the letter this job has under another.
   *
   * The per-job cache is what stops re-opening a row refetching, but it also outlived the thing it
   * described: switching resume and rewriting left the old text on screen, under a "written from"
   * line naming the resume that was no longer active.
   */
  useEffect(() => setDetails({}), [resumeId]);

  const needle = search.trim().toLowerCase();
  const matching = jobs.filter(
    (job) =>
      routeOf(job) === "form" &&
      !job.fit?.likelyMismatch &&
      (needle === "" ||
        job.role.toLowerCase().includes(needle) ||
        job.company.toLowerCase().includes(needle)),
  );
  const open_ = matching.filter((job) => job.status !== "SENT" && job.status !== "REPLIED");

  /**
   * One role per employer, best match first.
   *
   * Measured on this feed: 45 of 207 openings come from four companies — Stripe 13, Airbnb 11,
   * Gitlab 11, Databricks 10. Thirteen separate letters to Stripe costs five minutes of drafting and
   * almost certainly reads worse to Stripe than one. The mail route already does this per address;
   * the form route had no equivalent and so worked through all thirteen.
   *
   * The jobs arrive ranked, so the first one seen for a company is its best fit. Nothing is dropped:
   * the count of what is folded away is stated, and one click shows all of it.
   */
  const seenCompany = new Set<string>();
  const bestPerCompany = open_.filter((job) => {
    const key = job.company.trim().toLowerCase();
    if (!key) return true;
    if (seenCompany.has(key)) return false;
    seenCompany.add(key);
    return true;
  });
  const folded = open_.length - bestPerCompany.length;
  const todo = onePerCompany ? bestPerCompany : open_;
  const applied = matching.filter((job) => job.status === "SENT" || job.status === "REPLIED");
  const visible = todo.slice(0, showing);
  // Only the ones there is something to paste: focus mode is for submitting, not for drafting.
  const queue = todo.filter((job) => job.hasDraft);

  const expand = async (job: Job) => {
    if (open === job.id) {
      setOpen(undefined);
      return;
    }
    setOpen(job.id);
    setFailure(undefined);
    if (details[job.id]) return;
    setLoading(job.id);
    try {
      const detail = await api.job(job.id);
      setDetails((current) => ({ ...current, [job.id]: detail }));
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not load that letter.");
    } finally {
      setLoading(undefined);
    }
  };

  const replace = (id: string, next: JobDetail) =>
    setDetails((current) => ({ ...current, [id]: next }));

  const writeOne = async (job: Job) => {
    setLoading(job.id);
    setFailure(undefined);
    try {
      const detail = await api.draftOne(job.id);
      replace(job.id, detail);
      onChanged();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not write that letter.");
    } finally {
      setLoading(undefined);
    }
  };

  const markApplied = async (job: Job) => {
    setLoading(job.id);
    setFailure(undefined);
    try {
      await api.markApplied(job.id);
      setOpen(undefined);
      // The job's status changed, so what was read about it is stale too.
      setDetails((current) => {
        const next = { ...current };
        delete next[job.id];
        return next;
      });
      onChanged();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not record that.");
    } finally {
      setLoading(undefined);
    }
  };

  /**
   * Focus mode works the queue as it stands when it opens.
   *
   * Deliberately a snapshot: marking one applied removes it from `todo`, and re-deriving the queue
   * mid-run would renumber everything under the user and make "3 of 12" meaningless.
   */
  if (focus) {
    return <FocusApply jobs={queue} onChanged={onChanged} onExit={() => setFocus(false)} />;
  }

  if (matching.length === 0) {
    return (
      <Nothing title={needle ? "Nothing matches that" : "No form applications waiting"}>
        {needle ? (
          "Try a different word."
        ) : (
          <>
            Every opening in your field publishes an address, so there is nothing to paste by hand.
          </>
        )}
      </Nothing>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm text-neutral-600 dark:text-neutral-400">
          <strong className="font-medium text-neutral-900 dark:text-neutral-100">{todo.length}</strong> to
          submit
          {applied.length > 0 ? (
            <span className="text-neutral-500"> · {applied.length} already done</span>
          ) : null}
        </p>
        {queue.length > 0 ? (
          <Button
            kind="primary"
            onClick={() => setFocus(true)}
            title="One at a time, with the keyboard — copy, open, mark, next"
          >
            Work through {queue.length} →
          </Button>
        ) : null}

        <input
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setShowing(PAGE);
          }}
          placeholder="Search role or company"
          aria-label="Search form applications"
          className="ml-auto w-56 rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-sm placeholder:text-neutral-400 dark:border-neutral-700 dark:bg-neutral-900"
        />
      </div>

      {folded > 0 ? (
        <p className="text-sm text-neutral-600 dark:text-neutral-400">
          {onePerCompany ? (
            <>
              Showing the best-matching role at each company.{" "}
              <span className="text-neutral-500">{folded} other openings folded away.</span>{" "}
              <button
                type="button"
                onClick={() => setOnePerCompany(false)}
                className="font-medium text-indigo-700 underline dark:text-indigo-400"
              >
                Show every opening
              </button>
            </>
          ) : (
            <>
              Showing every opening, including {folded} extra roles at companies you already have one
              for.{" "}
              <button
                type="button"
                onClick={() => setOnePerCompany(true)}
                className="font-medium text-indigo-700 underline dark:text-indigo-400"
              >
                One per company
              </button>
            </>
          )}
        </p>
      ) : null}

      {failure ? (
        <p className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
          {failure}
        </p>
      ) : null}

      {todo.length === 0 ? (
        <Nothing title="All of them are in">
          Every form application in your field has been submitted.
        </Nothing>
      ) : (
        <ul className="space-y-2">
          {visible.map((job) => (
            <li key={job.id}>
              <Row
                job={job}
                open={open === job.id}
                detail={details[job.id]}
                busy={loading === job.id}
                onToggle={() => void expand(job)}
                onWrite={() => void writeOne(job)}
                onApplied={() => void markApplied(job)}
                onReplace={replace}
                onChanged={onChanged}
              />
            </li>
          ))}
        </ul>
      )}

      {todo.length > visible.length ? (
        <div className="flex flex-col items-center gap-1.5">
          <Button onClick={() => setShowing((count) => count + PAGE)}>
            Show {Math.min(PAGE, todo.length - visible.length)} more
          </Button>
          <span className="text-xs text-neutral-500">
            {visible.length} of {todo.length}
          </span>
        </div>
      ) : null}

      {todo.length === 0 && applied.length > 0 ? (
        <div>
          <Button kind="primary" icon="inbox" onClick={() => go("replies")}>
            See what came back
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function Row({
  job,
  open,
  detail,
  busy,
  onToggle,
  onWrite,
  onApplied,
  onReplace,
  onChanged,
}: {
  job: Job;
  open: boolean;
  detail?: JobDetail;
  busy: boolean;
  onToggle: () => void;
  onWrite: () => void;
  onApplied: () => void;
  onReplace: (id: string, next: JobDetail) => void;
  onChanged: () => void;
}) {
  return (
    <article className="rounded-lg border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-start gap-3 p-4 text-left"
      >
        <span className="min-w-0 flex-1">
          <span className="block text-base font-medium leading-snug">{job.role}</span>
          <span className="mt-0.5 block truncate text-sm text-neutral-500">
            {job.company || "Company not named"}
            {job.location ? <span className="text-neutral-400"> · {job.location}</span> : null}
          </span>
          {/* The posting itself. Without it a row is a role and a company with no way to check either. */}
          {job.sourceUrl ? (
            <a
              href={job.sourceUrl}
              target="_blank"
              rel="noreferrer noopener"
              onClick={(event) => event.stopPropagation()}
              className="mt-1 inline-flex items-center gap-1 text-xs text-indigo-700 hover:underline dark:text-indigo-400"
            >
              <Icon name="external" className="size-3" />
              View the original listing
            </a>
          ) : null}
        </span>
        <span className="flex shrink-0 items-center gap-2">
          <span className="text-xs text-neutral-500">
            {job.hasDraft ? "letter ready" : "no letter yet"}
          </span>
          <span className="text-neutral-400">{open ? "▲" : "▼"}</span>
        </span>
      </button>

      {open ? (
        <div className="border-t border-neutral-200 p-4 dark:border-neutral-800">
          {busy && !detail ? (
            <p className="text-sm text-neutral-500">Loading…</p>
          ) : detail?.draft ? (
            <div className="space-y-4">
              <Letter jobId={job.id} detail={detail} onChanged={(next) => onReplace(job.id, next)} />

              {/*
                Copy, open, record — in that order, because that is the order the hand does them in,
                and the last is only true once the middle one has actually happened.
              */}
              <div className="flex flex-wrap items-center gap-2 border-t border-neutral-200 pt-3 dark:border-neutral-800">
                {job.applyUrl ? (
                  <a
                    href={job.applyUrl}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="inline-flex items-center gap-2 rounded-lg bg-white px-3.5 py-2 text-sm font-medium ring-1 ring-neutral-300 hover:bg-neutral-50 dark:bg-neutral-900 dark:ring-neutral-700 dark:hover:bg-neutral-800"
                  >
                    Open their form ↗
                  </a>
                ) : null}
                <span className="ml-auto flex items-center gap-2">
                  <JobStatus job={job} onChanged={onChanged} />
                  <Button onClick={onApplied} disabled={busy} title="Records this as applied, submitted by hand">
                    {busy ? "Recording…" : "I submitted it ✓"}
                  </Button>
                </span>
              </div>
              <p className="text-xs text-neutral-500">
                Copy, paste it into their form, then mark it — nothing is sent from this screen.
              </p>
            </div>
          ) : (
            <div>
              <p className="text-sm text-neutral-600 dark:text-neutral-400">
                No letter for this one yet.
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button kind="primary" onClick={onWrite} disabled={busy}>
                  {busy ? "Writing…" : "Write it now"}
                </Button>
                {/*
                  Available without a letter, which is when it matters most: deciding not to apply,
                  or recording a rejection, are things you do to an opening you never wrote for.
                */}
                <JobStatus job={job} onChanged={onChanged} />
              </div>
            </div>
          )}
        </div>
      ) : null}
    </article>
  );
}
