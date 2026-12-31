import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  api,
  type EnvMailboxStatusResponse,
  type ImportEnvResponse,
  type MailboxPreset,
  type MailboxSummary,
} from "../api";
import { Badge, Button, Card, Checkbox, Field, Input, Modal, Select } from "../primitives";
import { useToast } from "./Toast";

const FALLBACK_PRESETS: MailboxPreset[] = [
  {
    id: "gmail",
    label: "Gmail",
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    imapHost: "imap.gmail.com",
    imapPort: 993,
    note: "Gmail needs an app password (2-Step Verification → App passwords).",
  },
  {
    id: "outlook",
    label: "Outlook",
    host: "smtp-mail.outlook.com",
    port: 587,
    secure: false,
    imapHost: "outlook.office365.com",
    imapPort: 993,
    note: "If your account has 2-step verification, create an app password rather than using your own.",
  },
  {
    id: "yahoo",
    label: "Yahoo",
    host: "smtp.mail.yahoo.com",
    port: 465,
    secure: true,
    imapHost: "imap.mail.yahoo.com",
    imapPort: 993,
    note: "Yahoo requires an app password — generate one in Account Security.",
  },
  {
    id: "zoho",
    label: "Zoho",
    host: "smtp.zoho.com",
    port: 465,
    secure: true,
    imapHost: "imap.zoho.com",
    imapPort: 993,
  },
  {
    id: "custom",
    label: "Custom",
    host: "",
    port: 465,
    secure: true,
    imapHost: "",
    imapPort: 993,
  },
];

interface MailboxesSectionProps {
  onChanged: () => void;
}

