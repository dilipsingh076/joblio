import { useCallback, useEffect, useRef, useState } from "react";
import { api, jobsFrom, routeOf, type CvStatus, type Health, type Job, type Stats } from "./api";
import { isOwnStep, nextStep, stateOf, type StepKey } from "./flow";
import { StepRail } from "./StepRail";
import { Setup } from "./screens/Setup";
import { Find } from "./screens/Find";
import { Write } from "./screens/Write";
import { Apply } from "./screens/Apply";
import { Replies } from "./screens/Replies";
import { Pill, Problem } from "./ui";

/**
 * The shell: the state every step reads, and which step is on screen.
 *
 * Jobs, health and stats are loaded here rather than per screen because the steps disagree about the
 * same numbers otherwise — Write finishes 83 letters and Send, holding its own older copy, still says
 * there is nothing to send. One `refresh` after any run keeps the whole line honest.
 */

/** Every step has a screen, so any of them can be addressed by hash. */
function hashStep(): StepKey | undefined {
  const raw = window.location.hash.replace(/^#/, "");
  return isOwnStep(raw) ? raw : undefined;
}

export function App() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [health, setHealth] = useState<Health>();
  const [stats, setStats] = useState<Stats>();
  const [cv, setCv] = useState<CvStatus>();
  const [failure, setFailure] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [step, setStep] = useState<StepKey | undefined>(hashStep);

  const refresh = useCallback(async () => {
    try {
      const [jobsPayload, healthPayload, statsPayload, cvPayload] = await Promise.all([
        api.jobs(),
        api.health(),
        api.stats(),
        api.cv(),
      ]);
      setJobs(jobsFrom(jobsPayload));
      setHealth(healthPayload);
      setStats(statsPayload);
      setCv(cvPayload);
      setFailure(undefined);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not reach the server.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // The hash is the address of a step, so Back works and a reload stays put — which matters when a
  // ten-minute drafting run makes reloading tempting.
  useEffect(() => {
    const onHash = () => setStep(hashStep());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const go = useCallback((key: StepKey) => {
    window.location.hash = key;
    setStep(key);
  }, []);

  /**
   * With no hash, open on the first unfinished step — but decide that once, on arrival.
   *
   * Somebody who has already fetched and written should land on Apply, not on Find with 87 rows
   * telling them to fetch again. Recomputing it on every refresh looked equivalent and was not:
   * saving the first profile answer marks Setup done, so the next refresh moved the screen out from
   * under the person still filling in the other four fields. The landing step is a decision about
   * where to arrive, not a property to keep re-deriving.
   */
  const settled = useRef(false);
  useEffect(() => {
    if (loading || settled.current) return;
    settled.current = true;
    if (!hashStep()) setStep(nextStep(health, stats));
  }, [loading, health, stats]);

  const active: StepKey = step ?? "find";

  return (
    <div className="min-h-dvh bg-neutral-50 text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100">
      <header className="sticky top-0 z-20 border-b border-neutral-200/80 bg-white/80 backdrop-blur-md dark:border-neutral-800 dark:bg-neutral-950/80">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 sm:px-6">
          <span className="flex items-center gap-2 font-semibold tracking-tight">
            <span className="flex size-7 items-center justify-center rounded-lg bg-indigo-600 text-sm font-bold text-white">
              s
            </span>
            solo
            <span className="hidden text-sm font-normal text-neutral-500 sm:inline">
              job applications, on your own machine
            </span>
          </span>

          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            {/*
              What the tool can actually do right now, stated where it is read rather than found out
              when a button does nothing. Each one is a real prerequisite: no SMTP means no sending,
              no model means letters come from templates, no resume means nothing true to say.
            */}
            {cv?.resumeLabel ? (
              <button type="button" onClick={() => go("setup")} title="The resume every new letter quotes and attaches. Click to change.">
                <Pill tone="accent" icon="file">
                  <span className="max-w-[9rem] truncate">{cv.resumeLabel}</span>
                </Pill>
              </button>
            ) : cv && cv.count === 0 ? (
              <button type="button" onClick={() => go("setup")} title="Nothing can be drafted until there is a resume">
                <Pill tone="warn" icon="alert">no resume</Pill>
              </button>
            ) : null}

            {health?.ollama ? (
              <Pill
                tone={health.ollama.reachable ? "plain" : "warn"}
                title={health.ollama.reachable ? "Letters are written on this machine" : "Letters would come from templates"}
              >
                {health.ollama.reachable ? (health.ollama.model ?? "local model") : "templates only"}
              </Pill>
            ) : null}

            {health?.smtp ? (
              <Pill
                tone={health.sendingArmed ? "warn" : "plain"}
                icon={health.sendingArmed ? "alert" : undefined}
                title={`Sending from ${health.smtp}`}
              >
                {health.sendingArmed ? "sending armed" : "sending off"}
              </Pill>
            ) : health ? (
              <Pill tone="warn" icon="alert">no SMTP</Pill>
            ) : null}
          </div>
        </div>
      </header>

      <StepRail active={active} health={health} stats={stats} go={go} />

      <main className="mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-8">
        {failure ? (
          <Problem why={failure} retry={() => void refresh()} />
        ) : loading ? (
          <Skeleton />
        ) : active === "setup" ? (
          <Setup health={health} onSaved={() => void refresh()} go={go} />
        ) : active === "write" ? (
          <Write
            jobs={jobs}
            state={stateOf("write", health, stats)}
            secondsPerDraft={health?.secondsPerDraft ?? 7}
            secondsMeasured={health?.secondsPerDraftMeasured === true}
            onFinished={() => void refresh()}
            go={go}
          />
        ) : active === "replies" ? (
          <Replies jobs={jobs} health={health} onChanged={() => void refresh()} go={go} />
        ) : active === "apply" ? (
          <Apply
            jobs={jobs}
            state={stateOf("apply", health, stats)}
            health={health}
            resumeId={cv?.resumeId}
            onFinished={() => void refresh()}
            go={go}
          />
        ) : (
          /* Find is the fallback rather than Send: it is the only step that is safe and useful in
             every state, and the one a fresh clone needs first. */
          <Find stats={stats} onSaved={() => void refresh()} go={go} />
        )}
      </main>
    </div>
  );
}

function Skeleton() {
  return (
    <div className="space-y-2" aria-hidden="true">
      {Array.from({ length: 4 }, (_unused, index) => (
        <div
          key={index}
          className="animate-pulse rounded-lg border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900"
        >
          <div className="h-3 w-2/5 rounded bg-neutral-200 dark:bg-neutral-800" />
          <div className="mt-2.5 h-2.5 w-1/4 rounded bg-neutral-200 dark:bg-neutral-800" />
        </div>
      ))}
    </div>
  );
}

export { routeOf };
