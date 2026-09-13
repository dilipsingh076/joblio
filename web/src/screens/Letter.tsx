import { useEffect, useState } from "react";
import { api, type JobDetail } from "../api";
import { Button, Icon, Panel, Problem } from "../ui";

/**
 * The letter itself — readable, correctable, and re-writable.
 *
 * ── Why editing matters more than regenerating ────────────────────────────────
 *
 * This text goes to a real employer under the user's name, so being able to read it before it goes
 * is the minimum. But a model that writes three good paragraphs and one wrong sentence should cost
 * one edit, not a whole new draft — regenerating rerolls the three that were already right, and on
 * a local 3B model that is twenty seconds to get back to where you were.
 *
 * So: edit is the cheap, exact fix and sits closest to the text. Rewriting is the expensive,
 * approximate one and asks what to change, because a rewrite with no new information is just
 * another roll of the same dice.
 */
export function Letter({
  jobId,
  detail,
  onChanged,
}: {
  jobId: string;
  detail: JobDetail;
  /** A new detail after a save or rewrite, so the caller's cache stays truthful. */
  onChanged: (next: JobDetail) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [subject, setSubject] = useState(detail.draft?.subject ?? "");
  const [body, setBody] = useState(detail.draft?.emailBody ?? "");
  const [asking, setAsking] = useState(false);
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState<"save" | "rewrite" | "cover">();
  const [failure, setFailure] = useState<string>();
  const [copied, setCopied] = useState<"letter" | "subject" | "cover">();

  // A rewrite replaces the text under the editor, so the fields follow the draft rather than
  // holding whatever was typed against the previous version.
  useEffect(() => {
    setSubject(detail.draft?.subject ?? "");
    setBody(detail.draft?.emailBody ?? "");
  }, [detail.draft?.generatedAt, detail.draft?.editedAt]);

  const draft = detail.draft;
  if (!draft) return null;

  const dirty = subject !== draft.subject || body !== draft.emailBody;

  const save = async () => {
    setBusy("save");
    setFailure(undefined);
    try {
      onChanged(await api.saveDraft(jobId, { subject, emailBody: body }));
      setEditing(false);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not save the letter.");
    } finally {
      setBusy(undefined);
    }
  };

  const rewrite = async () => {
    setBusy("rewrite");
    setFailure(undefined);
    try {
      onChanged(await api.draftOne(jobId, { force: true, instructions: instructions.trim() || undefined }));
      setAsking(false);
      setInstructions("");
      setEditing(false);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not rewrite the letter.");
    } finally {
      setBusy(undefined);
    }
  };

  const writeCover = async () => {
    setBusy("cover");
    setFailure(undefined);
    try {
      onChanged(await api.writeCover(jobId));
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not write a cover letter.");
    } finally {
      setBusy(undefined);
    }
  };

  const copy = async (what: "letter" | "subject" | "cover") => {
    const text = what === "letter" ? body : what === "cover" ? (draft.coverLetter ?? "") : subject;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Clipboard permission can be refused even on localhost, and the copy is the whole point of
      // the form route — losing it means retyping a letter by hand.
      const scratch = document.createElement("textarea");
      scratch.value = text;
      scratch.style.position = "fixed";
      scratch.style.opacity = "0";
      document.body.append(scratch);
      scratch.select();
      document.execCommand("copy");
      scratch.remove();
    }
    setCopied(what);
    window.setTimeout(() => setCopied(undefined), 1600);
  };

  return (
    <div className="space-y-3">
      {failure ? <Problem why={failure} /> : null}

      {editing ? (
        <div className="rounded-lg bg-neutral-50 p-3 ring-1 ring-neutral-200 dark:bg-neutral-950/50 dark:ring-neutral-800">
          <label htmlFor={`subject-${jobId}`} className="block text-xs font-medium text-neutral-500">
            Subject
          </label>
          <input
            id={`subject-${jobId}`}
            value={subject}
            onChange={(event) => setSubject(event.target.value)}
            className="mt-1 w-full rounded-lg bg-white px-2.5 py-1.5 text-sm ring-1 ring-neutral-300 focus:outline-none focus:ring-2 focus:ring-indigo-500 dark:bg-neutral-900 dark:ring-neutral-700"
          />
          <label htmlFor={`body-${jobId}`} className="mt-3 block text-xs font-medium text-neutral-500">
            Letter
          </label>
          <textarea
            id={`body-${jobId}`}
            value={body}
            onChange={(event) => setBody(event.target.value)}
            rows={14}
            className="mt-1 w-full rounded-lg bg-white px-2.5 py-2 font-sans text-sm leading-relaxed ring-1 ring-neutral-300 focus:outline-none focus:ring-2 focus:ring-indigo-500 dark:bg-neutral-900 dark:ring-neutral-700"
          />
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button kind="primary" icon="check" onClick={() => void save()} disabled={busy !== undefined || !dirty}>
              {busy === "save" ? "Saving…" : "Save letter"}
            </Button>
            <Button
              onClick={() => {
                setSubject(draft.subject);
                setBody(draft.emailBody);
                setEditing(false);
              }}
              disabled={busy !== undefined}
            >
              Cancel
            </Button>
            {dirty ? <span className="text-xs text-neutral-500">unsaved changes</span> : null}
          </div>
        </div>
      ) : (
        <div className="rounded-lg bg-neutral-50 p-3 ring-1 ring-neutral-200 dark:bg-neutral-950/50 dark:ring-neutral-800">
          <p className="text-xs font-medium text-neutral-500">Subject</p>
          <p className="mt-0.5 text-sm">{subject || <span className="text-neutral-400">none</span>}</p>
          <p className="mt-3 text-xs font-medium text-neutral-500">Letter</p>
          {/* Scrolls rather than pushing the controls off screen — these run to about 300 words. */}
          <pre className="mt-0.5 max-h-80 overflow-y-auto whitespace-pre-wrap font-sans text-sm leading-relaxed">
            {body}
          </pre>
        </div>
      )}

      {/* Where the words came from, and whether a person has since changed them. */}
      <p className="text-xs text-neutral-500">
        Written by {draft.generatedBy === "template" ? "a template" : (draft.model ?? draft.generatedBy)}
        {draft.resumeLabel ? ` from ${draft.resumeLabel}` : ""}
        {draft.editedAt ? " · edited by you" : ""}
      </p>

      {!editing ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button icon="pen" onClick={() => setEditing(true)}>
            Edit
          </Button>
          <Button onClick={() => setAsking((value) => !value)} disabled={busy !== undefined}>
            Rewrite with AI
          </Button>
          <Button kind="primary" onClick={() => void copy("letter")}>
            {copied === "letter" ? "Copied ✓" : "Copy letter"}
          </Button>
          <Button onClick={() => void copy("subject")} disabled={!subject}>
            {copied === "subject" ? "Copied ✓" : "Copy subject"}
          </Button>
          {/* Plenty of forms have a box for one, and it is more than half the generation time — so
              it is asked for rather than produced with every letter. */}
          {draft.coverLetter?.trim() ? (
            <Button onClick={() => void copy("cover")}>
              {copied === "cover" ? "Copied ✓" : "Copy cover letter"}
            </Button>
          ) : (
            <Button onClick={() => void writeCover()} disabled={busy !== undefined}>
              {busy === "cover" ? "Writing…" : "Add a cover letter"}
            </Button>
          )}
        </div>
      ) : null}

      {asking && !editing ? (
        <Panel tone="accent">
          <label htmlFor={`ask-${jobId}`} className="block text-sm font-medium">
            What should be different?
          </label>
          <p className="mt-0.5 text-xs text-indigo-900/70 dark:text-indigo-200/70">
            Naming a project from your CV works — it gets added to what the model is shown, so it can
            actually write about it. Leave this empty to simply try again.
          </p>
          <textarea
            id={`ask-${jobId}`}
            value={instructions}
            onChange={(event) => setInstructions(event.target.value)}
            rows={2}
            placeholder="e.g. Mention All Talk Chat, and keep it to three short paragraphs"
            className="mt-2 w-full rounded-lg bg-white px-2.5 py-2 text-sm ring-1 ring-indigo-200 placeholder:text-neutral-400 focus:outline-none focus:ring-2 focus:ring-indigo-500 dark:bg-neutral-900 dark:ring-indigo-900"
          />
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button kind="primary" onClick={() => void rewrite()} disabled={busy !== undefined}>
              {busy === "rewrite" ? "Writing…" : "Rewrite it"}
            </Button>
            <Button onClick={() => setAsking(false)} disabled={busy !== undefined}>
              Cancel
            </Button>
            <span className="flex items-center gap-1.5 text-xs text-indigo-900/70 dark:text-indigo-200/70">
              <Icon name="clock" className="size-3.5" />
              replaces the current letter
            </span>
          </div>
        </Panel>
      ) : null}
    </div>
  );
}
