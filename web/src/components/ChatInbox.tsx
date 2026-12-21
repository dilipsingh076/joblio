import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildChatEntries } from "@shared/outreach-chats";
import { api, type Job, type OutreachContact, type ReplyKind, type ThreadMessage } from "../api";
import { Button, Input, Select, Tabs, Textarea } from "../primitives";
import { useToast } from "./Toast";

interface ChatInboxProps {
  jobs: Job[];
  outreachContacts?: OutreachContact[];
  isCompany: boolean;
  onRefresh: () => void;
  onSelectJob?: (job: Job) => void;
}

type Filter = "all" | "replies" | "action";

const KINDS: Record<ReplyKind, { label: string; dot: string }> = {
  interview: { label: "Interview", dot: "bg-emerald-500" },
  question: { label: "Question", dot: "bg-indigo-500" },
  other: { label: "Other", dot: "bg-amber-500" },
  rejection: { label: "Rejection", dot: "bg-rose-500" },
  automatic: { label: "Auto-reply", dot: "bg-slate-400" },
};

const titleOf = (job: Job) => job.company?.trim() || job.role || job.contactEmail || "?";

const shortDate = (ms: number) => {
  const date = new Date(ms);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
};

const needsAction = (job: Job) => job.replyKind === "interview" || job.replyKind === "question";

// Reading the mailbox takes seconds, so an opened chat is kept and shown while it is read again.
const threads = new Map<string, ThreadMessage[]>();

