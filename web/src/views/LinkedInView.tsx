import { useCallback, useEffect, useMemo, useState } from "react";
import type { Job } from "../api";
import { useToast } from "../components/Toast";
import { Badge, Button, Card, Input, Select, Textarea } from "../primitives";
import {
  linkedin,
  type LinkedInJob,
  type LinkedInLogEntry,
  type LinkedInPerson,
  type LinkedInSession,
  type LinkedInThread,
  type LinkedInUsage,
  type Preset,
} from "../linkedinApi";

interface LinkedInViewProps {
  jobs: Job[];
  candidateName?: string;
  onRefresh: () => void;
}

const PRESET_LABEL: Record<Preset, string> = {
  recruiters: "Recruiters",
  hiring: "Hiring managers",
  founders: "Founders / clients",
};

function degree(person: LinkedInPerson): string | undefined {
  return person.networkDistance?.replace("DISTANCE_", "") ? `${person.networkDistance.replace("DISTANCE_", "")}°` : undefined;
}

/** The same wording the server writes for a tracked job, for people found by a free search. */
function defaultNote(person: LinkedInPerson, senderName: string, company?: string): string {
  const first = person.name.split(/\s+/)[0];
  const me = senderName.trim().split(/\s+/)[0];
  const about = company ? ` I'd like to connect about opportunities at ${company}.` : " I'd like to connect.";
  return `Hi ${first},${about}${me ? ` Thanks, ${me}` : ""}`;
}

// ---------------------------------------------------------------- composer

type Draft = { kind: "invite" | "message"; person: LinkedInPerson; text: string; jobId?: string };

