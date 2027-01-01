import { useEffect, useState } from "react";
import { api, type CvDetails, type CvEdits } from "../api";
import { useToast } from "./Toast";
import { Button, Card, Input } from "../primitives";

type ListKey = "skills" | "jobs" | "education" | "certifications";

const SKILL_GROUPS = [
  ["work", "Used in a job"],
  ["project", "Used in a project"],
  ["listed", "Only listed on the CV"],
  ["you", "Added by you"],
] as const;

const LISTS: Array<{ key: Exclude<ListKey, "skills">; title: string; placeholder: string }> = [
  { key: "jobs", title: "Jobs", placeholder: "Developer — Acme (Jan 2020 – Mar 2021)" },
  { key: "education", title: "Education", placeholder: "BSc Computer Science, Pune University (2016 – 2019)" },
  { key: "certifications", title: "Certificates", placeholder: "AWS Certified Developer (2024)" },
];

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const years = (value?: number) => (value === undefined ? "" : `${value} ${value === 1 ? "year" : "years"}`);

interface Props {
  resumeId: string;
  /** Match scores depend on this, so the job list is stale after a change. */
  onChanged: () => void;
}

/** What was read from the resume. Match scores and the claim check use it, so it can be corrected here. */
export function CvDetailsCard({ resumeId, onChanged }: Props) {
  const { toast } = useToast();
  const [details, setDetails] = useState<CvDetails | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [openSkill, setOpenSkill] = useState<string | null>(null);
  const [typed, setTyped] = useState<Partial<Record<ListKey | "years", string>>>({});

  useEffect(() => {
    let current = true;
    setDetails(null);
    setFailed(false);
    setTyped({});
    setOpenSkill(null);
    api
      .cvDetails(resumeId)
      .then((loaded) => current && setDetails(loaded))
      .catch(() => current && setFailed(true));
    return () => {
      current = false;
    };
  }, [resumeId]);

  if (failed) return <p className="text-xs text-rose-700">Could not load the CV details. Reload the page to try again.</p>;
  if (!details) return <div className="h-24 animate-pulse bg-slate-100 rounded-2xl" />;
  const { record, edits } = details;

  const save = async (next: CvEdits, field?: ListKey | "years") => {
    setSaving(true);
    try {
      setDetails(await api.saveCvEdits(resumeId, next));
      if (field) setTyped((old) => ({ ...old, [field]: "" }));
      onChanged();
    } catch (err) {
      toast((err as Error).message || "Could not save", "error");
    } finally {
      setSaving(false);
    }
  };

  const without = (list: string[], value: string) => list.filter((item) => !same(item, value));

  const remove = (key: ListKey, value: string) => {
    const { added, removed } = edits[key];
    const mine = added.some((item) => same(item, value));
    void save({ ...edits, [key]: { added: without(added, value), removed: mine ? removed : [...removed, value] } });
  };

  const add = (key: ListKey) => {
    const value = typed[key]?.trim();
    if (!value) return;
    const { added, removed } = edits[key];
    const wasRemoved = removed.some((item) => same(item, value));
    void save(
      { ...edits, [key]: { added: wasRemoved ? added : [...without(added, value), value], removed: without(removed, value) } },
      key,
    );
  };

  const putBack = (key: ListKey, value: string) =>
    void save({ ...edits, [key]: { ...edits[key], removed: without(edits[key].removed, value) } });

  const addRow = (key: ListKey, placeholder: string, label: string) => (
    <form
      className="flex items-center gap-2 max-w-xl"
      onSubmit={(e) => {
        e.preventDefault();
        add(key);
      }}
    >
      <Input
        variant="subtle"
        size="sm"
        aria-label={label}
        placeholder={placeholder}
        value={typed[key] ?? ""}
        onChange={(e) => setTyped({ ...typed, [key]: e.target.value })}
      />
      <Button type="submit" variant="neutral" size="xs-xl" disabled={saving || !typed[key]?.trim()}>
        Add
      </Button>
    </form>
  );

  const removedRow = (key: ListKey) =>
    edits[key].removed.length > 0 && (
      <p className="text-xs text-slate-500">
        Removed:{" "}
        {edits[key].removed.map((item) => (
          <button
            key={item}
            type="button"
            disabled={saving}
            onClick={() => putBack(key, item)}
            className="mr-2 underline hover:text-indigo-700 cursor-pointer"
          >
            {item} (put back)
          </button>
        ))}
      </p>
    );

  const removeButton = (key: ListKey, value: string) => (
    <button
      type="button"
      disabled={saving}
      onClick={() => remove(key, value)}
      aria-label={`Remove ${value}`}
      className="shrink-0 px-1 text-slate-400 hover:text-rose-600 cursor-pointer"
    >
      ✕
    </button>
  );

  const opened = record.skills.find((skill) => skill.name === openSkill);

  return (
    <Card variant="elevated" radius="3xl" padding="panel" className="space-y-5 text-xs text-slate-700">
      <div>
        <h3 className="text-base font-black text-slate-900">What was read from this CV</h3>
        <p className="text-slate-500 mt-0.5">
          Match scores and the check on your letters use this. Remove what is wrong and add what is missing.
        </p>
      </div>

      <section className="space-y-2">
        <h4 className="font-bold text-slate-900">Experience: {years(record.years) || "not found"}</h4>
        {record.yearsEvidence && (
          <p className="text-slate-500">
            {record.yearsFrom === "dates" ? "Counted from your job dates." : record.yearsFrom === "cv" ? `From “${record.yearsEvidence}”` : "Set by you."}
          </p>
        )}
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (typed.years?.trim()) void save({ ...edits, years: Number(typed.years) }, "years");
          }}
        >
          <Input
            variant="subtle"
            size="sm"
            type="number"
            min={0}
            max={60}
            step={0.5}
            fullWidth={false}
            aria-label="Years of experience"
            placeholder="Years"
            value={typed.years ?? ""}
            onChange={(e) => setTyped({ ...typed, years: e.target.value })}
            className="w-24"
          />
          <Button type="submit" variant="neutral" size="xs-xl" disabled={saving || !typed.years?.trim()}>
            Change
          </Button>
          {edits.years !== undefined && (
            <Button type="button" variant="neutral" size="xs-xl" disabled={saving} onClick={() => void save({ ...edits, years: undefined })}>
              Use the CV's figure
            </Button>
          )}
        </form>
      </section>

      <section className="space-y-3">
        <h4 className="font-bold text-slate-900">Skills</h4>
        {SKILL_GROUPS.map(([where, title]) => {
          const skills = record.skills.filter((skill) => skill.where === where);
          return (
            skills.length > 0 && (
              <div key={where} className="space-y-1.5">
                <p className="text-slate-500">{title}</p>
                <div className="flex flex-wrap gap-1.5">
                  {skills.map((skill) => (
                    <span
                      key={skill.name}
                      className={`inline-flex items-center rounded-lg border pl-2 pr-1 py-0.5 ${
                        openSkill === skill.name ? "bg-indigo-50 border-indigo-300" : "bg-white border-slate-200"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setOpenSkill(openSkill === skill.name ? null : skill.name)}
                        aria-expanded={openSkill === skill.name}
                        className="font-semibold text-slate-800 cursor-pointer"
                      >
                        {skill.name}
                      </button>
                      {removeButton("skills", skill.name)}
                    </span>
                  ))}
                </div>
                {opened?.where === where && (
                  <p className="text-slate-600">
                    “{opened.evidence}”
                    {opened.years !== undefined &&
                      ` In jobs that lasted ${years(opened.years)}${opened.lastUsed ? `, up to ${opened.lastUsed.toLowerCase() === "present" ? "now" : opened.lastUsed}` : ""}.`}
                  </p>
                )}
              </div>
            )
          );
        })}
        {removedRow("skills")}
        {addRow("skills", "Docker", "Add a skill")}
      </section>

      {LISTS.map(({ key, title, placeholder }) => {
        const items = key === "jobs" ? record.jobs.map((job) => job.line) : record[key];
        return (
          <section key={key} className="space-y-1.5">
            <h4 className="font-bold text-slate-900">{title}</h4>
            {items.length === 0 && <p className="text-slate-500">None found.</p>}
            {items.map((item) => (
              <div key={item} className="flex items-start justify-between gap-2">
                <span>{item}</span>
                {removeButton(key, item)}
              </div>
            ))}
            {removedRow(key)}
            {addRow(key, placeholder, `Add to ${title.toLowerCase()}`)}
          </section>
        );
      })}
    </Card>
  );
}