/** Web and mail addresses become links; everything else stays plain text. */
function linkify(text: string) {
  return text.split(/(https?:\/\/[^\s<>()"']+[^\s<>()"'.,;:!?]|[\w.+-]+@[\w-]+(?:\.[\w-]+)+)/g).map((piece, i) => {
    if (i % 2 === 0) return piece;
    const web = /^https?:/i.test(piece);
    return (
      <a key={i} href={web ? piece : `mailto:${piece}`} target="_blank" rel="noopener noreferrer" className="underline font-semibold break-all">
        {piece.length > 70 ? `${piece.slice(0, 67)}…` : piece}
      </a>
    );
  });
}

const QUICK = [
  ["Accept call", "Accept the call and ask them to share a few time slots"],
  ["Ask for details", "Thank them and ask for more details about scope, timeline and budget"],
  ["Share portfolio", "Thank them and share our work with the website link"],
  ["Politely decline", "Politely decline and thank them"],
] as const;

function Bubble({ message }: { message: ThreadMessage }) {
  const [open, setOpen] = useState(false);
  const out = message.direction === "out";
  const long = message.text.length > 500;
  return (
    <div className={`flex ${out ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[85%] rounded-2xl px-3 py-2 text-xs leading-relaxed shadow-sm ${
          out ? "bg-indigo-600 text-white rounded-br-sm" : "bg-white border border-slate-200 text-slate-800 rounded-bl-sm"
        }`}
      >
        {message.automatic && <span className="block text-[10px] font-bold opacity-70">Auto-reply</span>}
        <span className="block text-[11px] font-bold opacity-80 break-words">{message.subject}</span>
        <p className="whitespace-pre-wrap break-words mt-1">
          {/* Cut at a space, so a link is never shown half. */}
          {linkify(long && !open ? `${message.text.slice(0, 500 + Math.max(0, message.text.slice(500).search(/\s|$/)))}…` : message.text || "(no text)")}
        </p>
        {long && (
          <button type="button" onClick={() => setOpen(!open)} className="text-[11px] font-bold underline cursor-pointer">
            {open ? "Show less" : "Show more"}
          </button>
        )}
        <span className="block text-right text-[10px] opacity-70 mt-0.5">
          {new Date(message.date).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
        </span>
      </div>
    </div>
  );
}

export function ChatInbox({ jobs, outreachContacts, isCompany, onRefresh, onSelectJob }: ChatInboxProps) {
  const { toast } = useToast();
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  // What the box held before each AI rewrite, for Undo.
  const [history, setHistory] = useState<string[]>([]);
  const [writing, setWriting] = useState(false);
  const current = useRef("");
  const endRef = useRef<HTMLDivElement>(null);
  const request = useRef(0);

  const allEntries = useMemo(
    () => buildChatEntries(jobs, isCompany ? undefined : outreachContacts, isCompany),
    [jobs, outreachContacts, isCompany],
  );

  const list = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allEntries
      .filter((entry) => {
        if (filter === "all") return true;
        if (entry.kind === "job") {
          return filter === "replies" ? Boolean(entry.job.replyKind) : needsAction(entry.job);
        }
        return filter === "replies" ? entry.contact.status === "replied" : false;
      })
      .filter((entry) => {
        if (!q) return true;
        if (entry.kind === "job") {
          return [entry.job.company, entry.job.role, entry.job.contactEmail, entry.job.replyText].some((v) =>
            v?.toLowerCase().includes(q),
          );
        }
        return [entry.contact.company, entry.contact.name, entry.contact.email, entry.contact.status].some((v) =>
          v?.toLowerCase().includes(q),
        );
      });
  }, [allEntries, filter, search]);

  const selectedEntry = allEntries.find((entry) => entry.id === selectedId);
  const selected = selectedEntry?.kind === "job" ? selectedEntry.job : undefined;
  const selectedOutreach = selectedEntry?.kind === "outreach" ? selectedEntry : undefined;

  const loadEntry = useCallback(async (entryId: string, outreachEmail?: string) => {
    const mine = ++request.current;
    setLoading(true);
    setError("");
    setMessages(threads.get(entryId) ?? []);
    try {
      const res = outreachEmail ? await api.outreachThread(outreachEmail) : await api.inboxThread(entryId);
      threads.set(entryId, res.messages);
      // A slower answer for a conversation you have already left is dropped.
      if (mine === request.current) setMessages(res.messages);
    } catch (err) {
      if (mine === request.current) setError(err instanceof Error ? err.message : "Could not read the mailbox.");
    } finally {
      if (mine === request.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setBody("");
    setSubject("");
    setConfirming(false);
    setHistory([]);
    setWriting(false);
    current.current = selectedId;
    if (selectedEntry) {
      void loadEntry(selectedEntry.id, selectedEntry.kind === "outreach" ? selectedEntry.contact.email : undefined);
    }
  }, [selectedId, selectedEntry?.kind, selectedEntry?.email, loadEntry]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "nearest" });
  }, [messages]);

  const lastSubject = messages.at(-1)?.subject ?? selected?.replySubject ?? selected?.role ?? "";
  const subjectValue = subject || `Re: ${lastSubject.replace(/^\s*re:\s*/i, "")}`;
  const target =
    selected?.replyFrom && !/(?:no|do[._-]?not)[._-]?reply|mailer-daemon|postmaster/i.test(selected.replyFrom)
      ? selected.replyFrom
      : selected?.contactEmail;
  // A bounced or opted-out address gets nothing at all.
  const blocked = selected?.optedOutAt
    ? "This contact asked not to be mailed."
    : selected?.bouncedAt
      ? "The mail bounced, so this address does not work."
      : "";
  // Without a reply this would be a follow-up, which has its own waiting rules.
  const holdSend = selected && !selected.replyAt ? "No reply from them yet. You can draft here and copy it; a nudge goes from the Follow-ups tab when due." : "";

  const save = async (patch: Parameters<typeof api.setPipeline>[1]) => {
    if (!selected) return;
    try {
      await api.setPipeline(selected.id, patch);
      onRefresh();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not save.", "error");
    }
  };

  const generate = async (mode: "reply" | "rephrase") => {
    if (!selected || writing || (loading && !messages.length) || (mode === "rephrase" && !body.trim())) return;
    const jobId = selected.id;
    const before = body;
    setWriting(true);
    setConfirming(false);
    try {
      const incoming =
        [...messages].reverse().find((m) => m.direction === "in" && !m.automatic)?.text ||
        (selected.replyKind === "automatic" ? "" : selected.replyText) ||
        "";
      const instruction = before.trim() || (incoming ? "Reply suitably to their latest message." : "Write a short, polite follow-up to our earlier message about their work.");
      const history = messages.slice(-6).map(({ direction, text, automatic }) => ({ direction, text: text.slice(0, 900), automatic }));
      const res = await api.draftThreadReply({ jobId, instruction, incoming, mode, history });
      // A late draft must not land in another conversation.
      if (current.current !== jobId) return;
      setHistory((h) => [...h, before]);
      setBody(res.body);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not draft.", "error");
    } finally {
      if (current.current === jobId) setWriting(false);
    }
  };

  const undo = () => {
    setBody(history.at(-1) ?? "");
    setHistory((h) => h.slice(0, -1));
    setConfirming(false);
  };

  const send = async () => {
    if (!selected) return;
    if (!confirming) return setConfirming(true);
    setConfirming(false);
    setBusy(true);
    try {
      const input = { jobId: selected.id, subject: subjectValue, body, confirm: true as const };
      const res = isCompany ? await api.companyMessage({ ...input, kind: "reply" }) : await api.sendReply(input);
      toast(`Sent to ${res.to}.`, "success");
      setBody("");
      await loadEntry(selected.id);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not send.", "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid lg:grid-cols-[300px_1fr] h-[calc(100vh-230px)] min-h-[460px] rounded-2xl border border-slate-200 bg-white overflow-hidden">
      <aside className={`${selectedEntry ? "hidden lg:flex" : "flex"} flex-col min-h-0 border-r border-slate-200`}>
        <div className="p-2 space-y-2 border-b border-slate-200 bg-slate-50">
          <Input
            variant="outline"
            size="xs"
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search company, role or email…"
          />
          <div className="flex gap-1">
            <Tabs.List tone="dark">
              {([["all", "All sent"], ["replies", "Replies"], ["action", "Needs action"]] as const).map(([key, label]) => (
                <Tabs.Tab
                  key={key}
                  tone="dark"
                  size="xs"
                  active={filter === key}
                  onClick={() => setFilter(key)}
                >
                  {label}
                </Tabs.Tab>
              ))}
            </Tabs.List>
            <span className="ml-auto self-center text-[11px] text-slate-500">{list.length}</span>
          </div>
        </div>
        <ul className="flex-1 overflow-y-auto divide-y divide-slate-100">
          {list.length === 0 && <li className="p-4 text-xs text-slate-500">Nothing to show.</li>}
          {list.map((entry) => (
            <li key={entry.id}>
              <button
                type="button"
                onClick={() => setSelectedId(entry.id)}
                className={`w-full flex gap-2 px-3 py-2 text-left cursor-pointer ${
                  entry.id === selectedId ? "bg-indigo-50" : "hover:bg-slate-50"
                }`}
              >
                <span className="shrink-0 w-8 h-8 rounded-full bg-slate-100 text-slate-700 text-[11px] font-black grid place-items-center">
                  {entry.title.slice(0, 2).toUpperCase()}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex justify-between gap-2">
                    <span className="text-xs font-bold text-slate-900 truncate">{entry.title}</span>
                    <span className="text-[10px] text-slate-400 shrink-0">{shortDate(entry.lastActivity)}</span>
                  </span>
                  {entry.kind === "job" ? (
                    <span className="flex items-center gap-1.5">
                      {entry.job.replyKind && <span className={`shrink-0 w-2 h-2 rounded-full ${KINDS[entry.job.replyKind].dot}`} />}
                      <span className={`text-[11px] truncate ${entry.job.bouncedAt ? "text-rose-600" : "text-slate-500"}`}>
                        {entry.job.bouncedAt ? "Bounced" : entry.job.replyKind ? entry.job.replyText?.trim() || KINDS[entry.job.replyKind].label : `You: ${entry.job.role}`}
                      </span>
                    </span>
                  ) : (
                    <span className="flex items-center gap-1.5">
                      {entry.contact.status === "replied" && <span className="shrink-0 w-2 h-2 rounded-full bg-indigo-500" />}
                      <span className={`text-[11px] truncate ${entry.contact.status === "bounced" ? "text-rose-600" : "text-slate-500"}`}>
                        {entry.contact.status === "bounced"
                          ? "Bounced"
                          : entry.contact.status === "replied"
                            ? `Replied · ${entry.contact.email}`
                            : `Outreach · ${entry.contact.email}`}
                      </span>
                    </span>
                  )}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </aside>

      {!selectedEntry ? (
        <div className="hidden lg:grid place-items-center text-xs text-slate-500 bg-slate-50">
          Select a conversation to see the messages.
        </div>
      ) : selectedOutreach ? (
        <section className="flex flex-col min-h-0 min-w-0">
          <header className="px-3 py-2 border-b border-slate-200 space-y-1.5">
            <div className="flex items-center gap-2">
              <button type="button" onClick={() => setSelectedId("")} className="lg:hidden text-xs font-bold text-indigo-700 cursor-pointer">
                ← Back
              </button>
              <div className="min-w-0 flex-1">
                <h2 className="text-sm font-black text-slate-900 truncate">{selectedOutreach.title}</h2>
                <p className="text-[11px] text-slate-500 truncate">
                  {[
                    "Outreach",
                    selectedOutreach.contact.name,
                    selectedOutreach.contact.email,
                    `Sent ${new Date(selectedOutreach.sentAt).toLocaleDateString()}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </div>
              <Button
                variant="outline-field"
                size="xs-tight"
                onClick={() => void loadEntry(selectedOutreach.id, selectedOutreach.contact.email)}
                disabled={loading}
              >
                Refresh
              </Button>
            </div>
          </header>

          <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2 bg-slate-50">
            {loading && <p className="text-center text-xs text-slate-500">{messages.length ? "Checking for new mail…" : "Reading the mailbox…"}</p>}
            {error && (
              <div className="text-center text-xs text-rose-700 space-y-1">
                <p>{error}</p>
                <button
                  type="button"
                  onClick={() => void loadEntry(selectedOutreach.id, selectedOutreach.contact.email)}
                  className="font-bold underline cursor-pointer"
                >
                  Retry
                </button>
              </div>
            )}
            {!loading && !error && messages.length === 0 && (
              <p className="text-center text-xs text-slate-500">
                No mail found in this mailbox for this address. Sent on {new Date(selectedOutreach.sentAt).toLocaleDateString()}.
              </p>
            )}
            {messages.map((message) => (
              <Bubble key={message.id} message={message} />
            ))}
            <div ref={endRef} />
          </div>

          <footer className="p-2 border-t border-slate-200 flex items-center justify-between gap-2">
            <p className="text-[11px] text-slate-500 px-1 truncate">
              Outreach conversation (read-only) · {selectedOutreach.contact.status}
            </p>
            <Button
              variant="outline-field"
              size="xs-tight"
              onClick={() => {
                const text =
                  messages.find((m) => m.direction === "out")?.text ||
                  messages.at(-1)?.text ||
                  selectedOutreach.contact.email;
                void navigator.clipboard.writeText(text).then(() => toast("Copied.", "success"));
              }}
              className="shrink-0"
            >
              Copy
            </Button>
          </footer>
        </section>
      ) : selected ? (
        <section className="flex flex-col min-h-0 min-w-0">
          <header className="px-3 py-2 border-b border-slate-200 space-y-1.5">
            <div className="flex items-center gap-2">
              <button type="button" onClick={() => setSelectedId("")} className="lg:hidden text-xs font-bold text-indigo-700 cursor-pointer">
                ← Back
              </button>
              <div className="min-w-0 flex-1">
                <h2 className="text-sm font-black text-slate-900 truncate">{titleOf(selected)}</h2>
                <p className="text-[11px] text-slate-500 truncate">
                  {selected.role} · {selected.contactEmail}
                </p>
              </div>
              <Button variant="outline-field" size="xs-tight" onClick={() => void loadEntry(selected.id)} disabled={loading}>
                Refresh
              </Button>
              {onSelectJob && (
                <Button variant="outline-field" size="xs-tight" onClick={() => onSelectJob(selected)}>
                  Open job
                </Button>
              )}
            </div>
            <div key={selected.id} className="flex flex-wrap gap-1.5">
              <Select variant="outline" size="xs" aria-label="Reply type" value={selected.replyKind ?? ""} onChange={(e) => e.target.value && void save({ replyKind: e.target.value as ReplyKind })}>
                <option value="">Type: none</option>
                {Object.entries(KINDS).map(([key, kind]) => (
                  <option key={key} value={key}>
                    Type: {kind.label}
                  </option>
                ))}
              </Select>
              <Select variant="outline" size="xs" aria-label="Pipeline stage" value={selected.stage ?? ""} onChange={(e) => void save({ stage: e.target.value })}>
                <option value="">Stage: to sort</option>
                <option value="interview">Stage: Interview</option>
                <option value="offer">Stage: Offer</option>
                <option value="rejected">Stage: Rejected</option>
              </Select>
              <Input variant="outline" size="xs" fullWidth={false} type="date" aria-label="Next action date" defaultValue={selected.nextActionAt ?? ""} onChange={(e) => void save({ nextActionAt: e.target.value })} />
              <Input
                variant="outline"
                size="xs"
                fullWidth={false}
                type="text"
                aria-label="Next step"
                defaultValue={selected.nextAction ?? ""}
                onBlur={(e) => e.target.value !== (selected.nextAction ?? "") && void save({ nextAction: e.target.value })}
                placeholder="Next step…"
                className="flex-1 min-w-32"
              />
            </div>
          </header>

          <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2 bg-slate-50">
            {loading && <p className="text-center text-xs text-slate-500">{messages.length ? "Checking for new mail…" : "Reading the mailbox…"}</p>}
            {error && (
              <div className="text-center text-xs text-rose-700 space-y-1">
                <p>{error}</p>
                <button type="button" onClick={() => void loadEntry(selected.id)} className="font-bold underline cursor-pointer">
                  Retry
                </button>
                {selected.replyText && <p className="text-left whitespace-pre-wrap text-slate-700">{linkify(selected.replyText)}</p>}
              </div>
            )}
            {!loading && !error && messages.length === 0 && (
              <p className="text-center text-xs text-slate-500">
                No mail found in this mailbox for this address. Sent on {new Date(selected.sentAt!).toLocaleDateString()}.
              </p>
            )}
            {messages.map((message) => (
              <Bubble key={message.id} message={message} />
            ))}
            <div ref={endRef} />
          </div>

          <footer className="p-2 border-t border-slate-200 space-y-1.5">
            {blocked ? (
              <p className="text-xs text-slate-500 px-1">{blocked}</p>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-1">
                  {QUICK.map(([label, text]) => (
                    <button key={label} type="button" onClick={() => (setHistory((h) => [...h, body]), setBody(text), setConfirming(false))} className="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-[11px] font-bold text-slate-700 cursor-pointer">
                      {label}
                    </button>
                  ))}
                  {writing && <span className="text-[11px] text-slate-500">Writing… local AI can take a minute</span>}
                </div>
                <Input variant="outline" size="xs" aria-label="Reply subject" value={subjectValue} onChange={(e) => (setSubject(e.target.value), setConfirming(false))} />
                <Textarea
                  variant="outline"
                  size="xs"
                  aria-label="Reply"
                  rows={body ? 6 : 2}
                  value={body}
                  onChange={(e) => (setBody(e.target.value), setConfirming(false))}
                  placeholder="Type your message (Hinglish is fine), then Rephrase or AI reply…"
                  className="resize-y"
                />
                <div className="flex items-center gap-2 justify-end">
                  {holdSend && <span className="mr-auto text-[11px] text-slate-500">{holdSend}</span>}
                  {confirming && <span className="text-[11px] text-slate-600 truncate">Send to {target}?</span>}
                  <Button variant="outline-field" size="xs-tight" onClick={undo} disabled={writing || history.length === 0} className="disabled:opacity-50">
                    Undo
                  </Button>
                  <Button variant="outline-field" size="xs-tight" onClick={() => void generate("rephrase")} disabled={writing || (loading && !messages.length) || !body.trim()} className="disabled:opacity-50">
                    Rephrase
                  </Button>
                  <button type="button" onClick={() => void generate("reply")} disabled={writing || (loading && !messages.length)} className="px-3 py-1 rounded-lg bg-slate-900 text-white text-xs font-bold cursor-pointer disabled:opacity-50">
                    AI reply
                  </button>
                  <Button variant="outline-field" size="xs-tight" onClick={() => void navigator.clipboard.writeText(body).then(() => toast("Copied.", "success"))} disabled={!body.trim()} className="disabled:opacity-50">
                    Copy
                  </Button>
                  <Button
                    variant="primary-solid"
                    size="none"
                    onClick={() => void send()}
                    disabled={busy || writing || !body.trim() || Boolean(holdSend)}
                    className="px-3 py-1.5 rounded-lg text-xs font-black"
                  >
                    {busy ? "Working…" : confirming ? "Confirm send" : "Send"}
                  </Button>
                </div>
              </>
            )}
          </footer>
        </section>
      ) : null}
    </div>
  );
}
