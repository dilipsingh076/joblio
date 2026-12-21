import { useEffect, useState, type FormEvent } from "react";
import { api, type CompanyConfig, type CompanyProject, type ProfileRecord, type SuppressionEntry } from "../api";
import { useToast } from "./Toast";
import { Badge, Button, Card, Field, Input, Textarea } from "../primitives";

interface CompanyProfileViewProps {
  profile: ProfileRecord;
  onSaved: (profile: ProfileRecord) => void;
}

const EMPTY_CONFIG: CompanyConfig = {
  name: "",
  website: "",
  senderEmail: "",
  mailboxId: "",
  address: "",
  services: [],
  industries: [],
  tech: [],
  teamSize: "",
  projects: [],
  targetCountries: [],
};

function linesToList(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function listToLines(items: string[]): string {
  return items.join("\n");
}

export function CompanyProfileView({ profile, onSaved }: CompanyProfileViewProps) {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [config, setConfig] = useState<CompanyConfig>({ ...EMPTY_CONFIG, name: profile.name });
  const [servicesText, setServicesText] = useState("");
  const [industriesText, setIndustriesText] = useState("");
  const [techText, setTechText] = useState("");
  const [countriesText, setCountriesText] = useState("");
  const [projects, setProjects] = useState<CompanyProject[]>([]);
  const [facts, setFacts] = useState("");
  const [scanningInbox, setScanningInbox] = useState(false);
  const [suppressionList, setSuppressionList] = useState<SuppressionEntry[]>([]);
  const [suppressEmail, setSuppressEmail] = useState("");
  const [suppressReason, setSuppressReason] = useState("");
  const [addingSuppression, setAddingSuppression] = useState(false);

  const loadSuppression = () => {
    api
      .suppression()
      .then((res) => setSuppressionList(res.entries))
      .catch(() => setSuppressionList([]));
  };

  useEffect(() => {
    loadSuppression();
  }, [profile.id]);

  const handleScanCompanyInbox = async () => {
    setScanningInbox(true);
    try {
      const res = await api.scanInbox();
      toast(
        `Scanned ${res.scanned} message(s): ${res.replies.length} replies, ${res.bounces.length} bounces.`,
        "success",
      );
      loadSuppression();
    } catch (err) {
      toast((err as Error).message || "Could not scan company mailbox.", "error");
    } finally {
      setScanningInbox(false);
    }
  };

  const handleAddSuppression = async () => {
    const addr = suppressEmail.trim();
    if (!addr) {
      toast("Enter an email address to suppress.", "error");
      return;
    }
    setAddingSuppression(true);
    try {
      const res = await api.addSuppression(addr, suppressReason.trim() || undefined);
      setSuppressEmail("");
      setSuppressReason("");
      loadSuppression();
      toast(
        res.added ? `Added ${res.entry.address} to the shared suppression list.` : `${res.entry.address} is already suppressed.`,
        "success",
      );
    } catch (err) {
      toast((err as Error).message || "Could not add to suppression list.", "error");
    } finally {
      setAddingSuppression(false);
    }
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    api
      .getProfile(profile.id)
      .then((detail) => {
        if (!active) return;
        const c = detail.company ?? { ...EMPTY_CONFIG, name: detail.profile.name };
        setConfig({
          name: c.name ?? "",
          website: c.website ?? "",
          linkedin: c.linkedin ?? "",
          senderEmail: c.senderEmail ?? "",
          mailboxId: c.mailboxId ?? "",
          address: c.address ?? "",
          services: c.services ?? [],
          industries: c.industries ?? [],
          tech: c.tech ?? [],
          teamSize: c.teamSize ?? "",
          projects: c.projects ?? [],
          targetCountries: c.targetCountries ?? [],
        });
        setServicesText(listToLines(c.services ?? []));
        setIndustriesText(listToLines(c.industries ?? []));
        setTechText(listToLines(c.tech ?? []));
        setCountriesText(listToLines(c.targetCountries ?? []));
        setProjects(c.projects ?? []);
        setFacts(detail.facts ?? "");
      })
      .catch((err) => {
        if (active) toast((err as Error).message || "Could not load company profile.", "error");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [profile.id, toast]);

  const addProject = () => {
    setProjects((prev) => [...prev, { name: "", description: "", tech: "", url: "" }]);
  };

  const updateProject = (index: number, patch: Partial<CompanyProject>) => {
    setProjects((prev) =>
      prev.map((item, idx) => (idx === index ? { ...item, ...patch } : item)),
    );
  };

  const removeProject = (index: number) => {
    setProjects((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    const companyName = config.name.trim();
    if (!companyName) {
      toast("Company name is required.", "error");
      return;
    }
    setSaving(true);
    try {
      const payload: CompanyConfig = {
        ...config,
        name: companyName,
        services: linesToList(servicesText),
        industries: linesToList(industriesText),
        tech: linesToList(techText),
        targetCountries: linesToList(countriesText),
        projects: projects
          .map((p) => ({
            name: p.name.trim(),
            description: p.description.trim(),
            tech: p.tech?.trim() || undefined,
            url: p.url?.trim() || undefined,
          }))
          .filter((p) => p.name || p.description),
      };
      const updated = await api.updateCompanyProfile(profile.id, {
        name: companyName,
        company: payload,
        facts,
      });
      setConfig(updated.company);
      setServicesText(listToLines(updated.company.services));
      setIndustriesText(listToLines(updated.company.industries));
      setTechText(listToLines(updated.company.tech));
      setCountriesText(listToLines(updated.company.targetCountries));
      setProjects(updated.company.projects);
      setFacts(updated.facts);
      onSaved(updated.profile);
      toast("Company profile saved.", "success");
    } catch (err) {
      toast((err as Error).message || "Could not save company profile.", "error");
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-4">
        <div className="h-28 rounded-3xl bg-white border border-slate-200 animate-pulse" />
        <div className="h-96 rounded-3xl bg-white border border-slate-200 animate-pulse" />
      </div>
    );
  }

  return (
    <form onSubmit={handleSave} className="space-y-6 animate-fade-in">
      <Card variant="elevated" radius="3xl" padding="panel" className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <div className="size-14 rounded-2xl bg-slate-900 text-white font-black text-lg flex items-center justify-center shrink-0">
            {(config.name || profile.name).slice(0, 2).toUpperCase()}
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-2xl font-black text-slate-900">{config.name || profile.name}</h1>
              <Badge tone="indigo" size="pill-bold" bordered>
                Company profile
              </Badge>
            </div>
            <p className="text-xs text-slate-500 mt-1 font-mono">
              profile/companies/{profile.id}/company.json &amp; facts.md
            </p>
          </div>
        </div>

        <Button
          type="submit"
          variant="primary-strong"
          size="lg-wide"
          disabled={saving}
          className="shrink-0"
        >
          {saving ? "Saving..." : "Save company profile"}
        </Button>
      </Card>

      <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <span>
          Pitch letters are assembled strictly from company.json and facts.md. Single-lead sending uses only this company&apos;s dedicated mailbox (2–5) with preview first and ALLOW_SEND=1. Batch, outreach, autopilot, follow-ups, CV, and LinkedIn remain disabled.
        </span>
        <button
          type="button"
          onClick={() => void handleScanCompanyInbox()}
          disabled={scanningInbox}
          className="px-3.5 py-2 rounded-xl bg-white hover:bg-amber-100 border border-amber-300 text-amber-900 font-bold shrink-0 cursor-pointer disabled:opacity-50"
        >
          {scanningInbox ? "Scanning…" : "Scan company mailbox"}
        </button>
      </div>

      {/* company.json fields */}
      <section className="p-6 rounded-3xl bg-white border border-slate-200/80 shadow-sm space-y-5">
        <div>
          <h2 className="text-lg font-black text-slate-900">Company details (company.json)</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Stored in <code className="font-mono">profile/companies/{profile.id}/company.json</code>.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="Company name" htmlFor="co-name">
            <Input
              id="co-name"
              type="text"
              required
              variant="subtle"
              size="lg"
              value={config.name}
              onChange={(e) => setConfig({ ...config, name: e.target.value })}
              className="transition-all"
            />
          </Field>

          <Field label="Website" htmlFor="co-website">
            <Input
              id="co-website"
              type="text"
              variant="subtle"
              size="lg"
              value={config.website}
              onChange={(e) => setConfig({ ...config, website: e.target.value })}
              className="transition-all"
            />
          </Field>

          <Field label="Sender email" htmlFor="co-sender-email">
            <Input
              id="co-sender-email"
              type="email"
              variant="subtle"
              size="lg"
              value={config.senderEmail}
              onChange={(e) => setConfig({ ...config, senderEmail: e.target.value })}
              className="transition-all"
            />
          </Field>

          <Field label="Mailbox id (optional, e.g. 2–5)" htmlFor="co-mailbox-id">
            <Input
              id="co-mailbox-id"
              type="text"
              variant="subtle"
              size="lg"
              value={config.mailboxId}
              onChange={(e) => setConfig({ ...config, mailboxId: e.target.value })}
              className="font-mono transition-all"
            />
          </Field>

          <Field label="Team size" htmlFor="co-team-size">
            <Input
              id="co-team-size"
              type="text"
              variant="subtle"
              size="lg"
              value={config.teamSize}
              onChange={(e) => setConfig({ ...config, teamSize: e.target.value })}
              className="transition-all"
            />
          </Field>

          <Field label="Address" htmlFor="co-address" className="sm:col-span-2">
            <Input
              id="co-address"
              type="text"
              variant="subtle"
              size="lg"
              value={config.address}
              onChange={(e) => setConfig({ ...config, address: e.target.value })}
              className="transition-all"
            />
          </Field>

          <Field label="Services (one per line or comma-separated)" htmlFor="co-services">
            <Textarea
              id="co-services"
              rows={4}
              variant="subtle"
              size="lg"
              value={servicesText}
              onChange={(e) => setServicesText(e.target.value)}
              className="transition-all"
            />
          </Field>

          <Field label="Tech stack (one per line or comma-separated)" htmlFor="co-tech">
            <Textarea
              id="co-tech"
              rows={4}
              variant="subtle"
              size="lg"
              value={techText}
              onChange={(e) => setTechText(e.target.value)}
              className="transition-all"
            />
          </Field>

          <Field label="Industries served (one per line or comma-separated)" htmlFor="co-industries" className="sm:col-span-2">
            <Textarea
              id="co-industries"
              rows={2}
              variant="subtle"
              size="lg"
              value={industriesText}
              onChange={(e) => setIndustriesText(e.target.value)}
              placeholder="Fintech, Insurance, Legal, Healthcare, EdTech, IoT, Hospitality, Real Estate, HRMS"
              className="transition-all"
            />
          </Field>

          <Field label="Target countries (one per line or comma-separated)" htmlFor="co-countries" className="sm:col-span-2">
            <Textarea
              id="co-countries"
              rows={2}
              variant="subtle"
              size="lg"
              value={countriesText}
              onChange={(e) => setCountriesText(e.target.value)}
              className="transition-all"
            />
          </Field>
        </div>

        {/* Projects */}
        <div className="pt-4 border-t border-slate-100 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-black text-slate-900">Projects</h3>
              <p className="text-xs text-slate-500">Only add real projects your team has delivered.</p>
            </div>
            <Button variant="neutral" size="sm" onClick={addProject}>
              + Add project
            </Button>
          </div>

          {projects.length === 0 ? (
            <p className="text-xs text-slate-500 italic">No projects added yet.</p>
          ) : (
            <div className="space-y-3">
              {projects.map((project, index) => (
                <div
                  key={index}
                  className="p-4 rounded-2xl bg-slate-50/80 border border-slate-200 space-y-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-slate-600">Project {index + 1}</span>
                    <button
                      type="button"
                      onClick={() => removeProject(index)}
                      className="text-xs font-bold text-rose-600 hover:underline cursor-pointer"
                    >
                      Remove
                    </button>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Name">
                      <Input
                        type="text"
                        variant="subtle"
                        size="lg"
                        value={project.name}
                        onChange={(e) => updateProject(index, { name: e.target.value })}
                        className="transition-all"
                      />
                    </Field>
                    <Field label="URL (optional)">
                      <Input
                        type="text"
                        variant="subtle"
                        size="lg"
                        value={project.url ?? ""}
                        onChange={(e) => updateProject(index, { url: e.target.value })}
                        className="transition-all"
                      />
                    </Field>
                    <Field label="Tech used (optional)" className="sm:col-span-2">
                      <Input
                        type="text"
                        variant="subtle"
                        size="lg"
                        value={project.tech ?? ""}
                        onChange={(e) => updateProject(index, { tech: e.target.value })}
                        className="transition-all"
                      />
                    </Field>
                    <Field label="Description" className="sm:col-span-2">
                      <Textarea
                        rows={2}
                        variant="subtle"
                        size="lg"
                        value={project.description}
                        onChange={(e) => updateProject(index, { description: e.target.value })}
                        className="transition-all"
                      />
                    </Field>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* facts.md */}
      <section className="p-6 rounded-3xl bg-white border border-slate-200/80 shadow-sm space-y-3">
        <div>
          <h2 className="text-lg font-black text-slate-900">Company facts (facts.md)</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Services, tech, team size, projects, and rates. Only write facts that are true — future pitch letters will draw strictly from this file.
          </p>
        </div>
        <Textarea
          rows={12}
          variant="subtle"
          size="lg"
          mono
          value={facts}
          onChange={(e) => setFacts(e.target.value)}
          className="leading-relaxed transition-all"
        />
      </section>

      {/* Shared suppression list */}
      <section className="p-6 rounded-3xl bg-white border border-slate-200/80 shadow-sm space-y-4">
        <div>
          <h2 className="text-lg font-black text-slate-900">Shared suppression list</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Addresses added here or from opt-out replies (&ldquo;stop&rdquo;, &ldquo;unsubscribe&rdquo;) are never emailed again by either profile.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row gap-2">
          <Input
            type="email"
            placeholder="person@company.com"
            variant="subtle"
            size="lg"
            value={suppressEmail}
            onChange={(e) => setSuppressEmail(e.target.value)}
            className="transition-all sm:max-w-xs"
          />
          <Input
            type="text"
            placeholder="Reason (optional)"
            variant="subtle"
            size="lg"
            value={suppressReason}
            onChange={(e) => setSuppressReason(e.target.value)}
            className="transition-all"
          />
          <button
            type="button"
            onClick={() => void handleAddSuppression()}
            disabled={addingSuppression}
            className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold shrink-0 cursor-pointer disabled:opacity-50"
          >
            {addingSuppression ? "Adding…" : "Add"}
          </button>
        </div>

        {suppressionList.length === 0 ? (
          <p className="text-xs text-slate-500 italic">No suppressed addresses.</p>
        ) : (
          <div className="divide-y divide-slate-100 border border-slate-200 rounded-2xl overflow-hidden text-xs">
            {suppressionList.map((entry) => (
              <div key={entry.address} className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 bg-slate-50/50">
                <span className="font-mono font-bold text-slate-900">{entry.address}</span>
                <span className="text-slate-600">{entry.reason} ({entry.source})</span>
              </div>
            ))}
          </div>
        )}
      </section>

      <div className="flex justify-end">
        <Button
          type="submit"
          variant="primary-strong"
          size="lg-wide"
          disabled={saving}
        >
          {saving ? "Saving..." : "Save company profile"}
        </Button>
      </div>
    </form>
  );
}
