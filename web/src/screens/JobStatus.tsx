import { useState } from "react";
import { api, type Job, type Status } from "../api";
import { Button } from "../ui";

/**
 * Correcting what happened to an application.
 *
 * ── Why this is not a nicety ──────────────────────────────────────────────────
 *
 * Every other control here moves an application forward. Nothing moved one back, so a mis-clicked
 * "I submitted it" marked a job SENT permanently — it left the queue, stopped being draftable, and
 * counted as applied in every number on the rail. The only fix was to edit data/jobs.json by hand.
 *
 * A rejection had the same problem from the other end: it is the most common outcome of applying and
 * there was nowhere to write it down, so a tracker of 207 jobs could never show what had actually
 * come of them.
 */
const CHOICES: Array<{ value: Status; label: string; hint: string }> = [
  { value: "NEW", label: "Not applied", hint: "Put it back in the queue — undoes a mis-click" },
  { value: "SENT", label: "Applied", hint: "Submitted, waiting to hear" },
  { value: "REPLIED", label: "Replied", hint: "They came back to you" },
  { value: "REJECTED", label: "Rejected", hint: "A no, so it stops counting as open" },
  { value: "GHOSTED", label: "Ghosted", hint: "Long enough that it is not happening" },
];

/**
 * Every status has a name, including the ones you cannot set.
 *
 * `DRAFTED` is applied by the app when a letter is written, so it is never in the list above — and
 * without an entry here the control read "Status: DRAFTED", shouting an internal enum at the user.
 */
const NAMES: Record<Status, string> = {
  NEW: "Not applied",
  DRAFTED: "Letter ready",
  SENT: "Applied",
  REPLIED: "Replied",
  REJECTED: "Rejected",
  GHOSTED: "Ghosted",
};

export function JobStatus({ job, onChanged }: { job: Job; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();

  const set = async (status: Status) => {
    setBusy(true);
    setFailure(undefined);
    try {
      await api.setStatus(job.id, status);
      setOpen(false);
      onChanged();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not change that.");
    } finally {
      setBusy(false);
    }
  };



  return (
    <span className="relative inline-flex">
      <Button size="sm" onClick={() => setOpen((value) => !value)} disabled={busy}>
        {busy ? "…" : `Status: ${NAMES[job.status] ?? job.status}`}
      </Button>

      {open ? (
        <span className="absolute right-0 top-full z-10 mt-1 w-60 rounded-xl bg-white p-1.5 shadow-lg ring-1 ring-neutral-200 dark:bg-neutral-900 dark:ring-neutral-700">
          {CHOICES.map((choice) => (
            <button
              key={choice.value}
              type="button"
              onClick={() => void set(choice.value)}
              disabled={busy}
              className={`block w-full rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-neutral-100 dark:hover:bg-neutral-800 ${
                choice.value === job.status ? "bg-neutral-100 dark:bg-neutral-800" : ""
              }`}
            >
              <span className="block text-sm font-medium">{choice.label}</span>
              <span className="block text-xs text-neutral-500">{choice.hint}</span>
            </button>
          ))}
          {failure ? (
            <span className="block px-2.5 py-1.5 text-xs text-red-700 dark:text-red-400">{failure}</span>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}
