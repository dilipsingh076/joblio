import { useEffect, useRef, useState } from "react";
import { api, type CvStatus, type Health } from "../api";
import type { StepKey } from "../flow";
import { Button, PageHead } from "../ui";
import { Profile } from "./setup/Profile";
import { Resumes } from "./setup/Resumes";
import { Answers } from "./setup/Answers";
import { Templates } from "./setup/Templates";

/**
 * Step 1 — everything a letter is built out of.
 *
 * ── Why three panels rather than one page ─────────────────────────────────────
 *
 * These are three different jobs done at different times: your details are set once, resumes are
 * added whenever you write a new one, and the standing answers are filled in the first time a
 * recruiter asks. On one scrolling page the resume library — the part with the most going on — sat
 * below a form nobody needed to see again, and the thing you came to do was never the thing on
 * screen.
 *
 * Each tab carries what is still missing from it, so the work left is readable without opening all
 * three.
 */

type Tab = "resumes" | "profile" | "answers" | "templates";

export function Setup({
  health,
  onSaved,
  go,
}: {
  health?: Health;
  onSaved: () => void;
  go: (key: StepKey) => void;
}) {
  const [tab, setTab] = useState<Tab>();
  const [cv, setCv] = useState<CvStatus>();
  const [senderReady, setSenderReady] = useState<boolean>();

  useEffect(() => {
    void api.cv().then(setCv).catch(() => undefined);
    void api
      .sender()
      .then((sender) => setSenderReady(Boolean(sender.name && sender.email)))
      .catch(() => setSenderReady(false));
  }, []);

  /**
   * Opens on the first thing that is actually missing — decided once, on arrival.
   *
   * In order of what blocks what: with no details a letter cannot be signed or replied to, with no
   * resume it has nothing true to say, and with no answers it simply says less.
   *
   * Settled rather than recomputed, because recomputing it moved the pane out from under the user:
   * saving your details cleared the first gap, which promoted "resumes" to the first missing thing
   * and swapped the panel away before the "Saved ✓" could even be read. Which tab to arrive on is a
   * decision about arriving, not a property to keep re-deriving.
   */
  const settled = useRef(false);
  useEffect(() => {
    if (settled.current || senderReady === undefined || cv === undefined) return;
    settled.current = true;
    // No resume is the first thing to fix, and fixing it fills most of the next tab for free.
    setTab(cv.count === 0 ? "resumes" : senderReady === false ? "profile" : "resumes");
  }, [senderReady, cv]);

  const active: Tab = tab ?? "resumes";

  const gaps = health?.profileGaps?.length ?? 0;

  /**
   * The resume comes first because everything else is downstream of it.
   *
   * It is the only thing here the app can read for itself: uploading one fills in your name, email,
   * phone and links, so arriving at a blank contact form before the document that answers it had the
   * order exactly backwards — it asked the user to type what the parser was about to extract.
   */
  const tabs: Array<{ key: Tab; label: string; note?: string }> = [
    {
      key: "resumes",
      label: "Resumes",
      note: cv ? (cv.count === 0 ? "start here" : cv.count > 1 ? `${cv.count}` : undefined) : undefined,
    },
    { key: "profile", label: "Your details", note: senderReady === false ? "needed" : undefined },
    { key: "answers", label: "Recruiter questions", note: gaps > 0 ? "blank" : undefined },
    // Last, because it is the only tab nothing is broken without.
    { key: "templates", label: "Letter templates" },
  ];

  return (
    <div className="space-y-6">
      <PageHead title="Setup">
        Who you are, the resumes to write from, and the answers a recruiter asks for. Everything here
        stays on this machine.
      </PageHead>

      <div className="flex flex-wrap gap-1 border-b border-neutral-200 dark:border-neutral-800">
        {tabs.map((entry) => (
          <button
            key={entry.key}
            type="button"
            onClick={() => setTab(entry.key)}
            aria-current={active === entry.key ? "page" : undefined}
            className={`-mb-px flex items-center gap-2 border-b-2 px-3 py-2 text-sm transition-colors ${
              active === entry.key
                ? "border-indigo-600 font-semibold text-neutral-900 dark:border-indigo-500 dark:text-neutral-100"
                : "border-transparent text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-100"
            }`}
          >
            {entry.label}
            {entry.note ? (
              <span
                className={`rounded-full px-1.5 py-0.5 text-xs ${
                  entry.note === "needed" || entry.note === "blank"
                    ? "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300"
                    : "bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400"
                }`}
              >
                {entry.note}
              </span>
            ) : null}
          </button>
        ))}
      </div>

      {active === "resumes" ? (
        <Resumes
          onChanged={() => {
            void api.cv().then(setCv).catch(() => undefined);
            // Uploading fills the blank parts of the profile, so its badge is stale until re-read.
            void api
              .sender()
              .then((sender) => setSenderReady(Boolean(sender.name && sender.email)))
              .catch(() => undefined);
            onSaved();
          }}
          onFilledProfile={() => setTab("profile")}
        />
      ) : active === "profile" ? (
        <Profile
          onSaved={() => {
            setSenderReady(true);
            onSaved();
          }}
        />
      ) : active === "answers" ? (
        <Answers onSaved={onSaved} />
      ) : (
        <Templates />
      )}

      {/* Onward only once there is something to apply with. */}
      {cv?.hasText && senderReady ? (
        <div className="border-t border-neutral-200 pt-4 dark:border-neutral-800">
          <Button kind="primary" icon="arrow" onClick={() => go("find")}>
            Next: find openings
          </Button>
        </div>
      ) : null}
    </div>
  );
}
