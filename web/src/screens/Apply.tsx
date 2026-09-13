import { useState } from "react";
import { routeOf, type Health, type Job } from "../api";
import type { StepKey, StepState } from "../flow";
import { Blocked, Button, PageHead } from "../ui";
import { ByForm } from "./ByForm";
import { ByMail } from "./ByMail";

/**
 * Step 4 — actually applying, by whichever route the employer left open.
 *
 * ── Why one step with two routes rather than two steps ────────────────────────
 *
 * They are the same intent — get this application in — and which route an opening takes is the
 * employer's choice, not a decision the user makes or a stage they pass through. Splitting them into
 * separate steps would put a stage boundary where there is no decision, and imply an order between
 * them that does not exist.
 *
 * The route with more work waiting opens first, because with 78 forms against 9 addresses, defaulting
 * to mail would hide the bulk of the evening's work behind a tab.
 */
export function Apply({
  jobs,
  state,
  health,
  resumeId,
  onFinished,
  go,
}: {
  jobs: Job[];
  state: StepState;
  health?: Health;
  resumeId?: string;
  onFinished: () => void;
  go: (key: StepKey) => void;
}) {
  /** Still to do on either route: in your field and not already applied to. */
  const inPlay = (job: Job) =>
    !job.fit?.likelyMismatch && job.status !== "SENT" && job.status !== "REPLIED";

  /**
   * The two routes count differently, and matching each child screen's own list is what makes the
   * tab honest.
   *
   * Mail needs the letter to exist already, because a batch send only picks up written ones. A form
   * application does not: that screen writes a missing letter on demand, one at a time, so requiring
   * a draft here reported "Their form 0" while 78 applications sat waiting — and sent the user to the
   * mail tab, which is the smaller pile.
   */
  const byMail = jobs.filter((job) => routeOf(job) === "mail" && job.hasDraft === true && inPlay(job)).length;
  const byForm = jobs.filter((job) => routeOf(job) === "form" && inPlay(job)).length;
  const [route, setRoute] = useState<"mail" | "form">(byForm > byMail ? "form" : "mail");

  if (state.blocked) {
    return (
      <div className="space-y-6">
        <PageHead title="Apply">
          solo emails the openings that published an address. For the rest you paste the letter into
          the employer's form — most openings work this way.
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

  return (
    <div className="space-y-6">
      <PageHead title="Apply">
        solo emails the openings that published an address. For the rest you paste the letter into the
        employer's form — most openings work this way.
      </PageHead>

      <div className="flex rounded-md border border-neutral-300 p-0.5 dark:border-neutral-700 sm:w-fit">
        {(
          [
            ["form", `Their form ${byForm}`],
            ["mail", `From your mail ${byMail}`],
          ] as Array<["mail" | "form", string]>
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            onClick={() => setRoute(value)}
            aria-pressed={route === value}
            className={`flex-1 rounded px-3 py-1.5 text-sm transition-colors sm:flex-none ${
              route === value
                ? "bg-indigo-600 text-white shadow-sm"
                : "text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {route === "form" ? (
        <ByForm jobs={jobs} resumeId={resumeId} onChanged={onFinished} go={go} />
      ) : (
        <ByMail jobs={jobs} health={health} onFinished={onFinished} go={go} />
      )}
    </div>
  );
}
