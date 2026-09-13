import { useEffect, useState } from "react";
import { api, type TemplateFile } from "../../api";
import { Button, Panel, Problem } from "../../ui";

/**
 * The shapes every letter is poured into when no model is available.
 *
 * ── Why these are worth editing ───────────────────────────────────────────────
 *
 * Drafting walks a chain — Claude, then a local model, then these. The template is what runs when
 * Ollama is not up, and it is also the floor the other two are measured against, so its wording ends
 * up in real applications. It was editable from the old screens and from nowhere at all after they
 * were removed.
 *
 * Preview renders against a real opening from your tracker rather than a made-up one, because a
 * placeholder that silently resolves to nothing only shows itself against real data.
 */
export function Templates() {
  const [templates, setTemplates] = useState<TemplateFile[]>();
  const [active, setActive] = useState<string>();
  const [draft, setDraft] = useState("");
  const [preview, setPreview] = useState<{ rendered: string; words: number }>();
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState<"save" | "preview">();
  const [saved, setSaved] = useState(false);

  const load = () => {
    void api
      .templates()
      .then((list) => {
        setTemplates(list);
        const first = list[0];
        setActive((current) => current ?? first?.key);
        if (first) setDraft((current) => (current === "" ? first.content : current));
      })
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error.message : "Could not read the templates."),
      );
  };
  useEffect(load, []);

  const current = templates?.find((t) => t.key === active);
  const dirty = current !== undefined && draft !== current.content;

  const pick = (key: string) => {
    const found = templates?.find((t) => t.key === key);
    if (!found) return;
    setActive(key);
    setDraft(found.content);
    setPreview(undefined);
    setFailure(undefined);
  };

  const save = async () => {
    if (!current) return;
    setBusy("save");
    setFailure(undefined);
    try {
      setTemplates(await api.saveTemplate(current.key, draft));
      setSaved(true);
      window.setTimeout(() => setSaved(false), 2200);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not save.");
    } finally {
      setBusy(undefined);
    }
  };

  const show = async () => {
    setBusy("preview");
    setFailure(undefined);
    try {
      setPreview(await api.previewTemplate(draft));
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not render that.");
      setPreview(undefined);
    } finally {
      setBusy(undefined);
    }
  };

  if (failure && !templates) return <Problem why={failure} retry={load} />;
  if (!templates) return <p className="text-sm text-neutral-500">Loading…</p>;

  return (
    <div className="space-y-4">
      {failure ? <Problem why={failure} /> : null}

      <Panel
        title="Letter templates"
        description="Used when no model is available, and as the shape the model is asked to fill. Placeholders in braces are replaced per job."
      >
        <div className="flex flex-wrap gap-1">
          {templates.map((template) => (
            <button
              key={template.key}
              type="button"
              onClick={() => pick(template.key)}
              aria-pressed={active === template.key}
              className={`rounded-lg px-3 py-1.5 text-sm transition-colors ${
                active === template.key
                  ? "bg-indigo-600 text-white shadow-sm"
                  : "text-neutral-600 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
              }`}
            >
              {template.label}
            </button>
          ))}
        </div>

        {current ? (
          <>
            <p className="mt-3 text-xs text-neutral-500">
              <span className="font-mono">templates/{current.file}</span>
            </p>
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              rows={16}
              spellCheck={false}
              aria-label={`${current.label} template`}
              className="mt-1.5 w-full rounded-lg bg-white px-3 py-2 font-mono text-xs leading-relaxed ring-1 ring-neutral-300 focus:outline-none focus:ring-2 focus:ring-indigo-500 dark:bg-neutral-900 dark:ring-neutral-700"
            />

            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-neutral-200 pt-3 dark:border-neutral-800">
              <Button kind="primary" icon="check" onClick={() => void save()} disabled={busy !== undefined || !dirty}>
                {busy === "save" ? "Saving…" : saved ? "Saved ✓" : "Save template"}
              </Button>
              <Button onClick={() => void show()} disabled={busy !== undefined}>
                {busy === "preview" ? "Rendering…" : "Preview on a real job"}
              </Button>
              {dirty ? <span className="text-xs text-neutral-500">unsaved changes</span> : null}
            </div>
          </>
        ) : null}
      </Panel>

      {preview ? (
        <Panel title={`Preview · ${preview.words} words`}>
          <pre className="max-h-80 overflow-y-auto whitespace-pre-wrap rounded-lg bg-neutral-50 p-3 font-sans text-sm leading-relaxed ring-1 ring-neutral-200 dark:bg-neutral-950/50 dark:ring-neutral-800">
            {preview.rendered}
          </pre>
        </Panel>
      ) : null}
    </div>
  );
}
