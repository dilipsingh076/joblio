import { useCallback, useEffect, useRef, useState } from "react";
import { AccountSelect, useAccount } from "../components/AccountSelect";
import { useToast } from "../components/Toast";
import { Badge, Button, Card, Input, Textarea, type BadgeTone } from "../primitives";
import type { SmtpAccount } from "../api";

interface Contact {
  email: string;
  name?: string;
  company?: string;
  deadAddress?: string;
  status: "pending" | "sent" | "failed" | "skipped" | "replied" | "bounced";
  detail?: string;
}

interface State {
  contacts: Contact[];
  message: { subject: string; body: string };
  attachCv: boolean;
  running: { total: number; done: number } | null;
  sendingArmed: boolean;
  delaySeconds: number;
  dailyLimit: number;
  sentToday: number;
}

async function call<T>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
  const response = await fetch(`/api/outreach${path}`, {
    method,
    headers: { "content-type": body instanceof File ? "application/octet-stream" : "application/json" },
    body: body instanceof File ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `That did not work (HTTP ${response.status}).`);
  return data;
}

const STATUS_BADGE_TONE: Record<Contact["status"], BadgeTone> = {
  pending: "slate",
  sent: "emerald",
  failed: "rose",
  skipped: "amber",
  replied: "indigo",
  bounced: "rose",
};

