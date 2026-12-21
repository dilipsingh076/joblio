import { useEffect, useState } from "react";
import { api, type WorkPreferences as Prefs } from "../api";
import { useToast } from "./Toast";
import { Button, Card, Input, Select } from "../primitives";

const COUNTRIES = [
  "India",
  "United States",
  "United Kingdom",
  "Canada",
  "Europe",
  "UAE",
  "Singapore",
  "Australia",
  "Latin America",
  "Israel",
  "China",
];

interface Props {
  /** Compact: a one-line banner for the dashboard, shown until saved once. */
  compact?: boolean;
  onSaved?: () => void;
}

/** Where you can work. The match score rules out jobs you could not take. */
export function WorkPreferences({ compact = false, onSaved }: Props) {
  const { toast } = useToast();
  const [prefs, setPrefs] = useState<Prefs | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api
      .preferences()
      .then(setPrefs)
      .catch(() => setPrefs({}));
  }, []);

  if (!prefs) return null;
  if (compact && prefs.confirmed) return null;

  const save = async () => {
    setSaving(true);
    try {
      const saved = await api.savePreferences({
        country: prefs.country ?? "",
        remote: prefs.remote ?? true,
        relocate: prefs.relocate ?? false,
        cities: prefs.cities ?? [],
        sponsorship: prefs.sponsorship ?? true,
        languages: prefs.languages ?? ["English"],
      });
      setPrefs(saved);
      toast("Saved. Match scores now use these.", "success");
      onSaved?.();
    } catch (err) {
      toast((err as Error).message || "Could not save", "error");
    } finally {
      setSaving(false);
    }
  };

  const fields = (
    <div className="flex flex-wrap items-center gap-3 text-xs font-semibold text-slate-700">
      <label className="flex items-center gap-1.5">
        <span>I can work in</span>
        <Select
          variant="plain"
          size="sm-xl"
          value={prefs.country ?? ""}
          onChange={(e) => setPrefs({ ...prefs, country: e.target.value })}
        >
          <option value="">Choose a country</option>
          {[...new Set([...(prefs.country ? [prefs.country] : []), ...COUNTRIES])].map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </Select>
      </label>
      <label className="flex items-center gap-1.5 cursor-pointer">
        <input
          type="checkbox"
          checked={prefs.remote ?? true}
          onChange={(e) => setPrefs({ ...prefs, remote: e.target.checked })}
          className="rounded text-indigo-600"
        />
        <span>Remote jobs</span>
      </label>
      <label className="flex items-center gap-1.5 cursor-pointer">
        <input
          type="checkbox"
          checked={prefs.relocate ?? false}
          onChange={(e) => setPrefs({ ...prefs, relocate: e.target.checked })}
          className="rounded text-indigo-600"
        />
        <span>Willing to relocate</span>
      </label>
      <label className="flex items-center gap-1.5 cursor-pointer">
        <input
          type="checkbox"
          checked={prefs.sponsorship ?? true}
          onChange={(e) => setPrefs({ ...prefs, sponsorship: e.target.checked })}
          className="rounded text-indigo-600"
        />
        <span>I need visa sponsorship abroad</span>
      </label>
      <label className="flex items-center gap-1.5">
        <span>Languages</span>
        <Input
          variant="plain"
          size="sm"
          fullWidth={false}
          value={(prefs.languages ?? ["English"]).join(",")}
          onChange={(e) => setPrefs({ ...prefs, languages: e.target.value.split(",") })}
          placeholder="English, Hindi"
          className="font-bold w-40"
        />
      </label>
      <Button
        variant="primary-fade"
        size="sm"
        onClick={save}
        disabled={saving || !prefs.country}
      >
        {saving ? "Saving…" : "Save"}
      </Button>
    </div>
  );

  if (compact) {
    return (
      <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 space-y-2">
        <p className="text-sm font-bold text-amber-900">Where can you work?</p>
        <p className="text-xs text-amber-800">
          Jobs you can't take, such as US-only or on-site abroad, are scored down. We guessed from your profile;
          please check it.
        </p>
        {fields}
      </div>
    );
  }

  return (
    <Card variant="elevated" radius="3xl" padding="panel" className="space-y-3">
      <div>
        <h2 className="text-lg font-black text-slate-900 tracking-tight">Where you can work</h2>
        <p className="text-xs text-slate-500 mt-1">
          Every match score checks the job's location against this. Jobs ruled out by location, visa, language or profession score 25% at most and are never written or bulk-sent automatically.
        </p>
      </div>
      {fields}
    </Card>
  );
}
