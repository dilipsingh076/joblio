import { useEffect, useRef, useState } from "react";
import { api, type ResumeEntry, type ResumeLibrary } from "../../api";
import { Button, Nothing, Panel, Problem } from "../../ui";

/**
 * The resume library, and which one letters are written from.
 *
 * ── Why selection is the loudest thing on this screen ─────────────────────────
 *
 * A letter quotes one CV verbatim, and with several on file the question "which one is this
 * application built from" has to be answerable before the letter is written, not after it has been
 * sent. So the active resume is stated once at the top in words, each card says plainly whether it
 * is the one in use, and switching is a single click that immediately changes what every later
 * letter and attachment will be.
 *
 * Uploading deliberately does not switch. Adding to a library and choosing from it are different
 * intentions, and making the newest upload active by surprise would silently re-ground every future
 * letter on a document the user was only filing away.
 */
export function Resumes({
  onChanged,
  onFilledProfile,
}: {
  onChanged: () => void;
  /** Offers the way on to the details that were just filled in, so they can be checked. */
  onFilledProfile?: () => void;
}) {
  const [library, setLibrary] = useState<ResumeLibrary>();
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [uploading, setUploading] = useState(false);
  const [open, setOpen] = useState<string>();
  const [filled, setFilled] = useState<string[]>();
  const [renaming, setRenaming] = useState<string>();
  const [draftLabel, setDraftLabel] = useState("");
  const file = useRef<HTMLInputElement>(null);

  const load = () => {
    void api
      .resumes()
      .then(setLibrary)
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error.message : "Could not read your resumes."),
      );
  };
  useEffect(load, []);

  const run = async (id: string, task: () => Promise<ResumeLibrary>) => {
    setBusy(id);
    setFailure(undefined);
    try {
      setLibrary(await task());
      onChanged();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "That did not work.");
    } finally {
      setBusy(undefined);
    }
  };

  const upload = async (chosen: File) => {
    setUploading(true);
    setFailure(undefined);
    try {
      const next = await api.addResume(chosen);
      setLibrary(next);
      // What the document answered on your behalf. Empty on a later upload, because nothing that
      // already has a value is ever overwritten.
      setFilled(next.filled);
      onChanged();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not read that file.");
    } finally {
      setUploading(false);
      if (file.current) file.current.value = "";
    }
  };

  const picker = (
    <>
      <input
        ref={file}
        type="file"
        accept=".pdf,.docx,.doc,.txt,.md"
        className="hidden"
        onChange={(event) => {
          const chosen = event.target.files?.[0];
          if (chosen) void upload(chosen);
        }}
      />
      <Button kind="primary" onClick={() => file.current?.click()} disabled={uploading}>
        {uploading ? "Reading…" : "Add a resume"}
      </Button>
    </>
  );

  if (failure && !library) return <Problem why={failure} retry={load} />;
  if (!library) return <p className="text-sm text-neutral-500">Loading…</p>;

  const active = library.resumes.find((r) => r.id === library.active);

  return (
    <div className="space-y-4">
      {failure ? <Problem why={failure} /> : null}

      {/*
        Said here rather than left to be discovered on another tab: four fields quietly changing
        somewhere else is the kind of help that reads as a bug.
      */}
      {filled && filled.length > 0 ? (
        <Panel tone="accent">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <p className="min-w-0 text-sm text-indigo-900 dark:text-indigo-200">
              Read your <strong className="font-semibold">{asList(filled)}</strong> from that file and
              filled them in for you.
            </p>
            {onFilledProfile ? (
              <span className="ml-auto">
                <Button size="sm" onClick={onFilledProfile}>
                  Check them
                </Button>
              </span>
            ) : null}
          </div>
        </Panel>
      ) : null}

      {library.resumes.length === 0 ? (
        <Nothing title="No resume yet">
          Everything this app writes is quoted from your CV — without one, a letter has nothing true
          to say, so drafting and sending both refuse.
          <div className="mt-4 flex justify-center">{picker}</div>
          <p className="mt-3 text-xs text-neutral-500">
            PDF, Word or text, up to 8 MB. It stays on this machine.
          </p>
        </Nothing>
      ) : (
        <>
          {/* The one sentence this screen exists to make unambiguous. */}
          <Panel>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <p className="text-sm">
                Letters are written from{" "}
                <strong className="font-semibold">{active?.label ?? "nothing selected"}</strong>
                {active ? (
                  <span className="text-neutral-500">
                    {" "}
                    and <span className="font-mono text-xs">{active.filename}</span> is attached.
                  </span>
                ) : null}
              </p>
              <span className="ml-auto">{picker}</span>
            </div>
          </Panel>

          <ul className="space-y-2">
            {library.resumes.map((resume) => (
              <li key={resume.id}>
                <Card
                  resume={resume}
                  isActive={resume.id === library.active}
                  busy={busy === resume.id}
                  open={open === resume.id}
                  renaming={renaming === resume.id}
                  draftLabel={draftLabel}
                  onDraftLabel={setDraftLabel}
                  onToggle={() => setOpen((current) => (current === resume.id ? undefined : resume.id))}
                  onUse={() => void run(resume.id, () => api.activateResume(resume.id))}
                  onStartRename={() => {
                    setRenaming(resume.id);
                    setDraftLabel(resume.label);
                  }}
                  onRename={() => {
                    const label = draftLabel;
                    setRenaming(undefined);
                    void run(resume.id, () => api.renameResume(resume.id, label));
                  }}
                  onCancelRename={() => setRenaming(undefined)}
                  onDelete={() => void run(resume.id, () => api.deleteResume(resume.id))}
                />
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function Card({
  resume,
  isActive,
  busy,
  open,
  renaming,
  draftLabel,
  onDraftLabel,
  onToggle,
  onUse,
  onStartRename,
  onRename,
  onCancelRename,
  onDelete,
}: {
  resume: ResumeEntry;
  isActive: boolean;
  busy: boolean;
  open: boolean;
  renaming: boolean;
  draftLabel: string;
  onDraftLabel: (value: string) => void;
  onToggle: () => void;
  onUse: () => void;
  onStartRename: () => void;
  onRename: () => void;
  onCancelRename: () => void;
  onDelete: () => void;
}) {
  const [confirming, setConfirming] = useState(false);

  return (
    <article
      className={`rounded-lg border transition-colors ${
        isActive
          ? "border-blue-400 bg-blue-50/60 dark:border-blue-800 dark:bg-blue-950/30"
          : "border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900"
      }`}
    >
      <div className="flex flex-wrap items-start gap-3 p-4">
        {/* Hue alone would not carry this, so the state is also a word. */}
        <span
          aria-hidden="true"
          className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border ${
            isActive ? "border-blue-600 bg-blue-600" : "border-neutral-400"
          }`}
        >
          {isActive ? <span className="size-1.5 rounded-full bg-white" /> : null}
        </span>

        <div className="min-w-0 flex-1">
          {renaming ? (
            <div className="flex flex-wrap gap-2">
              <input
                value={draftLabel}
                onChange={(event) => onDraftLabel(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") onRename();
                  if (event.key === "Escape") onCancelRename();
                }}
                aria-label="Resume name"
                autoFocus
                className="w-56 rounded-md border border-neutral-300 bg-white px-2.5 py-1 text-sm dark:border-neutral-700 dark:bg-neutral-900"
              />
              <Button onClick={onRename} disabled={busy}>
                Save
              </Button>
              <Button onClick={onCancelRename}>Cancel</Button>
            </div>
          ) : (
            <h3 className="text-base font-medium leading-snug">
              {resume.label}
              {isActive ? (
                <span className="ml-2 rounded-full border border-blue-300 bg-blue-100 px-2 py-0.5 text-xs font-semibold text-blue-800 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-300">
                  In use
                </span>
              ) : null}
            </h3>
          )}

          <p className="mt-0.5 text-sm text-neutral-500">
            <span className="font-mono text-xs">{resume.filename}</span> ·{" "}
            {resume.chars.toLocaleString()} characters · added {when(resume.addedAt)}
          </p>

          {resume.sections.length > 0 ? (
            <p className="mt-1.5 flex flex-wrap gap-1">
              {resume.sections.map((section) => (
                <span
                  key={section}
                  className="rounded bg-neutral-100 px-1.5 py-0.5 font-mono text-xs text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400"
                >
                  {section}
                </span>
              ))}
            </p>
          ) : null}

          {/* What the parser could not find. Shown because a letter can only quote what was read. */}
          {resume.notes.length > 0 ? (
            <ul className="mt-1.5 space-y-0.5">
              {resume.notes.map((note) => (
                <li key={note} className="text-xs text-amber-700 dark:text-amber-500">
                  {note}
                </li>
              ))}
            </ul>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {isActive ? (
            <span className="text-xs text-neutral-500">Letters use this</span>
          ) : (
            <Button onClick={onUse} disabled={busy}>
              {busy ? "…" : "Use this one"}
            </Button>
          )}
          <Button onClick={onToggle}>{open ? "Hide" : "Read"}</Button>
        </div>
      </div>

      {open ? (
        <div className="border-t border-neutral-200 p-4 dark:border-neutral-800">
          <ResumeText id={resume.id} />
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-neutral-200 pt-3 dark:border-neutral-800">
            <Button onClick={onStartRename} disabled={busy}>
              Rename
            </Button>
            {confirming ? (
              <>
                <Button kind="danger" onClick={onDelete} disabled={busy}>
                  {busy ? "Deleting…" : "Delete for good"}
                </Button>
                <Button onClick={() => setConfirming(false)}>Keep it</Button>
                <span className="text-xs text-neutral-500">
                  Letters already written from it keep their text.
                </span>
              </>
            ) : (
              <Button onClick={() => setConfirming(true)} disabled={busy}>
                Delete
              </Button>
            )}
          </div>
        </div>
      ) : null}
    </article>
  );
}

/**
 * The extracted text, which is the thing that actually matters.
 *
 * Served per resume rather than only for the active one. Every card offers "Read", and serving only
 * the active resume's markdown meant the others had nothing to show — so two could not be compared
 * before choosing between them, which is most of what a library is for.
 */
function ResumeText({ id }: { id: string }) {
  const [text, setText] = useState<string>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setText(undefined);
    setFailed(false);
    void api
      .resumeText(id)
      .then((result) => setText(result.text))
      .catch(() => setFailed(true));
  }, [id]);

  if (failed) {
    return <p className="text-sm text-neutral-500">That resume&rsquo;s text could not be read.</p>;
  }
  if (text === undefined) return <p className="text-sm text-neutral-500">Loading…</p>;
  if (text.trim() === "") {
    return <p className="text-sm text-neutral-500">This resume has no readable text on file.</p>;
  }

  return (
    <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-md border border-neutral-200 bg-neutral-50 p-3 font-sans text-xs leading-relaxed text-neutral-700 dark:border-neutral-800 dark:bg-neutral-950/50 dark:text-neutral-300">
      {text}
    </pre>
  );
}

function when(iso: string): string {
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 30) return `${days} days ago`;
  return new Date(iso).toLocaleDateString();
}

/** "name, email and phone" — an Oxford-less list, because it is read as a sentence. */
function asList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
