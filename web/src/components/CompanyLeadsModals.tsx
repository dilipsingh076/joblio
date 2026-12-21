import { useState, type ChangeEvent, type FormEvent } from "react";
import { api, type LeadImportResult } from "../api";
import { Badge, Button, Field, Input, Modal, Textarea } from "../primitives";
import { useToast } from "./Toast";

const MAX_LEAD_CSV_BYTES = 512 * 1024;

interface AddLeadModalProps {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
}

export function AddLeadModal({ open, onClose, onSaved }: AddLeadModalProps) {
  const { toast } = useToast();
  const [company, setCompany] = useState("");
  const [contactName, setContactName] = useState("");
  const [email, setEmail] = useState("");
  const [country, setCountry] = useState("");
  const [website, setWebsite] = useState("");
  const [source, setSource] = useState("");
  const [note, setNote] = useState("");
  const [raw, setRaw] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const reset = () => {
    setCompany("");
    setContactName("");
    setEmail("");
    setCountry("");
    setWebsite("");
    setSource("");
    setNote("");
    setRaw("");
    setError(null);
  };

  const close = () => {
    reset();
    onClose();
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const result = await api.addLead({
        company,
        contactName,
        email,
        country,
        website,
        source,
        note,
        raw,
      });
      toast(
        result.merged ? "Merged into existing matching lead." : "Lead added.",
        "success",
      );
      reset();
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add lead.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={close}
      size="lg"
      layout="padded"
      closeOnEscape={false}
      closeButtonVariant="ghost-plain"
      closeButtonSize="sm"
      closeIcon="✕"
      title="Add lead"
      description="Missing fields stay empty. Duplicates with the same email or company merge automatically."
    >
      <form onSubmit={handleSubmit} className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Company" htmlFor="lead-company">
            <Input
              id="lead-company"
              type="text"
              variant="subtle"
              size="md"
              value={company}
              onChange={(e) => setCompany(e.target.value)}
            />
          </Field>
          <Field label="Contact" htmlFor="lead-contact">
            <Input
              id="lead-contact"
              type="text"
              variant="subtle"
              size="md"
              value={contactName}
              onChange={(e) => setContactName(e.target.value)}
            />
          </Field>
          <Field label="Email" htmlFor="lead-email">
            <Input
              id="lead-email"
              type="text"
              variant="subtle"
              size="md"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </Field>
          <Field label="Country" htmlFor="lead-country">
            <Input
              id="lead-country"
              type="text"
              variant="subtle"
              size="md"
              value={country}
              onChange={(e) => setCountry(e.target.value)}
            />
          </Field>
          <Field label="Website" htmlFor="lead-website">
            <Input
              id="lead-website"
              type="text"
              variant="subtle"
              size="md"
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
            />
          </Field>
          <Field label="Source" htmlFor="lead-source">
            <Input
              id="lead-source"
              type="text"
              variant="subtle"
              size="md"
              value={source}
              onChange={(e) => setSource(e.target.value)}
            />
          </Field>
        </div>

        <Field label="Note (private — never quoted)" htmlFor="lead-note">
          <Textarea
            id="lead-note"
            rows={2}
            variant="subtle"
            size="md"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>

        <Field
          label="Their requirement / post text (optional — may be quoted back to them)"
          htmlFor="lead-raw"
          hint="Stored separately from private notes. Only paste public text you are comfortable quoting back to them."
          hintSize="11"
        >
          <Textarea
            id="lead-raw"
            rows={3}
            variant="subtle"
            size="md"
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            placeholder="Paste the public post or requirement description. Verified phrases from this field may be quoted back to them in pitch emails."
          />
        </Field>

        {error && (
          <p className="text-xs font-semibold text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2">
            {error}
          </p>
        )}

        <div className="flex items-center justify-end gap-2 pt-2">
          <Button variant="outline-ghost" size="compact" onClick={close}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="compact"
            disabled={saving}
          >
            {saving ? "Saving…" : "Save lead"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

interface ImportLeadsCsvModalProps {
  open: boolean;
  onClose: () => void;
  onImported: () => void;
}

export function ImportLeadsCsvModal({ open, onClose, onImported }: ImportLeadsCsvModalProps) {
  const { toast } = useToast();
  const [csv, setCsv] = useState("");
  const [defaultSource, setDefaultSource] = useState("");
  const [preview, setPreview] = useState<LeadImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const reset = () => {
    setCsv("");
    setDefaultSource("");
    setPreview(null);
    setError(null);
  };

  const close = () => {
    reset();
    onClose();
  };

  const handleFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    setPreview(null);
    if (file.size > MAX_LEAD_CSV_BYTES) {
      setError(`File is too large (${Math.ceil(file.size / 1024)} KB). Maximum is 512 KB.`);
      e.target.value = "";
      return;
    }
    try {
      const text = await file.text();
      setCsv(text);
    } catch {
      setError("Could not read that file.");
    }
    e.target.value = "";
  };

  const handlePreview = async () => {
    setError(null);
    const size = new TextEncoder().encode(csv).length;
    if (size === 0 || !csv.trim()) {
      setError("Choose a CSV file or paste CSV rows first.");
      return;
    }
    if (size > MAX_LEAD_CSV_BYTES) {
      setError(`CSV is too large (${Math.ceil(size / 1024)} KB). Maximum is 512 KB.`);
      return;
    }
    setBusy(true);
    try {
      const result = await api.importLeadsCsv({
        csv,
        defaultSource: defaultSource.trim() || undefined,
        save: false,
      });
      setPreview(result);
    } catch (err) {
      setPreview(null);
      setError(err instanceof Error ? err.message : "Could not preview CSV.");
    } finally {
      setBusy(false);
    }
  };

  const handleImport = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.importLeadsCsv({
        csv,
        defaultSource: defaultSource.trim() || undefined,
        save: true,
      });
      toast(`Imported ${result.added} new lead(s), merged ${result.merged} duplicate(s).`, "success");
      reset();
      onImported();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not import CSV.");
    } finally {
      setBusy(false);
    }
  };

  const changeCount = preview ? preview.newCount + preview.items.filter((i) => i.action === "duplicate" && i.mergedFields.length > 0).length : 0;

  return (
    <Modal
      open={open}
      onClose={close}
      size="4xl"
      layout="padded"
      closeOnEscape={false}
      closeButtonVariant="ghost-plain"
      closeButtonSize="sm"
      closeIcon="✕"
      title="Import leads from CSV"
      description="Headers: company, contact, email, country, website, source, note (private), requirement (optional post text — may be quoted back to them; also accepts post_text or raw). Max 512 KB. Preview before saving."
      bodyClassName="space-y-4"
    >
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Field label="CSV file" htmlFor="lead-csv-file">
          <input
            id="lead-csv-file"
            type="file"
            accept=".csv,.tsv,.txt,text/csv"
            onChange={(e) => void handleFile(e)}
            className="block w-full text-xs text-slate-600 file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-bold file:bg-slate-100 file:text-slate-700 hover:file:bg-slate-200 cursor-pointer"
          />
        </Field>
        <Field label="Default source (optional)" htmlFor="lead-csv-source">
          <Input
            id="lead-csv-source"
            type="text"
            variant="subtle"
            size="md"
            value={defaultSource}
            onChange={(e) => {
              setDefaultSource(e.target.value);
              setPreview(null);
            }}
          />
        </Field>
      </div>

      <Field label="CSV text" htmlFor="lead-csv-text">
        <Textarea
          id="lead-csv-text"
          rows={6}
          variant="subtle"
          size="md"
          mono
          value={csv}
          onChange={(e) => {
            setCsv(e.target.value);
            setPreview(null);
          }}
          placeholder="company,contact,email,country,website,source,note,requirement"
        />
      </Field>

      {error && (
        <p className="text-xs font-semibold text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          variant="soft-indigo"
          size="compact"
          onClick={() => void handlePreview()}
          disabled={busy || !csv.trim()}
        >
          {busy && !preview ? "Checking…" : "Preview CSV"}
        </Button>

        <div className="flex items-center gap-2">
          <Button variant="outline-ghost" size="compact" onClick={close}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="compact"
            onClick={() => void handleImport()}
            disabled={busy || !preview || changeCount === 0}
          >
            {busy && preview ? "Importing…" : preview ? `Import (${preview.newCount} new, ${preview.duplicateExisting} existing)` : "Import leads"}
          </Button>
        </div>
      </div>

      {preview && (
        <div className="space-y-3 border-t border-slate-200 pt-4">
          <div className="flex flex-wrap gap-2 text-xs">
            <Badge tone="neutral" size="pill-xs">
              {preview.totalRows} row(s)
            </Badge>
            <Badge tone="emerald" size="pill-xs">
              {preview.newCount} new
            </Badge>
            <Badge tone="amber" size="pill-xs">
              {preview.duplicateInFile} duplicate in file (merged)
            </Badge>
            <Badge tone="amber" size="pill-xs">
              {preview.duplicateExisting} match existing lead(s)
            </Badge>
            {preview.skippedEmpty > 0 && (
              <Badge tone="slate" size="pill-xs">
                {preview.skippedEmpty} empty skipped
              </Badge>
            )}
            {preview.invalidEmails.length > 0 && (
              <Badge tone="rose" size="pill-xs">
                {preview.invalidEmails.length} invalid email(s) left blank
              </Badge>
            )}
            {preview.invalidWebsites.length > 0 && (
              <Badge tone="rose" size="pill-xs">
                {preview.invalidWebsites.length} invalid website(s) left blank
              </Badge>
            )}
          </div>

          {preview.items.length > 0 && (
            <div className="overflow-x-auto border border-slate-200 rounded-2xl max-h-64">
              <table className="min-w-full text-xs text-left">
                <thead className="bg-slate-50 text-slate-600 font-bold border-b border-slate-200 sticky top-0">
                  <tr>
                    <th className="px-3 py-2">Action</th>
                    <th className="px-3 py-2">Company</th>
                    <th className="px-3 py-2">Contact</th>
                    <th className="px-3 py-2">Email</th>
                    <th className="px-3 py-2">Country</th>
                    <th className="px-3 py-2">Website</th>
                    <th className="px-3 py-2">Source</th>
                    <th className="px-3 py-2">Note (private)</th>
                    <th className="px-3 py-2">Requirement / post text (may be quoted)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {preview.items.slice(0, 100).map((item, idx) => (
                    <tr key={idx} className="align-top">
                      <td className="px-3 py-2 whitespace-nowrap">
                        <Badge
                          tone={item.action === "new" ? "emerald" : "amber"}
                          size="sm"
                        >
                          {item.action === "new" ? "New" : "Merge"}
                        </Badge>
                      </td>
                      <td className="px-3 py-2">{item.company}</td>
                      <td className="px-3 py-2">{item.contactName}</td>
                      <td className="px-3 py-2">{item.email}</td>
                      <td className="px-3 py-2">{item.country}</td>
                      <td className="px-3 py-2 max-w-[160px] truncate">{item.website}</td>
                      <td className="px-3 py-2">{item.source}</td>
                      <td className="px-3 py-2 whitespace-pre-wrap max-w-[220px]">{item.note}</td>
                      <td className="px-3 py-2 whitespace-pre-wrap max-w-[240px]">{item.raw ?? ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
