import { useEffect, useState } from "react";
import { api, type AnswerField } from "../../api";
import { Button, Panel, Problem } from "../../ui";

/**
 * The handful of facts a recruiter asks before anything else.
 *
 * ── Why the values start blank and nothing here guesses them ──────────────────
 *
 * These are facts about a person, not defaults. A letter that states a notice period the user never
 * gave is the same class of mistake as one claiming a language they have never written — and it goes
 * out under their name to a real employer. So every field starts empty, the examples are visibly
 * examples, and an empty field is safe: the server writes only answered lines, and a letter may only
 * mention a topic that has one.
 */
export function Answers({ onSaved }: { onSaved: () => void }) {
  const [fields, setFields] = useState<AnswerField[]>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  const load = () => {
    void api
      .answers()
      .then((state) => {
        setFields(state.fields);
        setValues(Object.fromEntries(state.fields.map((f) => [f.key, f.value])));
      })
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error.message : "Could not read your answers."),
      );
  };
  useEffect(load, []);

  if (failure && !fields) return <Problem why={failure} retry={load} />;

  const answered = fields?.filter((f) => (values[f.key] ?? "").trim() !== "").length ?? 0;
  const dirty = fields?.some((f) => (values[f.key] ?? "") !== f.value) ?? false;

  const save = async () => {
    setSaving(true);
    setFailure(undefined);
    try {
      const state = await api.saveAnswers(values);
      setFields(state.fields);
      setValues(Object.fromEntries(state.fields.map((f) => [f.key, f.value])));
      setSaved(true);
      window.setTimeout(() => setSaved(false), 2200);
      onSaved();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not save.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      {failure ? <Problem why={failure} /> : null}

      <Panel title="What a recruiter asks first">
        <p className="mt-1.5 text-sm text-neutral-600 dark:text-neutral-400">
          A letter may only mention one of these once you have answered it. Leave anything you are
          unsure of empty — blank is safe, and a guess would go out under your name.
        </p>

        {fields === undefined ? (
          <p className="mt-3 text-sm text-neutral-500">Loading…</p>
        ) : (
          <div className="mt-4 space-y-4">
            {fields.map((field) => (
              <div key={field.key}>
                <label htmlFor={`answer-${field.key}`} className="block text-sm font-medium">
                  {field.label}
                </label>
                <p className="mt-0.5 text-xs text-neutral-500">{field.help}</p>
                {field.long ? (
                  <textarea
                    id={`answer-${field.key}`}
                    rows={2}
                    value={values[field.key] ?? ""}
                    onChange={(event) =>
                      setValues((current) => ({ ...current, [field.key]: event.target.value }))
                    }
                    placeholder={`e.g. ${field.placeholder}`}
                    className="mt-1.5 w-full rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-sm placeholder:text-neutral-400 dark:border-neutral-700 dark:bg-neutral-900"
                  />
                ) : (
                  <input
                    id={`answer-${field.key}`}
                    value={values[field.key] ?? ""}
                    onChange={(event) =>
                      setValues((current) => ({ ...current, [field.key]: event.target.value }))
                    }
                    placeholder={`e.g. ${field.placeholder}`}
                    className="mt-1.5 w-full rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-sm placeholder:text-neutral-400 dark:border-neutral-700 dark:bg-neutral-900"
                  />
                )}
                {/* What this answer actually unlocks, so an empty field reads as a consequence
                    rather than as an unfinished form. */}
                <p className="mt-1 text-xs text-neutral-400">
                  {(values[field.key] ?? "").trim()
                    ? `Letters may mention ${field.licenses}.`
                    : `Until this is filled, no letter may mention ${field.licenses}.`}
                </p>
              </div>
            ))}
          </div>
        )}

        <div className="mt-5 flex flex-wrap items-center gap-3 border-t border-neutral-200 pt-3 dark:border-neutral-800">
          <Button kind="primary" onClick={() => void save()} disabled={saving || !dirty}>
            {saving ? "Saving…" : saved ? "Saved ✓" : "Save answers"}
          </Button>
          <span className="text-sm text-neutral-500">
            {answered} of {fields?.length ?? 0} answered
            {dirty ? " · unsaved changes" : ""}
          </span>
        </div>
      </Panel>
    </div>
  );
}
