import type { Health, Stats } from "./api";

/**
 * The order the work actually happens in.
 *
 * ── Why the app is a line and not a dashboard ─────────────────────────────────
 *
 * solo is one person on one machine doing one thing: applying. There is no team, no inbox of other
 * people's work, nothing to monitor. A dashboard answers "what is the state of everything" — a
 * question with one user and 87 rows nobody asks. The question actually being asked is "what do I do
 * next", and a dashboard answers that only by implication.
 *
 * So each step states what it is for, whether it can run yet, and what unblocks it when it cannot.
 * A step that is blocked says so where the button would be, rather than failing after the click.
 */

/**
 * Step 4 is "apply" rather than "send" because sending is only the smaller half of it.
 *
 * Measured on this feed, 78 of 87 openings publish a form and no address. Naming the step after the
 * mail route made the majority case look like an exception to it — and left the letters written for
 * those 78 with nowhere to go.
 */
export type StepKey = "setup" | "find" | "write" | "apply" | "replies";

export interface Step {
  key: StepKey;
  n: number;
  title: string;
  /** One line under the title — what this step is for, in the user's words. */
  blurb: string;
}

export const STEPS: Step[] = [
  {
    key: "setup",
    n: 1,
    title: "Setup",
    blurb: "Your CV and the answers recruiters ask for.",
  },
  { key: "find", n: 2, title: "Find", blurb: "Pull openings from the sources you pick." },
  { key: "write", n: 3, title: "Write", blurb: "A letter per employer, written on your machine." },
  {
    key: "apply",
    n: 4,
    title: "Apply",
    blurb: "Email the ones with an address, paste the rest into their form.",
  },
  { key: "replies", n: 5, title: "Replies", blurb: "What came back, and what to follow up." },
];

export interface Blocker {
  /** Stated as the thing that is missing, not as an error. */
  why: string;
  /** Where to go and fix it. */
  fix?: { label: string; step?: StepKey; href?: string };
}

export interface StepState {
  done: boolean;
  /** Non-empty means the step's main action cannot run yet. */
  blocked?: Blocker;
  /** The count that matters for this step, for the rail. */
  badge?: string;
}

/**
 * Whether a step can run, from the server's own health rather than from anything remembered here.
 *
 * All of these are real prerequisites the server enforces too — drafting without a CV produces
 * generic letters that go to real employers under the user's name, so it refuses. Stating it here
 * means it is read before the click instead of discovered after it.
 */
export function stateOf(key: StepKey, health: Health | undefined, stats: Stats | undefined): StepState {
  const gaps = health?.profileGaps ?? [];
  const total = stats?.total ?? 0;
  const drafted = stats?.drafted ?? 0;
  /**
   * Out-of-field roles are never drafted, so they must not be counted as work left.
   *
   * Counting them made the rail say "2 to write" while the screen said "0 still need one" — two
   * numbers for the same thing, disagreeing, with the rail's the wrong one.
   */
  const writable = Math.max(0, total - (stats?.likelyMismatch ?? 0));
  const undrafted = Math.max(0, writable - drafted);
  const sent = stats?.emailSent ?? 0;

  switch (key) {
    case "setup":
      return {
        done: gaps.length === 0,
        badge: gaps.length > 0 ? `${gaps.length} to fill` : undefined,
      };

    case "find":
      // Nothing gates fetching — it is the one step that works on a fresh clone.
      return { done: total > 0, badge: total > 0 ? `${total} saved` : undefined };

    case "write": {
      const blocked: Blocker | undefined =
        total === 0
          ? { why: "No openings yet.", fix: { label: "Find some", step: "find" } }
          : health && health.ollama?.reachable === false
            ? {
                why: `No local model answering at ${health.ollama.host ?? "Ollama"}, so letters would come from templates rather than be written.`,
                fix: { label: "Start Ollama, then reload", href: "#write" },
              }
            : undefined;
      return {
        // `undrafted === 0` alone: with nothing writable there is nothing left to do, and requiring
        // `writable > 0` left the step permanently unfinished when every opening was out of field.
        done: total > 0 && undrafted === 0,
        blocked,
        badge: undrafted > 0 ? `${undrafted} to write` : undefined,
      };
    }

    case "apply": {
      /**
       * A letter is the only prerequisite for the step as a whole.
       *
       * Missing SMTP used to block it, which was wrong once this step covered forms too: a form
       * application needs no mail server at all, so that warning belongs inside the mail route rather
       * than across the door to both.
       */
      const blocked: Blocker | undefined =
        drafted === 0
          ? { why: "No letters written yet.", fix: { label: "Write them", step: "write" } }
          : undefined;
      return { done: sent > 0, blocked, badge: drafted > 0 ? `${drafted} ready` : undefined };
    }

    case "replies":
      return { done: false, badge: sent > 0 ? `${sent} sent` : undefined };
  }
}

/** Every step is drawn by this app now, so the whole line is addressable. */
export const OWN_STEPS = STEPS;

export function isOwnStep(key: string): key is StepKey {
  return OWN_STEPS.some((step) => step.key === key);
}

/**
 * The first unfinished step, which is where the app opens.
 *
 * An unanswered profile opens on Setup. That is deliberate: a letter cannot mention a notice period
 * or visa status until one is filled in, and discovering that after 80 letters have been written is
 * the expensive order to find out.
 */
export function nextStep(health: Health | undefined, stats: Stats | undefined): StepKey {
  const found = OWN_STEPS.find((step) => !stateOf(step.key, health, stats).done);
  return found?.key ?? "apply";
}