export function OutreachView({ accounts }: { accounts?: SmtpAccount[] }) {
  const [account, setAccount] = useAccount(accounts);
  const { toast } = useToast();
  const [state, setState] = useState<State>();
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [attachCv, setAttachCv] = useState(true);
  const [instructions, setInstructions] = useState("");
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState("");
  const [busy, setBusy] = useState("");
  const loadedMessage = useRef(false);

  const refresh = useCallback(async () => {
    const next = await call<State>("");
    setState(next);
    // Polling must not overwrite what is being typed.
    if (!loadedMessage.current) {
      loadedMessage.current = true;
      setSubject(next.message.subject);
      setBody(next.message.body);
      setAttachCv(next.attachCv);
    }
  }, []);

  useEffect(() => {
    refresh().catch((error: Error) => toast(error.message, "error"));
  }, [refresh, toast]);

  const running = !!state?.running;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void refresh().catch(() => {}), 2000);
    return () => clearInterval(timer);
  }, [running, refresh]);

  const act = async (name: string, task: () => Promise<unknown>) => {
    setBusy(name);
    try {
      await task();
      await refresh();
    } catch (error) {
      toast((error as Error).message, "error");
    } finally {
      setBusy("");
    }
  };

  const save = () => call("/message", { subject, body, attachCv }, "PUT");

  if (!state) return <div className="h-40 rounded-3xl bg-white border border-slate-200 animate-pulse" />;

  const selected = state.contacts.filter((c) => !["sent", "replied", "bounced"].includes(c.status) && !skipped.has(c.email));
  const room = Math.max(0, state.dailyLimit - state.sentToday);
  const sendCount = Math.min(selected.length, room);

  const upload = (file: File) =>
    act("upload", async () => {
      const r = await call<{ added: number; alreadyListed: number; duplicates: number; invalid: string[] }>(
        `/upload?filename=${encodeURIComponent(file.name)}`,
        file,
      );
      const extra = [
        r.alreadyListed && `${r.alreadyListed} already on the list`,
        r.duplicates && `${r.duplicates} repeated in the file`,
        r.invalid.length && `${r.invalid.length} invalid`,
      ].filter(Boolean);
      toast(`Added ${r.added} contacts${extra.length ? ` (${extra.join(", ")})` : ""}`, r.added ? "success" : "info");
    });

  const send = () => {
    const minutes = Math.ceil((sendCount * state.delaySeconds) / 60);
    if (!window.confirm(`Send this email to ${sendCount} contacts from ${accounts?.find((a) => a.id === account)?.from}? It takes about ${minutes} minutes and cannot be undone.`)) return;
    void act("send", async () => {
      await save();
      await call("/send", { emails: selected.map((c) => c.email), account });
    });
  };

  return (
    <div className="grid gap-3 lg:grid-cols-2 items-start animate-fade-in">
      <Card radius="xl" padding="md" className="space-y-3 min-w-0 lg:col-span-2">
        <h1 className="text-2xl font-black text-slate-900">Outreach</h1>
        <p className="text-xs text-slate-500">
          Upload a CSV or Excel file of contacts. Columns called Email, Name and Company are picked up.
        </p>
        <input
          type="file"
          accept=".csv,.tsv,.xlsx,.xlsm"
          disabled={!!busy}
          className="block text-xs text-slate-600 file:mr-3 file:rounded-xl file:border-0 file:bg-indigo-600 file:px-4 file:py-2 file:text-xs file:font-black file:text-white file:cursor-pointer"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void upload(file);
          }}
        />
      </Card>

      <Card radius="xl" padding="md" className="space-y-3 min-w-0">
        <h2 className="text-base font-black text-slate-900">Message</h2>
        <p className="text-xs text-slate-500">
          Sent to everyone. {"{name}"} becomes their first name (or “there”), {"{company}"} their company (or “your company”).
        </p>
        <div className="flex flex-col sm:flex-row gap-2">
          <Input
            variant="soft-flat"
            size="md-compact"
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder="Optional: what should the AI mention? e.g. I want remote React roles"
          />
          <Button
            variant="neutral"
            size="sm-tall"
            className="shrink-0"
            disabled={!!busy}
            onClick={() =>
              void act("write", async () => {
                const r = await call<{ subject: string; body: string }>("/write", { instructions });
                setSubject(r.subject);
                setBody(r.body);
              })
            }
          >
            {busy === "write" ? "Writing…" : "Write with AI"}
          </Button>
        </div>
        <Input variant="soft-flat" size="md-compact" value={subject} onChange={(e) => setSubject(e.target.value)} aria-label="Subject" />
        <Textarea variant="soft-flat" size="md-compact" className="min-h-64" value={body} onChange={(e) => setBody(e.target.value)} aria-label="Message" />
        <label className="flex items-center gap-2 text-xs font-bold text-slate-700">
          <input type="checkbox" checked={attachCv} onChange={(e) => setAttachCv(e.target.checked)} />
          Attach my CV
        </label>
        <AccountSelect accounts={accounts} value={account} onChange={setAccount} />
        <div className="flex flex-wrap gap-2">
          <Button variant="neutral" size="sm-tall" disabled={!!busy} onClick={() => void act("save", async () => { await save(); toast("Saved", "success"); })}>
            Save message
          </Button>
          <Button
            variant="neutral"
            size="sm-tall"
            disabled={!!busy || !state.sendingArmed}
            onClick={() =>
              void act("test", async () => {
                await save();
                const r = await call<{ sentTo: string }>("/test", { email: selected[0]?.email, account });
                toast(`Test sent to ${r.sentTo}`, "success");
              })
            }
          >
            Send a test to myself
          </Button>
        </div>
      </Card>

      <Card radius="xl" padding="md" className="space-y-3 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-black text-slate-900">
              Contacts ({state.contacts.length})
            </h2>
            <p className="text-xs text-slate-500">
              {state.running
                ? `Sending… ${state.running.done} of ${state.running.total}`
                : `${selected.length} selected · ${state.sentToday} of ${state.dailyLimit} emails used today · ${state.delaySeconds}s apart`}
              {!state.sendingArmed && " · Sending is off (ALLOW_SEND in .env)"}
            </p>
          </div>
          <div className="flex gap-2">
            <Button
              variant="neutral"
              size="sm-tall"
              disabled={!!busy || running || !state.contacts.length}
              onClick={() => {
                if (window.confirm(`Remove all ${state.contacts.length} contacts from this list?`)) {
                  void act("clear", () => call("/delete", { emails: state.contacts.map((c) => c.email) }));
                }
              }}
            >
              Clear list
            </Button>
            {running ? (
              <Button variant="neutral" size="sm-tall" onClick={() => void act("stop", () => call("/stop", {}))}>
                Stop sending
              </Button>
            ) : (
              <Button variant="primary" size="compact-black" disabled={!!busy || !state.sendingArmed || !sendCount} onClick={send}>
                {busy === "send" ? "Starting…" : `Send to ${sendCount}`}
              </Button>
            )}
          </div>
        </div>

        {preview && (
          <div className="rounded-2xl border border-indigo-200 bg-indigo-50/40 p-4 space-y-2">
            <pre className="whitespace-pre-wrap text-xs text-slate-800 font-sans">{preview}</pre>
            <Button variant="neutral" size="sm-tall" onClick={() => setPreview("")}>Close preview</Button>
          </div>
        )}

        <ul className="divide-y divide-slate-100 max-h-[32rem] overflow-y-auto">
          {state.contacts.map((contact) => (
            <li key={contact.email} className="flex items-center gap-3 py-2.5 text-xs">
              <input
                type="checkbox"
                aria-label={`Include ${contact.email}`}
                disabled={["sent", "replied", "bounced"].includes(contact.status)}
                checked={!["sent", "replied", "bounced"].includes(contact.status) && !skipped.has(contact.email)}
                onChange={() =>
                  setSkipped((old) => {
                    const next = new Set(old);
                    if (!next.delete(contact.email)) next.add(contact.email);
                    return next;
                  })
                }
              />
              <div className="min-w-0 flex-1">
                <p className="font-bold text-slate-900 truncate">{contact.email}</p>
                <p className="text-slate-500 truncate">
                  {[contact.name, contact.company].filter(Boolean).join(" · ") || "No name or company"}
                </p>
                {contact.detail && <p className="text-rose-600">{contact.detail}</p>}
                {contact.deadAddress && <p className="text-rose-600">Will not be sent: {contact.deadAddress}</p>}
              </div>
              <Badge tone={STATUS_BADGE_TONE[contact.status]} size="chip">{contact.status}</Badge>
              <Button
                variant="neutral"
                size="sm-tall"
                onClick={() =>
                  void act("preview", async () => {
                    await save();
                    setPreview((await call<{ preview: string }>("/preview", { email: contact.email })).preview);
                  })
                }
              >
                Preview
              </Button>
            </li>
          ))}
          {!state.contacts.length && <li className="py-8 text-center text-xs text-slate-500">No contacts yet. Upload a file above.</li>}
        </ul>
      </Card>
    </div>
  );
}
