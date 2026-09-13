import { STEPS, stateOf, type StepKey } from "./flow";
import type { Health, Stats } from "./api";
import { Icon } from "./ui";

/**
 * Where you are, what is behind you, and what is left.
 *
 * ── Why the whole line is always visible ──────────────────────────────────────
 *
 * The steps are not independent screens: a letter cannot be sent before it is written, and the
 * reason a step looks empty is usually something belonging to the step before it. Showing the line
 * makes that legible without visiting each one.
 *
 * The connecting rule is drawn behind the markers and filled only as far as the work has actually
 * got, so progress is a thing you can see at a glance rather than a count to be read and compared.
 */
export function StepRail({
  active,
  health,
  stats,
  go,
}: {
  active: StepKey;
  health?: Health;
  stats?: Stats;
  go: (key: StepKey) => void;
}) {
  const states = STEPS.map((step) => stateOf(step.key, health, stats));
  const doneCount = states.filter((state) => state.done).length;
  const filled = (doneCount / STEPS.length) * 100;

  return (
    <nav
      aria-label="Steps"
      className="border-b border-neutral-200/80 bg-white dark:border-neutral-800 dark:bg-neutral-950"
    >
      {/*
        Overall progress, along the top edge.
        It used to be a rule drawn behind the markers, which put a line straight through the step
        labels and read as strikethrough — the opposite of "done". Here it crosses nothing.
      */}
      <div aria-hidden="true" className="h-0.5 w-full bg-neutral-100 dark:bg-neutral-900">
        <span
          className="block h-0.5 bg-emerald-500 transition-[width] duration-500"
          style={{ width: `${Math.min(100, filled)}%` }}
        />
      </div>

      <div className="mx-auto max-w-5xl px-4 sm:px-6">
        <ol className="relative flex gap-1 overflow-x-auto">
          {STEPS.map((step, index) => {
            const state = states[index]!;
            const current = step.key === active;

            return (
              <li key={step.key} className="relative shrink-0">
                <button
                  type="button"
                  onClick={() => go(step.key)}
                  aria-current={current ? "step" : undefined}
                  title={step.blurb}
                  className={`group flex items-center gap-2 rounded-lg px-3 py-2.5 text-sm transition-colors
                    focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 ${
                      current
                        ? "text-neutral-900 dark:text-neutral-100"
                        : "text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-100"
                    }`}
                >
                  {/*
                    The number is the order and the tick is the progress — both, rather than colour
                    alone, since this is the one control that says where you are.
                  */}
                  <span
                    className={`flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ring-2 ring-white transition-colors dark:ring-neutral-950 ${
                      state.done
                        ? "bg-emerald-500 text-white"
                        : current
                          ? "bg-indigo-600 text-white"
                          : "bg-neutral-200 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400"
                    }`}
                  >
                    {state.done ? <Icon name="check" className="size-3.5" /> : step.n}
                  </span>

                  <span className={current ? "font-semibold" : ""}>{step.title}</span>

                  {state.badge ? (
                    <span
                      className={`rounded-full px-1.5 py-0.5 text-xs tabular-nums ${
                        state.blocked
                          ? "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300"
                          : "bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400"
                      }`}
                    >
                      {state.badge}
                    </span>
                  ) : null}
                </button>

                {/* The active step gets a rule of its own, so "where I am" survives the tick colour. */}
                <span
                  aria-hidden="true"
                  className={`absolute inset-x-2 -bottom-px h-0.5 rounded-full transition-colors ${
                    current ? "bg-indigo-600 dark:bg-indigo-500" : "bg-transparent"
                  }`}
                />
              </li>
            );
          })}
        </ol>
      </div>
    </nav>
  );
}
