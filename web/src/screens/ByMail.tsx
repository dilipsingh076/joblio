import { useEffect, useMemo, useState } from "react";
import { api, humanSeconds, routeOf, type Health, type Job, type JobDetail, type Preflight, type Started } from "../api";
import type { StepKey } from "../flow";
import { Button, Icon, Nothing, Panel, Problem, Stat } from "../ui";
import { Letter } from "./Letter";
import { BatchProgress } from "./BatchProgress";

/**
 * The mail route — the openings that published an address.
 *
 * ── Why this rehearses first ──────────────────────────────────────────────────
 *
 * This is the only action in the app that is not undoable. A letter that goes to a real employer
 * under the user's name cannot be recalled, and the failure modes are quiet ones: ten roles at one
 * company share a recruiter's address, so a naive send is ten emails to one person.
 *
 * So the run is described before it happens — how many messages actually leave, which are held back
 * and why — and a rehearsal that sends nothing is the default button. Sending for real needs a
 * separate, deliberate flip, and the server independently refuses unless ALLOW_SEND=1.
 */
export function ByMail({
  jobs,
  health,
  onFinished,
  go,
}: {
  jobs: Job[];
  health?: Health;
  onFinished: () => void;
  go: (key: StepKey) => void;
}) {
  const [chosen, setChosen] = useState<Set<string>>();
  const [plan, setPlan] = useState<Preflight>();
  const [planning, setPlanning] = useState(false);
  const [armed, setArmed] = useState(false);
  /**
    * Cleared when a run finishes, not just set when one starts.
    *
    * Leaving the finished panel up hid the controls that start the next run, so a second batch
    * needed a page reload — and the reload was the only hint that anything was still possible.
    */
  const [running, setRunning] = useState<Started>();
  const [failure, setFailure] = useState<string>();
  const [starting, setStarting] = useState(false);
  const [reading, setReading] = useState<string>();
  const [details, setDetails] = useState<Record<string, JobDetail>>({});

  /**
   * Reading the letter before it goes.
   *
   * This screen used to list addresses and a Send button and never once showed the text. Sending is
   * the only action here that cannot be taken back, so the letter has to be readable — and fixable —
   * on the screen that sends it, not only on the one for forms.
   */
  const readLetter = async (id: string) => {
    if (reading === id) {
      setReading(undefined);
      return;
    }
    setReading(id);
    if (details[id]) return;
    try {
      const detail = await api.job(id);
      setDetails((current) => ({ ...current, [id]: detail }));
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not load that letter.");
    }
  };

  /** Only what could actually be emailed: an address, a written letter, not already applied to. */
  const candidates = useMemo(
    () =>
      jobs.filter(
        (job) =>
          routeOf(job) === "mail" &&
          job.hasDraft === true &&
          job.status !== "SENT" &&
          job.status !== "REPLIED" &&
          !job.fit?.likelyMismatch,
      ),
    [jobs],
  );

  const selected = chosen ?? new Set(candidates.map((job) => job.id));
  const ids = useMemo(
    () => candidates.filter((job) => selected.has(job.id)).map((j) => j.id),
    [candidates, selected],
  );
  const key = ids.join(",");

  /**
   * The plan is recomputed by the server, not here.
   *
   * Per-address dedupe is the rule that decides what really goes out, and a second implementation in
   * the browser would eventually disagree with the one that sends.
   */
  useEffect(() => {
    if (ids.length === 0) {
      setPlan(undefined);
      return;
    }
    let current = true;
    setPlanning(true);
    void api
      .preflight(ids)
      .then((result) => {
        if (current) setPlan(result);
      })
      .catch(() => {
        if (current) setPlan(undefined);
      })
      .finally(() => {
        if (current) setPlanning(false);
      });
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // Any change to the selection invalidates the deliberate arming decision.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setArmed(false), [key]);

  const toggle = (id: string) =>
    setChosen(() => {
      const next = new Set(selected);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const start = async (dryRun: boolean) => {
    setStarting(true);
    setFailure(undefined);
    try {
      setRunning(
        await api.send({
          targets: ids.map((jobId) => ({ jobId, channels: ["email"] as Array<"email"> })),
          dryRun,
          delaySeconds: health?.defaultDelaySeconds,
        }),
      );
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not start the send.");
    } finally {
      setStarting(false);
    }
  };

  if (candidates.length === 0) {
    return (
      <Nothing title="Nothing is ready to email">
        Either no opening with an address has a letter yet, or you have already applied to the ones
        that do.
        <div className="mt-3 flex justify-center gap-2">
          <Button icon="pen" onClick={() => go("write")}>Back to writing</Button>
        </div>
      </Nothing>
    );
  }

  const delay = health?.defaultDelaySeconds ?? 20;

  return (
    <div className="space-y-4">
      {/* Moved here from the step's own gate: a missing mail server stops this route and nothing else,
          and the form route next door needs no SMTP at all. */}
      {!health?.smtp ? (
        <Panel tone="warn">
          <p className="text-sm text-amber-900 dark:text-amber-200">
            No SMTP in <code className="font-mono">.env</code>, so nothing can leave this machine. The
            form route still works.
          </p>
        </Panel>
      ) : null}

      {running ? (
        <BatchProgress started={running} onFinished={onFinished} onDismiss={() => setRunning(undefined)} />
      ) : (
        <Panel title="What this run would do">
          {plan ? (
            <>
              <div className="mt-3 grid grid-cols-3 gap-2 sm:max-w-md">
                <Stat value={plan.selected} label="selected" />
                <Stat value={plan.wouldSend} label="emails sent" />
                <Stat value={plan.heldBack} label="held back" />
              </div>

              {/* The held-back count is the surprising one, so it is explained rather than shown. */}
              {plan.shared.length > 0 ? (
                <div className="mt-3 text-sm text-neutral-600 dark:text-neutral-400">
                  <p>
                    {plan.heldBack} are held back because several roles share one address — one message
                    per person, not one per role:
                  </p>
                  <ul className="mt-1.5 space-y-0.5">
                    {plan.shared.slice(0, 4).map((entry) => (
                      <li key={entry.address} className="truncate text-xs">
                        <span className="font-mono">{entry.address}</span>{" "}
                        <span className="text-neutral-500">— {entry.roles.length} roles</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {plan.alreadySent.length > 0 ? (
                <p className="mt-2 text-sm text-amber-700 dark:text-amber-500">
                  {plan.alreadySent.length} already applied to — they will be skipped.
                </p>
              ) : null}
              {plan.noDraft.length > 0 ? (
                <p className="mt-2 text-sm text-amber-700 dark:text-amber-500">
                  {plan.noDraft.length} have no letter and will be skipped.
                </p>
              ) : null}

              <p className="mt-3 text-sm text-neutral-500">
                {delay}s between messages, so about {humanSeconds(plan.wouldSend * delay)} in all.
              </p>

              <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-neutral-200 pt-3 dark:border-neutral-800">
                <Button
                  kind="primary"
                  onClick={() => void start(true)}
                  disabled={starting || plan.wouldSend === 0}
                  title="Runs the whole thing without sending anything"
                >
                  Rehearse · nothing leaves
                </Button>

                <Button
                  kind="danger"
                  onClick={() => void start(false)}
                  disabled={starting || !armed || plan.wouldSend === 0 || !health?.sendingArmed}
                  title={
                    health?.sendingArmed
                      ? "Really emails these employers"
                      : "The server refuses to send unless ALLOW_SEND=1"
                  }
                >
                  Send {plan.wouldSend} for real
                </Button>

                {/*
                  A checkbox rather than a confirm dialog: it stays visible next to the button, so the
                  armed state is readable before the click rather than after it.
                */}
                <label className="flex items-center gap-2 text-sm text-neutral-600 dark:text-neutral-400">
                  <input
                    type="checkbox"
                    checked={armed}
                    onChange={() => setArmed((value) => !value)}
                    disabled={!health?.sendingArmed}
                  />
                  I mean it — really email these
                </label>
              </div>

              {!health?.sendingArmed ? (
                <p className="mt-2 text-xs text-neutral-500">
                  Sending is disarmed. Set <code className="font-mono">ALLOW_SEND=1</code> in{" "}
                  <code className="font-mono">.env</code> and restart to enable it. Rehearsing works
                  either way.
                </p>
              ) : null}
            </>
          ) : planning ? (
            <p className="mt-2 text-sm text-neutral-500">Working out what would go…</p>
          ) : (
            <p className="mt-2 text-sm text-neutral-500">Select at least one opening below.</p>
          )}
        </Panel>
      )}

      <Panel title={`${candidates.length} ready to email`}>
        <div className="mt-2 flex gap-2">
          <Button onClick={() => setChosen(new Set(candidates.map((job) => job.id)))}>Select all</Button>
          <Button onClick={() => setChosen(new Set())}>Select none</Button>
        </div>

        <ul className="mt-3 divide-y divide-neutral-200 dark:divide-neutral-800">
          {candidates.map((job) => (
            <li key={job.id} className="py-2">
              <div className="flex items-baseline gap-2.5">
                <input
                  type="checkbox"
                  checked={selected.has(job.id)}
                  onChange={() => toggle(job.id)}
                  aria-label={`Include ${job.role}`}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{job.role}</span>
                  <span className="block truncate text-xs text-neutral-500">
                    {job.company} · {job.contactEmail}
                  </span>
                  {job.sourceUrl ? (
                    <a
                      href={job.sourceUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="mt-0.5 inline-flex items-center gap-1 text-xs text-indigo-700 hover:underline dark:text-indigo-400"
                    >
                      <Icon name="external" className="size-3" />
                      View the original listing
                    </a>
                  ) : null}
                </span>
                <Button size="sm" onClick={() => void readLetter(job.id)}>
                  {reading === job.id ? "Hide letter" : "Read letter"}
                </Button>
              </div>

              {reading === job.id ? (
                <div className="mt-3 rounded-lg bg-neutral-50 p-3 ring-1 ring-neutral-200 dark:bg-neutral-950/50 dark:ring-neutral-800">
                  {details[job.id] ? (
                    <Letter
                      jobId={job.id}
                      detail={details[job.id]!}
                      onChanged={(next) => setDetails((current) => ({ ...current, [job.id]: next }))}
                    />
                  ) : (
                    <p className="text-sm text-neutral-500">Loading…</p>
                  )}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      </Panel>

      {failure ? <Problem why={failure} /> : null}
    </div>
  );
}