function Composer({
  draft,
  usage,
  onChange,
  onClose,
  onSent,
}: {
  draft: Draft;
  usage?: LinkedInUsage;
  onChange: (text: string) => void;
  onClose: () => void;
  onSent: (usage: LinkedInUsage) => void;
}) {
  const { toast } = useToast();
  const [reviewing, setReviewing] = useState(false);
  const [sending, setSending] = useState(false);
  const max = draft.kind === "invite" ? usage?.limits.noteMaxChars ?? 200 : usage?.limits.messageMaxChars ?? 1000;
  const tooLong = draft.text.length > max;
  const empty = draft.kind === "message" && !draft.text.trim();

  const send = async () => {
    setSending(true);
    try {
      const to = draft.person.profileUrl || draft.person.memberId || "";
      const result =
        draft.kind === "invite"
          ? await linkedin.invite({ to, note: draft.text.trim() || undefined, jobId: draft.jobId })
          : await linkedin.message({ to, text: draft.text, jobId: draft.jobId });
      toast(`${draft.kind === "invite" ? "Invite" : "Message"} sent to ${draft.person.name}`, "success");
      onSent(result.usage);
    } catch (err) {
      toast((err as Error).message, "error");
      setReviewing(false);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/30 p-4" role="dialog" aria-modal="true">
      <div className="w-full max-w-lg rounded-3xl bg-white shadow-xl border border-slate-200 p-6 space-y-4">
        <div>
          <h2 className="text-lg font-black text-slate-900">
            {draft.kind === "invite" ? "Connection request" : "Message"} to {draft.person.name}
          </h2>
          {draft.person.headline && <p className="text-xs text-slate-500 mt-0.5">{draft.person.headline}</p>}
        </div>

        <div>
          <Textarea
            variant="white-soft"
            size="md-compact"
            className="min-h-32"
            value={draft.text}
            onChange={(e) => {
              setReviewing(false);
              onChange(e.target.value);
            }}
            placeholder={draft.kind === "invite" ? "Optional note" : "Your message"}
            disabled={sending}
          />
          <div className={`text-xs mt-1 ${tooLong ? "text-rose-600 font-bold" : "text-slate-400"}`}>
            {draft.text.length}/{max} characters
            {draft.kind === "invite" && " · free accounts can add a note to only a few invites a month"}
          </div>
        </div>

        {!usage?.sendingAllowed && (
          <p className="text-xs rounded-xl bg-amber-50 border border-amber-200 text-amber-800 p-3">
            Sending is off. Add <code>LINKEDIN_ALLOW_SEND=1</code> to .env and restart the server to send.
          </p>
        )}

        {reviewing && (
          <p className="text-xs rounded-xl bg-indigo-50 border border-indigo-200 text-indigo-800 p-3">
            This goes out from your own LinkedIn account and cannot be taken back. Send it?
          </p>
        )}

        <div className="flex justify-end gap-2">
          <Button variant="outline-white" size="xs-xl" onClick={onClose} disabled={sending}>
            Cancel
          </Button>
          {!reviewing ? (
            <Button
              variant="primary"
              size="compact-black"
              className="transition-colors"
              disabled={tooLong || empty || !usage?.sendingAllowed}
              onClick={() => setReviewing(true)}
            >
              Review
            </Button>
          ) : (
            <Button
              variant="primary"
              size="compact-black"
              className="transition-colors"
              disabled={sending}
              onClick={() => void send()}
            >
              {sending ? "Sending…" : `Yes, send ${draft.kind}`}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- view

export function LinkedInView({ jobs, candidateName = "", onRefresh }: LinkedInViewProps) {
  const { toast } = useToast();
  const [session, setSession] = useState<LinkedInSession>();
  const [usage, setUsage] = useState<LinkedInUsage>();
  const [log, setLog] = useState<LinkedInLogEntry[]>([]);

  const load = useCallback(async () => {
    try {
      const [state, history] = await Promise.all([linkedin.status(), linkedin.log()]);
      setSession(state.session);
      setUsage(state.usage);
      setLog(history.entries);
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load]);

  // ---- connect
  const [liAt, setLiAt] = useState("");
  const [jsessionId, setJsessionId] = useState("");
  const [connecting, setConnecting] = useState(false);
  const connect = async () => {
    setConnecting(true);
    try {
      // This browser's own user agent: LinkedIn then sees the same browser it issued the cookies to.
      const result = await linkedin.connect({ liAt, jsessionId, userAgent: navigator.userAgent });
      setSession(result.session);
      setLiAt("");
      setJsessionId("");
      toast(`Connected as ${result.session.name ?? "you"}`, "success");
      void load();
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setConnecting(false);
    }
  };
  const disconnect = async () => {
    if (!window.confirm("Forget the stored LinkedIn session on this machine?")) return;
    try {
      setSession((await linkedin.disconnect()).session);
      toast("Disconnected", "success");
    } catch (err) {
      toast((err as Error).message, "error");
    }
  };

  // ---- people
  const trackable = useMemo(() => jobs.filter((job) => job.company?.trim()), [jobs]);
  const [mode, setMode] = useState<"job" | "search">("job");
  const [jobId, setJobId] = useState("");
  const [company, setCompany] = useState("");
  const [keywords, setKeywords] = useState("");
  const [location, setLocation] = useState("");
  const [preset, setPreset] = useState<Preset>("recruiters");
  const [people, setPeople] = useState<LinkedInPerson[]>([]);
  const [peopleFor, setPeopleFor] = useState<{ company?: string; jobId?: string }>({});
  const [peopleNotes, setPeopleNotes] = useState<string[]>([]);
  const [searching, setSearching] = useState(false);

  const findPeople = async (override?: { company: string }) => {
    setSearching(true);
    try {
      const result =
        mode === "job" && !override
          ? await linkedin.forJob(jobId, preset)
          : await linkedin.people({
              company: (override?.company ?? company).trim() || undefined,
              keywords: keywords.trim() || undefined,
              preset,
              location: location.trim() || undefined,
            });
      setPeople(result.people);
      setPeopleNotes(result.notes);
      setPeopleFor({ company: result.company ?? (override?.company || company || undefined), jobId: mode === "job" && !override ? jobId : undefined });
      if (!result.people.length) toast("Nobody found", "info");
      void load();
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setSearching(false);
    }
  };

  // ---- composer
  const [draft, setDraft] = useState<Draft>();
  const openComposer = (kind: Draft["kind"], person: LinkedInPerson) => {
    setDraft({
      kind,
      person,
      jobId: peopleFor.jobId,
      text: kind === "invite" ? person.suggestedNote ?? defaultNote(person, candidateName, peopleFor.company) : "",
    });
  };
  const invited = useMemo(() => new Set(log.filter((e) => e.kind === "invite").map((e) => e.memberId)), [log]);

  // ---- jobs
  const [jobKeywords, setJobKeywords] = useState("");
  const [jobLocation, setJobLocation] = useState("");
  const [remote, setRemote] = useState(false);
  const [found, setFound] = useState<LinkedInJob[]>([]);
  const [jobNotes, setJobNotes] = useState<string[]>([]);
  const [searchingJobs, setSearchingJobs] = useState(false);
  const tracked = useMemo(
    () => new Set(jobs.map((job) => `${job.company}|${job.role}`.toLowerCase())),
    [jobs],
  );
  const searchJobs = async () => {
    setSearchingJobs(true);
    try {
      const result = await linkedin.jobs({ keywords: jobKeywords, location: jobLocation || undefined, remote });
      setFound(result.jobs);
      setJobNotes(result.notes);
      if (!result.jobs.length) toast("No jobs found", "info");
      void load();
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setSearchingJobs(false);
    }
  };
  const track = async (job: LinkedInJob) => {
    try {
      await linkedin.track(job);
      toast(`Added ${job.title} at ${job.company} to your jobs`, "success");
      onRefresh();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  };

  // ---- inbox
  const [threads, setThreads] = useState<LinkedInThread[]>();
  const [loadingInbox, setLoadingInbox] = useState(false);
  const loadInbox = async () => {
    setLoadingInbox(true);
    try {
      setThreads((await linkedin.inbox()).threads);
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setLoadingInbox(false);
    }
  };

  const connected = Boolean(session?.connected);
  const limits = usage?.limits;

  return (
    <div className="grid gap-3 xl:grid-cols-2 items-start animate-fade-in min-w-0 max-w-full [&>*]:min-w-0 [&>:first-child]:col-span-full">
      {/* Connection */}
      <Card variant="elevated" radius="3xl" padding="panel" className="space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5 flex-wrap">
              <h1 className="text-2xl font-black text-slate-900 tracking-tight">LinkedIn</h1>
              <Badge tone={connected ? "emerald" : "slate-light"} size="pill-lg" bordered>
                {connected ? `Connected as ${session?.name ?? "you"}` : session?.expired ? "Session ended" : "Not connected"}
              </Badge>
              {usage && (
                <Badge tone={usage.sendingAllowed ? "rose" : "slate-light"} size="pill-lg" bordered>
                  {usage.sendingAllowed ? "Sending ON" : "Sending off"}
                </Badge>
              )}
            </div>
            <p className="text-xs text-slate-500 mt-1">
              Recruiters, jobs and messages through your own account. Every send is counted and capped well under
              LinkedIn's limits.
            </p>
          </div>
          {connected && (
            <div className="flex gap-2">
              {session?.profileUrl && (
                <Button variant="outline-white" size="xs-xl" href={session.profileUrl} target="_blank" rel="noreferrer">
                  Your profile
                </Button>
              )}
              <Button variant="outline-white" size="xs-xl" onClick={() => void disconnect()}>
                Disconnect
              </Button>
            </div>
          )}
        </div>

        {session?.problem && (
          <p className="text-xs rounded-xl bg-amber-50 border border-amber-200 text-amber-800 p-3 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {session.problem}
          </p>
        )}

        {!connected && (
          <div className="grid md:grid-cols-2 gap-4">
            <ol className="text-xs text-slate-600 space-y-1.5 list-decimal list-inside [overflow-wrap:anywhere]">
              <li>Open linkedin.com in this browser, signed in.</li>
              <li>Developer Tools → Application → Cookies → https://www.linkedin.com</li>
              <li>
                Copy the value of <b>li_at</b> and of <b>JSESSIONID</b> into the boxes.
              </li>
              <li>Your password is never asked for. The cookies are stored encrypted on this machine.</li>
              <li className="text-amber-700">
                LinkedIn's rules do not allow automation tools; it can restrict accounts that use them.
              </li>
            </ol>
            <div className="space-y-2">
              <Input variant="white-soft" size="md-compact" type="password" placeholder="li_at" value={liAt} onChange={(e) => setLiAt(e.target.value)} />
              <Input
                variant="white-soft"
                size="md-compact"
                type="password"
                placeholder='JSESSIONID (looks like "ajax:…")'
                value={jsessionId}
                onChange={(e) => setJsessionId(e.target.value)}
              />
              <Button variant="primary" size="compact-black" className="transition-colors" disabled={connecting || !liAt || !jsessionId} onClick={() => void connect()}>
                {connecting ? "Checking with LinkedIn…" : "Connect"}
              </Button>
            </div>
          </div>
        )}

        {usage && limits && (
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            {[
              ["Invites today", usage.invitesToday, limits.invitesPerDay],
              ["Invites this week", usage.invitesThisWeek, limits.invitesPerWeek],
              ["Messages today", usage.messagesToday, limits.messagesPerDay],
              ["Searches today", usage.searchesToday, limits.searchesPerDay],
              ["Profile views today", usage.profileViewsToday, limits.profileViewsPerDay],
            ].map(([label, used, cap]) => (
              <div key={label as string} className="rounded-2xl border border-slate-200 p-3">
                <div className="text-xs text-slate-500 font-bold">{label}</div>
                <div className={`text-lg font-black ${(used as number) >= (cap as number) ? "text-rose-600" : "text-slate-900"}`}>
                  {used}
                  <span className="text-xs text-slate-400 font-bold">/{cap}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {connected && (
        <>
          {/* People */}
          <Card variant="elevated" radius="3xl" padding="panel" className="space-y-4">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <h2 className="text-lg font-black text-slate-900">Find people</h2>
              <div className="flex gap-1 rounded-xl bg-slate-100 p-1">
                {(["job", "search"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setMode(m)}
                    className={`px-3 py-1 rounded-lg text-xs font-bold cursor-pointer ${mode === m ? "bg-white shadow-sm text-slate-900" : "text-slate-600"}`}
                  >
                    {m === "job" ? "For a tracked job" : "Company / keywords"}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid md:grid-cols-4 gap-2">
              {mode === "job" ? (
                <Select variant="white-soft" size="md-compact" fullWidth className="md:col-span-2" value={jobId} onChange={(e) => setJobId(e.target.value)}>
                  <option value="">Choose a job…</option>
                  {trackable.map((job) => (
                    <option key={job.id} value={job.id}>
                      {job.company} — {job.role}
                    </option>
                  ))}
                </Select>
              ) : (
                <>
                  <Input variant="white-soft" size="md-compact" placeholder="Company" value={company} onChange={(e) => setCompany(e.target.value)} />
                  <Input
                    variant="white-soft"
                    size="md-compact"
                    placeholder="Keywords (instead of the preset)"
                    value={keywords}
                    onChange={(e) => setKeywords(e.target.value)}
                  />
                </>
              )}
              <Select variant="white-soft" size="md-compact" fullWidth value={preset} onChange={(e) => setPreset(e.target.value as Preset)}>
                {(Object.keys(PRESET_LABEL) as Preset[]).map((p) => (
                  <option key={p} value={p}>
                    {PRESET_LABEL[p]}
                  </option>
                ))}
              </Select>
              {mode === "search" ? (
                <Input variant="white-soft" size="md-compact" placeholder="Location (optional)" value={location} onChange={(e) => setLocation(e.target.value)} />
              ) : (
                <div />
              )}
            </div>
            <Button
              variant="primary"
              size="compact-black"
              className="transition-colors"
              disabled={searching || (mode === "job" ? !jobId : !company.trim() && !keywords.trim())}
              onClick={() => void findPeople()}
            >
              {searching ? "Searching LinkedIn…" : "Search"}
            </Button>

            {peopleNotes.map((note) => (
              <p key={note} className="text-xs text-amber-700">
                {note}
              </p>
            ))}

            {people.length > 0 && (
              <ul className="divide-y divide-slate-100">
                {people.map((person) => {
                  const done = person.memberId ? invited.has(person.memberId) : false;
                  const connectedTo = person.networkDistance === "DISTANCE_1";
                  return (
                    <li key={person.profileUrl || person.name} className="py-3 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <a
                          href={person.profileUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="text-sm font-black text-slate-900 hover:text-indigo-700"
                        >
                          {person.name}
                        </a>
                        {degree(person) && <span className="ml-2 text-xs text-slate-500 font-bold">{degree(person)}</span>}
                        {person.headline && <p className="text-xs text-slate-600 truncate">{person.headline}</p>}
                        {person.location && <p className="text-xs text-slate-400">{person.location}</p>}
                      </div>
                      <div className="flex gap-2 shrink-0">
                        {connectedTo ? (
                          <Button variant="outline-white" size="xs-xl" onClick={() => openComposer("message", person)}>
                            Message
                          </Button>
                        ) : (
                          <Button
                            variant="outline-white"
                            size="xs-xl"
                            disabled={done}
                            onClick={() => openComposer("invite", person)}
                          >
                            {done ? "Invited" : "Invite"}
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>

          {/* Jobs */}
          <Card variant="elevated" radius="3xl" padding="panel" className="space-y-4">
            <div>
              <h2 className="text-lg font-black text-slate-900">LinkedIn jobs</h2>
              <p className="text-xs text-slate-500">
                New: not yet checked against a live account. If nothing comes back, the response is saved under
                data/linkedin-debug/ so the reader can be fixed.
              </p>
            </div>
            <div className="grid md:grid-cols-4 gap-2">
              <Input
                variant="white-soft"
                size="md-compact"
                className="md:col-span-2"
                placeholder="Keywords, e.g. react developer"
                value={jobKeywords}
                onChange={(e) => setJobKeywords(e.target.value)}
              />
              <Input variant="white-soft" size="md-compact" placeholder="Location (optional)" value={jobLocation} onChange={(e) => setJobLocation(e.target.value)} />
              <label className="flex items-center gap-2 text-xs text-slate-600">
                <input type="checkbox" checked={remote} onChange={(e) => setRemote(e.target.checked)} /> Remote only
              </label>
            </div>
            <Button variant="primary" size="compact-black" className="transition-colors" disabled={searchingJobs || !jobKeywords.trim()} onClick={() => void searchJobs()}>
              {searchingJobs ? "Searching LinkedIn…" : "Search jobs"}
            </Button>
            {jobNotes.map((note) => (
              <p key={note} className="text-xs text-amber-700 break-all">
                {note}
              </p>
            ))}
            {found.length > 0 && (
              <ul className="divide-y divide-slate-100">
                {found.map((job) => {
                  const already = tracked.has(`${job.company}|${job.title}`.toLowerCase());
                  return (
                    <li key={job.jobId} className="py-3 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <a href={job.url} target="_blank" rel="noreferrer" className="text-sm font-black text-slate-900 hover:text-indigo-700">
                          {job.title}
                        </a>
                        <p className="text-xs text-slate-600">
                          {[job.company, job.location].filter(Boolean).join(" · ")}
                        </p>
                      </div>
                      <div className="flex gap-2 shrink-0">
                        {job.company && (
                          <Button
                            variant="outline-white"
                            size="xs-xl"
                            onClick={() => {
                              setMode("search");
                              setCompany(job.company);
                              setKeywords("");
                              void findPeople({ company: job.company });
                            }}
                          >
                            Recruiters
                          </Button>
                        )}
                        <Button variant="outline-white" size="xs-xl" disabled={already || !job.company} onClick={() => void track(job)}>
                          {already ? "Tracked" : "Add to jobs"}
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>

          {/* Inbox */}
          <Card variant="elevated" radius="3xl" padding="panel" className="space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-black text-slate-900">LinkedIn inbox</h2>
                <p className="text-xs text-slate-500">Loaded only when you ask: each load is a request to LinkedIn.</p>
              </div>
              <Button variant="outline-white" size="xs-xl" disabled={loadingInbox} onClick={() => void loadInbox()}>
                {loadingInbox ? "Loading…" : threads ? "Reload" : "Load conversations"}
              </Button>
            </div>
            {threads && threads.length === 0 && <p className="text-xs text-slate-500">No conversations.</p>}
            {threads && threads.length > 0 && (
              <ul className="divide-y divide-slate-100">
                {threads.map((thread, index) => (
                  <li key={`${thread.withMemberId ?? thread.with}-${index}`} className="py-3">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-black text-slate-900">{thread.with}</span>
                      {thread.fromOutreach && thread.lastFromThem && (
                        <Badge tone="amber" size="pill-sm-black" bordered>
                          Reply to your outreach
                        </Badge>
                      )}
                      {thread.unread > 0 && (
                        <Badge tone="indigo" size="pill-sm-black" bordered>
                          {thread.unread} unread
                        </Badge>
                      )}
                      <span className="text-xs text-slate-400">{thread.at?.slice(0, 10)}</span>
                    </div>
                    {thread.lastMessage && (
                      <p className="text-xs text-slate-600 mt-0.5 line-clamp-2">
                        {thread.lastFromThem ? "" : "You: "}
                        {thread.lastMessage}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </>
      )}

      {/* Activity */}
      {log.length > 0 && (
        <Card variant="elevated" radius="3xl" padding="panel" className="space-y-3">
          <h2 className="text-lg font-black text-slate-900">Sent from joblio</h2>
          <ul className="divide-y divide-slate-100">
            {log.slice(0, 30).map((entry, index) => (
              <li key={`${entry.at}-${index}`} className="py-2 text-xs flex items-center gap-3 flex-wrap">
                <span className="text-slate-400 tabular-nums">{entry.at.slice(0, 16).replace("T", " ")}</span>
                <span className="font-bold text-slate-700">{entry.kind}</span>
                <span className="text-slate-900">{entry.name ?? entry.memberId}</span>
                {entry.outcome === "uncertain" && (
                  <span className="text-amber-700 font-bold">unconfirmed — check LinkedIn before sending again</span>
                )}
                {entry.jobId && <span className="text-slate-400">{entry.jobId}</span>}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {draft && (
        <Composer
          draft={draft}
          usage={usage}
          onChange={(text) => setDraft({ ...draft, text })}
          onClose={() => setDraft(undefined)}
          onSent={(next) => {
            setUsage(next);
            setDraft(undefined);
            void load();
          }}
        />
      )}
    </div>
  );
}