export function MailboxesSection({ onChanged }: MailboxesSectionProps) {
  const { toast } = useToast();
  const [mailboxes, setMailboxes] = useState<MailboxSummary[]>([]);
  const [presets, setPresets] = useState<MailboxPreset[]>(FALLBACK_PRESETS);
  const [encryptionAvailable, setEncryptionAvailable] = useState(true);
  const [encryptionProblem, setEncryptionProblem] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [testingId, setTestingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const [envStatus, setEnvStatus] = useState<EnvMailboxStatusResponse | null>(null);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importingEnv, setImportingEnv] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<ImportEnvResponse | null>(null);

  // Add mailbox form state (passwords are never prefilled or displayed).
  const [presetId, setPresetId] = useState<string>("gmail");
  const [label, setLabel] = useState("");
  const [from, setFrom] = useState("");
  const [smtpHost, setSmtpHost] = useState("smtp.gmail.com");
  const [smtpPort, setSmtpPort] = useState("465");
  const [smtpSecure, setSmtpSecure] = useState(true);
  const [smtpUser, setSmtpUser] = useState("");
  const [smtpPass, setSmtpPass] = useState("");

  const [useImap, setUseImap] = useState(false);
  const [imapHost, setImapHost] = useState("imap.gmail.com");
  const [imapPort, setImapPort] = useState("993");
  const [imapUser, setImapUser] = useState("");
  const [imapPass, setImapPass] = useState("");

  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const loadMailboxes = useCallback(async () => {
    setLoading(true);
    setListError(null);
    try {
      const data = await api.mailboxes();
      setMailboxes(data.mailboxes);
      if (data.providers.length > 0) setPresets(data.providers);
      setEncryptionAvailable(data.encryption.available);
      setEncryptionProblem(data.encryption.problem);
    } catch (err) {
      setListError(err instanceof Error ? err.message : "Could not load mailboxes.");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadEnvStatus = useCallback(async () => {
    try {
      const status = await api.mailboxEnvStatus();
      setEnvStatus(status);
    } catch {
      // Hosted mode (403/404) or unavailable: keep import controls hidden.
      setEnvStatus(null);
    }
  }, []);

  useEffect(() => {
    void loadMailboxes();
    void loadEnvStatus();
  }, [loadMailboxes, loadEnvStatus]);

  const activePreset = presets.find((p) => p.id === presetId) ?? presets[0];

  const handlePresetChange = (nextId: string) => {
    setPresetId(nextId);
    setFormError(null);
    const chosen = presets.find((p) => p.id === nextId);
    if (!chosen) return;
    setSmtpHost(chosen.host);
    setSmtpPort(String(chosen.port));
    setSmtpSecure(chosen.secure);
    setImapHost(chosen.imapHost);
    setImapPort(String(chosen.imapPort));
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (saving) return;
    setFormError(null);

    const portNum = Number(smtpPort);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setFormError("SMTP port must be a number between 1 and 65535.");
      return;
    }

    const imapPortNum = Number(imapPort || "993");
    if (useImap && (!Number.isInteger(imapPortNum) || imapPortNum < 1 || imapPortNum > 65535)) {
      setFormError("IMAP port must be a number between 1 and 65535.");
      return;
    }

    setSaving(true);
    try {
      const payload = {
        label: label.trim(),
        from: from.trim(),
        smtp: {
          host: smtpHost.trim(),
          port: portNum,
          secure: smtpSecure,
          user: smtpUser.trim(),
          pass: smtpPass,
        },
        ...(useImap && imapHost.trim()
          ? {
              imap: {
                host: imapHost.trim(),
                port: imapPortNum,
                ...(imapUser.trim() ? { user: imapUser.trim() } : {}),
                ...(imapPass.trim() ? { pass: imapPass } : {}),
              },
            }
          : {}),
      };
      const res = await api.createMailbox(payload);
      setMailboxes((prev) => [...prev, res.mailbox]);
      setLabel("");
      setFrom("");
      setSmtpUser("");
      setSmtpPass("");
      setImapUser("");
      setImapPass("");
      setUseImap(false);
      toast(`Mailbox "${res.mailbox.label}" verified and saved.`, "success");
      onChanged();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not verify and save mailbox.");
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (mailbox: MailboxSummary) => {
    setTestingId(mailbox.id);
    setListError(null);
    try {
      const res = await api.testMailbox(mailbox.id);
      setMailboxes((prev) => prev.map((m) => (m.id === mailbox.id ? res.mailbox : m)));
      toast(`Connection verified for "${mailbox.label}".`, "success");
      void loadEnvStatus();
      onChanged();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Mailbox test failed.";
      setListError(message);
      toast(message, "error");
    } finally {
      setTestingId(null);
    }
  };

  const handleRemove = async (mailbox: MailboxSummary) => {
    if (!window.confirm(`Remove mailbox "${mailbox.label}" (${mailbox.from})?`)) return;
    setRemovingId(mailbox.id);
    setListError(null);
    try {
      await api.deleteMailbox(mailbox.id);
      setMailboxes((prev) => prev.filter((m) => m.id !== mailbox.id));
      toast(`Removed mailbox "${mailbox.label}".`, "success");
      void loadEnvStatus();
      onChanged();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not remove mailbox.";
      setListError(message);
      toast(message, "error");
    } finally {
      setRemovingId(null);
    }
  };

  const handleOpenImportModal = () => {
    setImportError(null);
    setImportResult(null);
    setImportModalOpen(true);
  };

  const handleConfirmImport = async () => {
    if (importingEnv) return;
    setImportingEnv(true);
    setImportError(null);
    try {
      const res = await api.importEnvMailboxes();
      setImportResult(res);
      await Promise.all([loadMailboxes(), loadEnvStatus()]);
      onChanged();
      if (res.failed === 0) {
        toast(
          `Import complete: ${res.imported} imported, ${res.alreadyExists} already there.`,
          "success",
        );
      } else {
        toast(
          `Import finished with ${res.failed} failed (${res.imported} imported, ${res.alreadyExists} already there).`,
          "error",
        );
      }
    } catch (err) {
      setImportError(err instanceof Error ? err.message : "Could not import mailboxes from .env.");
    } finally {
      setImportingEnv(false);
    }
  };

  const hasEnvAccounts = Boolean(envStatus && envStatus.envAccounts.length > 0);

  return (
    <div className="space-y-6">
      {/* Saved mailboxes list */}
      <Card variant="elevated" radius="3xl" padding="panel" className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-black text-slate-900 tracking-tight">Saved Mailboxes</h2>
            <p className="text-xs text-slate-500 mt-1">
              Passwords are verified before saving, stored encrypted on the server, and never shown again.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {hasEnvAccounts && (
              <Button
                variant="outline-indigo"
                size="sm-tall"
                onClick={handleOpenImportModal}
              >
                Import from .env
              </Button>
            )}
            <Badge tone={mailboxes.length > 0 ? "emerald" : "slate"} size="pill-sm-bold" bordered>
              {mailboxes.length} saved
            </Badge>
          </div>
        </div>

        {hasEnvAccounts && envStatus && (
          <div className="p-3.5 rounded-2xl bg-slate-50/80 border border-slate-200/80 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                tone={envStatus.safeToRemove ? "emerald" : "amber"}
                size="pill-sm-bold"
                bordered
              >
                Safe to remove from .env: {envStatus.safeToRemove ? "yes" : "no"}
              </Badge>
              <span className="text-slate-600 font-medium">
                {envStatus.envAccounts.length} legacy .env account
                {envStatus.envAccounts.length === 1 ? "" : "s"} detected
                {envStatus.imapOnlyEnv ? " (standalone IMAP_* vars also present)" : ""}.
              </span>
            </div>
          </div>
        )}

        {listError && (
          <div
            role="alert"
            className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs font-semibold text-rose-700"
          >
            {listError}
          </div>
        )}

        {loading ? (
          <div className="space-y-3 animate-pulse">
            <div className="h-16 rounded-2xl bg-slate-100" />
            <div className="h-16 rounded-2xl bg-slate-100" />
          </div>
        ) : mailboxes.length === 0 ? (
          <p className="text-xs text-slate-500 py-4 px-4 rounded-2xl bg-slate-50/80 border border-slate-200/80">
            No saved mailboxes yet. Add one below to send applications from your own email address.
          </p>
        ) : (
          <ul className="space-y-3">
            {mailboxes.map((mailbox) => (
              <li
                key={mailbox.id}
                className="p-4 rounded-2xl bg-slate-50/70 border border-slate-200/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-black text-slate-900 truncate">{mailbox.label}</span>
                    <Badge
                      tone={mailbox.verifiedAt ? "emerald" : "amber"}
                      size="chip-bold"
                      bordered
                    >
                      {mailbox.verifiedAt ? "Verified" : "Unverified"}
                    </Badge>
                    {mailbox.imap && (
                      <Badge tone="indigo" size="chip-bold" bordered>
                        IMAP
                      </Badge>
                    )}
                  </div>
                  <p className="text-xs font-mono font-semibold text-slate-700 truncate">
                    {mailbox.from}
                  </p>
                  <p className="text-xs text-slate-500 font-mono truncate">
                    SMTP: {mailbox.smtp.host}:{mailbox.smtp.port} ({mailbox.smtp.user})
                    {mailbox.imap ? ` · IMAP: ${mailbox.imap.host}:${mailbox.imap.port}` : ""}
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <Button
                    variant="outline-indigo"
                    size="sm-tall"
                    disabled={testingId === mailbox.id || removingId === mailbox.id}
                    onClick={() => void handleTest(mailbox)}
                  >
                    {testingId === mailbox.id ? "Testing..." : "Test"}
                  </Button>
                  <Button
                    variant="outline-danger"
                    size="sm-tall"
                    disabled={testingId === mailbox.id || removingId === mailbox.id}
                    onClick={() => void handleRemove(mailbox)}
                  >
                    {removingId === mailbox.id ? "Removing..." : "Remove"}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* Add mailbox form */}
      <Card variant="elevated" radius="3xl" padding="panel" className="space-y-5">
        <div>
          <h3 className="text-lg font-black text-slate-900 tracking-tight">Add mailbox</h3>
          <p className="text-xs text-slate-500 mt-1">
            We test the SMTP login (and IMAP if enabled) before saving anything.
          </p>
        </div>

        {!encryptionAvailable && (
          <div
            role="alert"
            className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-xs font-semibold text-amber-900"
          >
            {encryptionProblem ||
              "Mailbox storage is unavailable because PORTAL_SECRET_KEY is not set on the server."}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="Provider preset" htmlFor="mb-provider">
              <Select
                id="mb-provider"
                variant="subtle"
                size="lg"
                fullWidth
                value={presetId}
                onChange={(e) => handlePresetChange(e.target.value)}
              >
                {presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </Select>
            </Field>

            <Field label="Mailbox label" htmlFor="mb-label">
              <Input
                id="mb-label"
                type="text"
                required
                variant="subtle"
                size="lg"
                placeholder="Work Gmail"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </Field>
          </div>

          {activePreset?.note && (
            <div className="p-3 rounded-xl bg-indigo-50/80 border border-indigo-200/80 text-xs font-medium text-indigo-900">
              {activePreset.note}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="From email address" htmlFor="mb-from">
              <Input
                id="mb-from"
                type="email"
                required
                variant="subtle"
                size="lg"
                placeholder="you@gmail.com"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
              />
            </Field>

            <Field label="SMTP username" htmlFor="mb-smtp-user">
              <Input
                id="mb-smtp-user"
                type="text"
                required
                variant="subtle"
                size="lg"
                placeholder="you@gmail.com"
                value={smtpUser}
                onChange={(e) => setSmtpUser(e.target.value)}
              />
            </Field>

            <Field label="SMTP host" htmlFor="mb-smtp-host">
              <Input
                id="mb-smtp-host"
                type="text"
                required
                mono
                variant="subtle"
                size="lg"
                placeholder="smtp.gmail.com"
                value={smtpHost}
                onChange={(e) => setSmtpHost(e.target.value)}
              />
            </Field>

            <div className="grid grid-cols-2 gap-3 items-end">
              <Field label="SMTP port" htmlFor="mb-smtp-port">
                <Input
                  id="mb-smtp-port"
                  type="number"
                  required
                  min={1}
                  max={65535}
                  mono
                  variant="subtle"
                  size="lg"
                  value={smtpPort}
                  onChange={(e) => setSmtpPort(e.target.value)}
                />
              </Field>
              <label className="flex items-center gap-2 pb-2.5 text-xs font-bold text-slate-700 cursor-pointer select-none">
                <Checkbox
                  checked={smtpSecure}
                  onChange={(e) => setSmtpSecure(e.target.checked)}
                />
                <span>Use TLS (465)</span>
              </label>
            </div>

            <Field
              label="SMTP password / app password"
              htmlFor="mb-smtp-pass"
              className="sm:col-span-2"
              hint={
                presetId === "gmail"
                  ? "Gmail needs an app password — your normal account password will be rejected."
                  : "Never stored in the browser or shown again after saving."
              }
            >
              <Input
                id="mb-smtp-pass"
                type="password"
                required
                autoComplete="new-password"
                variant="subtle"
                size="lg"
                placeholder="Enter password or app password"
                value={smtpPass}
                onChange={(e) => setSmtpPass(e.target.value)}
              />
            </Field>
          </div>

          <div className="pt-2 border-t border-slate-100 space-y-4">
            <label className="flex items-center gap-2 text-xs font-bold text-slate-800 cursor-pointer select-none">
              <Checkbox
                checked={useImap}
                onChange={(e) => setUseImap(e.target.checked)}
              />
              <span>Also configure IMAP (for reading replies and bounces)</span>
            </label>

            {useImap && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 p-4 rounded-2xl bg-slate-50/70 border border-slate-200/80">
                <Field label="IMAP host" htmlFor="mb-imap-host">
                  <Input
                    id="mb-imap-host"
                    type="text"
                    required
                    mono
                    variant="white-ring"
                    size="lg"
                    placeholder="imap.gmail.com"
                    value={imapHost}
                    onChange={(e) => setImapHost(e.target.value)}
                  />
                </Field>

                <Field label="IMAP port" htmlFor="mb-imap-port">
                  <Input
                    id="mb-imap-port"
                    type="number"
                    required
                    min={1}
                    max={65535}
                    mono
                    variant="white-ring"
                    size="lg"
                    value={imapPort}
                    onChange={(e) => setImapPort(e.target.value)}
                  />
                </Field>

                <Field
                  label="IMAP username (optional)"
                  htmlFor="mb-imap-user"
                  hint="Defaults to your SMTP username."
                >
                  <Input
                    id="mb-imap-user"
                    type="text"
                    variant="white-ring"
                    size="lg"
                    placeholder="Same as SMTP username"
                    value={imapUser}
                    onChange={(e) => setImapUser(e.target.value)}
                  />
                </Field>

                <Field
                  label="IMAP password (optional)"
                  htmlFor="mb-imap-pass"
                  hint="Defaults to your SMTP password."
                >
                  <Input
                    id="mb-imap-pass"
                    type="password"
                    autoComplete="new-password"
                    variant="white-ring"
                    size="lg"
                    placeholder="Same as SMTP password"
                    value={imapPass}
                    onChange={(e) => setImapPass(e.target.value)}
                  />
                </Field>
              </div>
            )}
          </div>

          {formError && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs font-semibold text-rose-700"
            >
              {formError}
            </div>
          )}

          <div className="flex justify-end pt-3 border-t border-slate-100">
            <Button
              type="submit"
              variant="primary-strong"
              size="lg-wide"
              loading={saving}
              disabled={!encryptionAvailable}
            >
              {saving ? "Verifying & saving..." : "Save & verify"}
            </Button>
          </div>
        </form>
      </Card>
      {/* Import from .env confirm & result modal */}
      <Modal
        open={importModalOpen}
        onClose={() => {
          if (!importingEnv) setImportModalOpen(false);
        }}
        size="lg"
        closeDisabled={importingEnv}
        title="Import mailboxes from .env"
        description={
          importResult
            ? "Per-account import results (passwords are encrypted and never shown)."
            : "Each account will be verified before saving and encrypted in the database with a legacy ID alias."
        }
        bodyClassName="p-6 space-y-4"
        footer={
          importResult ? (
            <Button variant="dark" size="compact-wide" onClick={() => setImportModalOpen(false)}>
              Done
            </Button>
          ) : (
            <>
              <Button
                variant="outline-clean"
                size="compact"
                disabled={importingEnv}
                onClick={() => setImportModalOpen(false)}
              >
                Cancel
              </Button>
              <Button
                variant="primary-strong"
                size="compact-strong"
                loading={importingEnv}
                disabled={!envStatus?.encryption.available}
                onClick={() => void handleConfirmImport()}
              >
                {importingEnv ? "Importing..." : "Confirm import"}
              </Button>
            </>
          )
        }
      >
        {envStatus && !envStatus.encryption.available && (
          <div
            role="alert"
            className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs font-semibold text-amber-900"
          >
            {envStatus.encryption.problem ||
              "PORTAL_SECRET_KEY is not set on the server."}
          </div>
        )}

        {importError && (
          <div
            role="alert"
            className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs font-semibold text-rose-700"
          >
            {importError}
          </div>
        )}

        {!importResult ? (
          <ul className="space-y-2">
            {(envStatus?.envAccounts ?? []).map((acc) => (
              <li
                key={acc.id}
                className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between gap-3 text-xs"
              >
                <div className="min-w-0">
                  <p className="font-mono font-bold text-slate-900 truncate">{acc.from}</p>
                  <p className="font-mono text-slate-500 truncate">{acc.host}</p>
                </div>
                <Badge tone="slate" size="chip-bold" bordered>
                  #{acc.id}
                </Badge>
              </li>
            ))}
          </ul>
        ) : (
          <ul className="space-y-2">
            {importResult.results.map((item) => (
              <li
                key={item.envId}
                className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-mono font-bold text-slate-900 truncate">{item.from}</p>
                    <p className="font-mono text-slate-500 truncate">{item.host}</p>
                  </div>
                  <Badge
                    tone={
                      item.status === "imported"
                        ? "emerald"
                        : item.status === "already_exists"
                          ? "indigo"
                          : "rose"
                    }
                    size="chip-bold"
                    bordered
                  >
                    {item.status === "imported"
                      ? "Imported"
                      : item.status === "already_exists"
                        ? "Already there"
                        : "Failed"}
                  </Badge>
                </div>
                {item.reason && (
                  <p className="text-rose-700 font-medium">{item.reason}</p>
                )}
                {item.warning && (
                  <p className="text-amber-800 font-medium">{item.warning}</p>
                )}
              </li>
            ))}
          </ul>
        )}
      </Modal>
    </div>
  );
}
