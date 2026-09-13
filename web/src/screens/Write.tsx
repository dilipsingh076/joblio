import { useMemo, useState } from "react";
import { api, humanSeconds, relevanceOf, routeOf, type Job, type Started } from "../api";
import type { StepKey, StepState } from "../flow";
import { Blocked, Button, PageHead, Panel, Problem, Stat } from "../ui";
import { BatchProgress } from "./BatchProgress";
import { JobList } from "./JobList";

/**
 * Step 3 — writing the letters.
 *
 * ── Why the choice here is "all" vs "only what can be sent" ───────────────────
 *
 * Every opening gets a letter, including the ones that publish no address: those are pasted into the
 * employer's form by hand, and a written letter is still most of the work. But sending holds back
 * duplicates for one address, so drafting ten letters to one recruiter spends minutes on nine that
 * never leave the disk. On the real list that is 43 letters down to 23 — five minutes to two.
 *
 * Both are legitimate, and which one is wanted depends on whether the evening is for sending or for
 * working through forms. So it is a choice, with the cost of each stated in minutes rather than in
 * counts, because the cost is time on a 3B model.
 */
export function Write({
  jobs,
  state,
  secondsPerDraft,
  secondsMeasured,
  onFinished,
  go,
}: {
  jobs: Job[];
  state: StepState;
  secondsPerDraft: number;
  secondsMeasured: boolean;
  onFinished: () => void;
  go: (key: StepKey) => void;
}) {
  /**
    * Cleared when a run finishes, not just set when one starts.
    *
    * Leaving the finished panel up hid the controls that start the next run, so a second batch
    * needed a page reload — and the reload was the only hint that anything was still possible.
    */
  const [running, setRunning] = useState<Started>();
  const [failure, setFailure] = useState<string>();
  const [starting, setStarting] = useState(false);

  const { needLetter, sendableNeeding, worthIt } = useMemo(() => {
    // Out-of-field roles are never drafted: an early version wrote letters for housekeeping and
    // nursing posts off an engineering CV, and they went out.
    const inField = jobs.filter((job) => !job.fit?.likelyMismatch);
    const need = inField.filter((job) => !job.hasDraft);

    /**
     * One per address, mirroring what a send would actually do.
     *
     * Counted here only to put a number on the button — the server recomputes it with the same rule,
     * so the two cannot drift into disagreeing about which job wins an address.
     */
    const seen = new Set<string>();
    const sendable = need.filter((job) => {
      const address = job.contactEmail?.trim().toLowerCase();
      if (!address || seen.has(address)) return false;
      seen.add(address);
      return true;
    });

    /**
     * The ones worth the model's time.
     *
     * Drafting is the expensive step — about 22 seconds each on a local model, so 185 letters is an
     * hour. Of those, 104 share no word at all with the CV, and a letter for one of them is written
     * from nothing and reads like it. Offering the good matches as a separate run is the difference
     * between an hour of drafting and ten minutes of it.
     */
    const worthIt = need.filter((job) => relevanceOf(job) !== "none");

    return { needLetter: need, sendableNeeding: sendable, worthIt };
  }, [jobs]);

  const start = async (scope: "all" | "sendable" | "matching") => {
    const source =
      scope === "sendable" ? sendableNeeding : scope === "matching" ? worthIt : needLetter;
    const ids = source.map((job) => job.id);
    setStarting(true);
    setFailure(undefined);
    try {
      setRunning(await api.draft({ jobIds: ids, scope: scope === "sendable" ? "sendable" : "all" }));
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not start writing.");
    } finally {
      setStarting(false);
    }
  };

  if (state.blocked) {
    return (
      <div className="space-y-6">
        <PageHead title="Write the letters">
          One per employer, written on your machine. Nothing is sent from this step.
        </PageHead>
        <Blocked
          why={state.blocked.why}
          action={
            state.blocked.fix?.step ? (
              <Button kind="primary" icon="arrow" onClick={() => go(state.blocked!.fix!.step!)}>
                {state.blocked.fix.label}
              </Button>
            ) : null
          }
        />
      </div>
    );
  }

  const withLetter = jobs.filter((job) => job.hasDraft).length;

  return (
    <div className="space-y-6">
      <PageHead title="Write the letters">
        One per employer, written on your machine. Nothing is sent from this step.
      </PageHead>

      <div className="grid grid-cols-3 gap-3 sm:max-w-md">
        <Stat value={jobs.length} label="openings" />
        <Stat value={withLetter} label="have a letter" />
        <Stat value={needLetter.length} label="still need one" tone={needLetter.length > 0 ? "accent" : "good"} />
      </div>

      {running ? (
        <BatchProgress started={running} onFinished={onFinished} onDismiss={() => setRunning(undefined)} />
      ) : needLetter.length === 0 ? (
        <Panel>
          <p className="text-sm">
            Every opening in your field has a letter.{" "}
            <span className="text-neutral-500">
              Open any one on the Apply step to read it, or rewrite it there.
            </span>
          </p>
          <div className="mt-3">
            <Button kind="primary" icon="arrow" onClick={() => go("apply")}>
              Next: apply with them
            </Button>
          </div>
        </Panel>
      ) : (
        <Panel title={`${needLetter.length} openings have no letter yet`}>
          <p className="mt-1.5 text-sm text-neutral-600 dark:text-neutral-400">
            Written locally, about {secondsPerDraft} seconds each
            {/*
              Whether that figure has ever been checked against this machine. The old number was token
              arithmetic against a fixed 34 tokens/second and read four times faster than reality, so a
              run advertised as nine minutes took forty. An unmeasured figure now says so.
            */}
            {secondsMeasured ? (
              <span className="text-neutral-500"> — measured on your machine</span>
            ) : (
              <span className="text-neutral-500"> — a rough estimate until a few have been timed</span>
            )}
            . You can stop a run partway and keep what it finished.
          </p>

          <div className="mt-4 flex flex-wrap gap-2">
            {/* Primary when it actually saves something: the good matches, not everything. */}
            {worthIt.length > 0 && worthIt.length < needLetter.length ? (
              <Button kind="primary" icon="pen" onClick={() => void start("matching")} disabled={starting}>
                Write the {worthIt.length} that match your CV ·{" "}
                {humanSeconds(worthIt.length * secondsPerDraft)}
              </Button>
            ) : null}
            <Button
              kind={worthIt.length > 0 && worthIt.length < needLetter.length ? "secondary" : "primary"}
              icon="pen"
              onClick={() => void start("all")}
              disabled={starting}
            >
              Write all {needLetter.length} · {humanSeconds(needLetter.length * secondsPerDraft)}
            </Button>
            {/* Only worth offering when it is actually smaller — otherwise it is the same button twice. */}
            {sendableNeeding.length > 0 && sendableNeeding.length < needLetter.length ? (
              <Button
                onClick={() => void start("sendable")}
                disabled={starting}
                title="One letter per address, skipping the ones a send would hold back anyway"
              >
                Only the {sendableNeeding.length} you can send ·{" "}
                {humanSeconds(sendableNeeding.length * secondsPerDraft)}
              </Button>
            ) : null}
          </div>

          {needLetter.length - worthIt.length > 0 ? (
            <p className="mt-2.5 text-xs text-neutral-500">
              {needLetter.length - worthIt.length} of these share no word with your CV. A letter for
              one of those is written from nothing, and reads like it.
            </p>
          ) : null}

          {sendableNeeding.length === 0 ? (
            <p className="mt-2.5 text-xs text-neutral-500">
              None of these publish an address, so every letter here is one you paste into a form.
            </p>
          ) : null}
        </Panel>
      )}

      {failure ? <Problem why={failure} /> : null}

      {/* The list stays under the action: after a run you want to see what now has a letter, and it is
          also where the form-route ones get read before being pasted. */}
      <JobList jobs={jobs} onReload={onFinished} />
    </div>
  );
}

export { routeOf };
