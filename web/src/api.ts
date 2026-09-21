/**
 * Talking to the Node server, which is where all the work happens.
 *
 * Nothing here reaches a network service. The server is on loopback, does the SMTP and IMAP, and owns
 * the tracker; this half of the program draws it.
 */

export type Status = "NEW" | "DRAFTED" | "SENT" | "REPLIED" | "REJECTED" | "GHOSTED";

/** How an opening can actually be applied to — one decision, read everywhere. */
export type Route = "mail" | "form" | "none";

export interface Job {
  id: string;
  company: string;
  role: string;
  contactEmail?: string;
  contactPhone?: string;
  location?: string;
  applyUrl?: string;
  /** Where the listing can be read on the site it came from. Always present, derived when not stored. */
  sourceUrl?: string;
  notes?: string;
  raw?: string;
  source?: string;
  status: Status;
  addedAt: string;
  sentAt?: string;
  repliedAt?: string;
  bouncedAt?: string;
  followUpSentAt?: string;
  appliedVia?: "email" | "mail" | "link" | "whatsapp";
  hasDraft?: boolean;
  fit?: {
    likelyMismatch: boolean;
    overlap: string[];
    domain: string;
    /** How well this matches your CV, weighting a word by how rare it is in that CV. */
    score: number;
    /** The words that earned the score, most distinctive first — so the ranking is arguable. */
    matched: string[];
  };
}

export interface Draft {
  subject: string;
  emailBody: string;
  /**
   * Empty unless "cover" is one of the drafted fields — this profile drafts only the email, so the
   * text worth pasting into an employer's form is `emailBody`, not this.
   */
  coverLetter?: string;
  generatedBy: string;
  generatedAt?: string;
  /** When it was last corrected by hand, if it has been. */
  editedAt?: string;
  model?: string;
  /** Which resume this letter quotes. Absent on letters written before the library existed. */
  resumeId?: string;
  resumeLabel?: string;
}

export interface JobDetail {
  job: Job;
  draft: Draft | null;
  /** The rendered message, headers and all. Only meaningful for the mail route. */
  preview?: string;
  sendable: boolean;
  blockedReason?: string;
}

export interface Health {
  smtp?: string;
  sendingArmed?: boolean;
  profileGaps?: string[];
  ollama?: { reachable: boolean; host?: string; model?: string; models?: string[]; modelPresent?: boolean };
  emailOnly?: boolean;
  draftFields?: string[];
  secondsPerDraft?: number;
  /** True once enough drafts have been timed on this machine that the figure is a measurement. */
  secondsPerDraftMeasured?: boolean;
  defaultDelaySeconds?: number;
  inbox?: boolean;
  addressCooldownDays?: number;
}

export interface Stats {
  total: number;
  byStatus: Partial<Record<Status, number>>;
  withEmail: number;
  withNeither: number;
  drafted: number;
  emailSent: number;
  withErrors: number;
  likelyMismatch: number;
  batches: number;
}

export interface AnswerField {
  key: string;
  /** Written verbatim into answers.md, and what licenses the topic in a letter. */
  label: string;
  /** The claim this answer permits a letter to make. */
  licenses: string;
  help: string;
  placeholder: string;
  /** Longer answers get a textarea. */
  long?: boolean;
  value: string;
}

export interface AnswerState {
  fields: AnswerField[];
  /** How many carry a real answer — what the profile-gap check counts. */
  answered: number;
}

export interface ResumeEntry {
  id: string;
  label: string;
  filename: string;
  addedAt: string;
  chars: number;
  sections: string[];
  notes: string[];
}

export interface ResumeLibrary {
  /** The resume every new letter is written from. Null only when there are none. */
  active: string | null;
  resumes: ResumeEntry[];
  status: CvStatus;
}

/** The result of adding a resume: the library, plus what reading it produced. */
export interface AddedResume extends ResumeLibrary {
  notes: string[];
  /** The contact details found in the document. */
  contact: Sender;
  /**
   * Which profile fields were blank and have now been filled from it.
   *
   * Empty when the profile was already complete — nothing is ever overwritten, so an empty list is
   * the normal result of a second upload rather than a failure to read anything.
   */
  filled: string[];
}

export interface TemplateFile {
  key: string;
  /** The file it lives in, so the screen can say where to find it by hand. */
  file: string;
  label: string;
  content: string;
}

export interface Sender {
  name: string;
  email: string;
  phone?: string;
  location?: string;
  links?: Record<string, string>;
}

export interface CvStatus {
  hasText: boolean;
  chars: number;
  hasAttachment: boolean;
  attachment?: string;
  preview: string;
  /** Which resume the fields above describe. */
  resumeId?: string;
  resumeLabel?: string;
  /** How many are in the library, so "none yet" reads differently from "none selected". */
  count: number;
}

export interface InboxMatch {
  jobId: string;
  role: string;
  address: string;
  kind: "reply" | "bounce";
  subject: string;
  from: string;
  date: string;
  uid: number;
}

export interface ScanResult {
  scanned: number;
  since: string;
  replies: InboxMatch[];
  bounces: InboxMatch[];
  /** Jobs whose status this scan changed. */
  updated: string[];
}

export interface FollowUps {
  waitDays: number;
  due: Array<{ id: string; role: string; address?: string; daysWaiting: number }>;
  next: { role: string; inDays: number } | null;
}

export interface Source {
  key: string;
  label: string;
  description: string;
  carriesEmail: boolean;
  needsKey: boolean;
  /** True when running it opens your mailbox, which needs saying yes to first. */
  readsMailbox?: boolean;
  freshDays?: number;
}

/** A listing as a source returned it — not yet in the tracker until `save` is asked for. */
export interface Listing {
  id: string;
  company: string;
  role: string;
  location?: string;
  remote: boolean;
  contactEmail?: string;
  applyUrl?: string;
  sourceKey: string;
  sourceName: string;
  sourceUrl: string;
  excerpt: string;
  score: number;
  matched: string[];
  unrelated: boolean;
}

export interface FetchResult {
  listings: Listing[];
  notes: string[];
  perSource: Array<{ key: string; label: string; found: number; kept: number; error?: string }>;
  duplicates: number;
  savable: number;
  saved: { added?: number; updated?: number } | null;
}

export type ItemStatus = "pending" | "running" | "sent" | "failed" | "skipped";

export interface BatchItem {
  jobId: string;
  label: string;
  kind: "draft" | "email" | "whatsapp" | "followup";
  status: ItemStatus;
  detail?: string;
  link?: string;
  finishedAt?: string;
}

export interface Batch {
  id: string;
  kind: "draft" | "send";
  createdAt: string;
  finishedAt?: string;
  status: "running" | "done" | "cancelled";
  cancelRequested?: boolean;
  dryRun: boolean;
  delaySeconds: number;
  etaSeconds: number;
  items: BatchItem[];
}

export interface BatchSummary {
  total: number;
  sent: number;
  failed: number;
  skipped: number;
  pending: number;
  remainingSeconds: number;
}

export interface Started {
  batch: Batch;
  summary: BatchSummary;
}

export interface AutoFetchStatus {
  enabled: boolean;
  intervalHours: number;
  running: boolean;
  lastRunAt: string | null;
  lastAdded: number;
  lastUpdated: number;
  lastError: string | null;
  nextRunAt: string | null;
  totalRuns: number;
}

export interface AutopilotStatus {
  enabled: boolean;
  autoDraft: boolean;
  minDraftScore: number;
  autoSend: boolean;
  minSendScore: number;
  maxDailySends: number;
  todaySends: number;
  lastResetDate: string;
  lastRunAt: string | null;
  lastAction: string | null;
  isBusy: boolean;
  queuedDraftsCount: number;
  queuedSendsCount: number;
}

export interface FormAnswers {
  jobId: string;
  company: string;
  role: string;
  whyJoin: string;
  relevantExperience: string;
  coverNote: string;
  quickFacts: {
    name: string;
    email: string;
    phone: string;
    noticePeriod: string;
    visaStatus: string;
    salaryExpectation: string;
    portfolioUrl?: string;
    linkedinUrl?: string;
    githubUrl?: string;
  };
}

/** What a selection would really do once per-address dedupe and the already-sent rows are taken out. */
export interface Preflight {
  selected: number;
  addresses: number;
  wouldSend: number;
  heldBack: number;
  shared: Array<{ address: string; roles: string[] }>;
  noDraft: string[];
  alreadySent: string[];
}

/**
 * Mail, form, or neither.
 *
 * Derived in one place because every screen asks it and the answer decides what the buttons can
 * promise. Measured on this feed: 27 of 257 openings publish an address, so the form route is not the
 * exception — it is what most applications are.
 */
export function routeOf(job: Job): Route {
  if (job.contactEmail?.trim()) return "mail";
  if (job.applyUrl?.trim()) return "form";
  return "none";
}

export class ApiError extends Error {}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    });
  } catch {
    /**
     * The server is the program. If it is not answering, nothing else on the screen is meaningful, so
     * this says which command starts it rather than "network error".
     */
    throw new ApiError("The solo server is not answering. Start it with: npm start");
  }

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(body.error ?? `That did not work (HTTP ${response.status}).`);
  }
  return (await response.json()) as T;
}

const post = <T>(path: string, body: unknown): Promise<T> =>
  request<T>(path, { method: "POST", body: JSON.stringify(body) });

export const api = {
  jobs: () => request<{ jobs: Job[] } | Job[]>("/api/jobs"),
  job: (id: string) => request<JobDetail>(`/api/jobs/${encodeURIComponent(id)}`),

  /**
   * One letter, on demand.
   *
   * `instructions` is what the user asked for about this particular letter — "mention All Talk
   * Chat", "keep it to three sentences". It reaches the model in the user turn, and any project it
   * names is added to the shortlist, because a model cannot write about work it was never shown.
   */
  draftOne: (id: string, options: { force?: boolean; instructions?: string } = {}) =>
    post<JobDetail>(`/api/jobs/${encodeURIComponent(id)}/draft`, {
      force: options.force === true,
      instructions: options.instructions,
    }),

  /**
   * Adds a cover letter to an existing draft.
   *
   * Never emailed and more than half the generation time, so it is asked for rather than produced
   * by default — but plenty of forms have a box for one, and `templates/cover.md` and the generator
   * have been written the whole time with no way to reach them.
   */
  writeCover: (id: string) =>
    post<JobDetail>(`/api/jobs/${encodeURIComponent(id)}/cover`, {}),

  /**
   * Sets a status by hand.
   *
   * The one thing the app could not do was take something back: a mis-clicked "I submitted it"
   * marked a job SENT for good, and a rejection had nowhere to be recorded at all.
   */
  setStatus: (id: string, status: Status) =>
    post<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}/status`, { status }),

  /** Saves a letter you corrected by hand. The model still wrote it; `editedAt` records the change. */
  saveDraft: (id: string, draft: { subject?: string; emailBody: string }) =>
    request<JobDetail>(`/api/jobs/${encodeURIComponent(id)}/draft`, {
      method: "PUT",
      body: JSON.stringify(draft),
    }),

  /**
   * Records an application that was submitted by hand.
   *
   * The server refuses without both a written letter and an apply link, and sets `appliedVia: "link"`
   * so nothing downstream treats it as an email: it counts as sent, the address cooldown does not
   * apply, and no follow-up is offered because there is nobody to follow up with.
   */
  markApplied: (id: string) =>
    post<{ job: Job; draft: Draft }>(`/api/jobs/${encodeURIComponent(id)}/applied`, {}),

  sendEmail: (id: string, dryRun = false) =>
    post<{ dryRun?: boolean; sent?: boolean; messageId?: string; preview?: string }>(
      `/api/jobs/${encodeURIComponent(id)}/send`,
      { dryRun },
    ),

  testSendEmail: (id: string) =>
    post<{ success: boolean; messageId: string; sentTo: string }>(
      `/api/jobs/${encodeURIComponent(id)}/test-send`,
      {},
    ),

  testOllama: (prompt: string) =>
    post<{ success: boolean; content?: string; error?: string; model?: string }>(
      "/api/ollama/test",
      { prompt },
    ),

  saveJob: (id: string, patch: Partial<Job>) =>
    request<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  health: () => request<Health>("/api/health"),
  stats: () => request<Stats>("/api/stats"),
  // ── Setup ───────────────────────────────────────────────────────────────────
  answers: () => request<AnswerState>("/api/answers"),

  /**
   * Values are sent by key, and the server keeps only keys it knows.
   *
   * The labels in answers.md are what licenses a letter to mention a topic at all, so an unknown key
   * would become a new label and start licensing something nobody chose.
   */
  saveAnswers: (values: Record<string, string>) =>
    request<AnswerState>("/api/answers", { method: "PUT", body: JSON.stringify({ values }) }),

  cv: () => request<CvStatus>("/api/cv"),

  // ── Resumes ─────────────────────────────────────────────────────────────────
  resumes: () => request<ResumeLibrary>("/api/resumes"),

  /** Adding does not activate: choosing which resume letters quote is a separate decision. */
  addResume: async (file: File, label?: string): Promise<AddedResume> => {
    const query = new URLSearchParams({ filename: file.name });
    if (label) query.set("label", label);
    const response = await fetch("/api/resumes?" + query.toString(), {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: file,
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      throw new ApiError(body.error ?? "Could not read that file (HTTP " + response.status + ").");
    }
    return (await response.json()) as AddedResume;
  },

  /** Any resume's text, so two can be compared before one is chosen. */
  resumeText: (id: string) =>
    request<{ entry: ResumeEntry; text: string }>("/api/resumes/" + encodeURIComponent(id) + "/text"),

  activateResume: (id: string) =>
    post<ResumeLibrary>("/api/resumes/" + encodeURIComponent(id) + "/activate", {}),

  renameResume: (id: string, label: string) =>
    request<ResumeLibrary>("/api/resumes/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify({ label }),
    }),

  deleteResume: (id: string) =>
    request<ResumeLibrary>("/api/resumes/" + encodeURIComponent(id), { method: "DELETE" }),

  // ── Templates ───────────────────────────────────────────────────────────────
  templates: () => request<{ templates: TemplateFile[] }>("/api/templates").then((r) => r.templates),

  saveTemplate: (key: string, content: string) =>
    request<{ templates: TemplateFile[] }>("/api/templates", {
      method: "PUT",
      body: JSON.stringify({ key, content }),
    }).then((r) => r.templates),

  /** Rendered against a real opening from the tracker — a made-up one hides empty placeholders. */
  previewTemplate: (content: string) =>
    post<{ rendered: string; words: number }>("/api/templates/preview", { content }),

  // ── Replies ─────────────────────────────────────────────────────────────────
  /**
   * Reads envelopes only — sender, subject, date — never a message body.
   *
   * A POST rather than a GET because it opens a mailbox connection, and that must never happen
   * because a page was loaded, prefetched or refreshed.
   */
  scanInbox: (sinceDays: number) => post<ScanResult>("/api/inbox/scan", { sinceDays }),

  draftReply: (jobId: string, question: string) =>
    post<{ subject: string; body: string }>("/api/reply/draft", { jobId, question }),

  followUps: () => request<FollowUps>("/api/followups"),

  /** `dryRun` is explicit at the call site for the same reason sending is. */
  sendFollowUps: (dryRun: boolean) => post<Started>("/api/followups/send", { dryRun }),

  // ── Who the letters are from ────────────────────────────────────────────────
  sender: () => request<Sender>("/api/sender"),
  saveSender: (sender: Sender) =>
    request<Sender>("/api/sender", { method: "PUT", body: JSON.stringify(sender) }),


  // ── Find ────────────────────────────────────────────────────────────────────
  sources: () => request<{ sources: Source[]; employers: number }>("/api/sources"),

  /**
   * Preview first, save second — the same call with one flag.
   *
   * Fetching straight into the tracker is how it filled with roles nobody would apply to. Seeing the
   * count and the out-of-field split before anything is written makes the save a decision.
   */
  fetchSources: (body: {
    keys: string[];
    save?: boolean;
    emailOnly?: boolean;
    remoteOnly?: boolean;
    match?: string;
    includeUnrelated?: boolean;
    limit?: number;
    /** Permission to open your mailbox. Sources that need it are skipped without it. */
    consent?: boolean;
  }) => post<FetchResult>("/api/sources/fetch", body),

  fetchHn: (body: { save?: boolean; emailOnly?: boolean; remoteOnly?: boolean; match?: string }) =>
    post<{ openings: Listing[]; saved: { added?: number; updated?: number } | null }>("/api/sources/hn", body),

  // ── Auto-Fetch Background Engine ───────────────────────────────────────────
  getAutoFetch: () => request<AutoFetchStatus>("/api/autofetch"),
  triggerAutoFetch: () =>
    post<{ success: boolean; added: number; updated: number; totalFound: number; state: AutoFetchStatus }>(
      "/api/autofetch/trigger",
      {},
    ),
  updateAutoFetchConfig: (config: { enabled?: boolean; intervalHours?: number }) =>
    post<AutoFetchStatus>("/api/autofetch/config", config),

  // ── Autopilot Autonomous Co-Pilot ──────────────────────────────────────────
  getAutopilot: () => request<AutopilotStatus>("/api/autopilot"),
  triggerAutopilot: () =>
    post<{ success: boolean; drafted: number; sent: number; state: AutopilotStatus }>(
      "/api/autopilot/trigger",
      {},
    ),
  updateAutopilotConfig: (config: Partial<AutopilotStatus>) =>
    post<AutopilotStatus>("/api/autopilot/config", config),

  // ── Single-Person Enhancements ─────────────────────────────────────────────
  getFormAnswers: (jobId: string) =>
    post<FormAnswers>(`/api/jobs/${encodeURIComponent(jobId)}/form-answers`, {}),

  sendJobFollowUp: (jobId: string) =>
    post<{ success: boolean; job: JobDetail; subject: string }>(
      `/api/jobs/${encodeURIComponent(jobId)}/followup/send`,
      {},
    ),

  // ── Write ───────────────────────────────────────────────────────────────────
  /**
   * The ids are always explicit — the server refuses an empty list with "nothing to draft" rather
   * than treating it as "everything", so the caller decides what "all" means.
   *
   * `scope: "sendable"` narrows to one letter per recipient address, skipping roles that do not fit.
   * On the real list that is 43 letters down to 23, which is five minutes of local model time down
   * to two — the rest would have sat on disk unsent.
   */
  draft: (body: { jobIds: string[]; force?: boolean; scope?: "all" | "sendable" }) =>
    post<Started>("/api/draft", body),

  // ── Send ────────────────────────────────────────────────────────────────────
  preflight: (jobIds: string[]) => post<Preflight>("/api/send/preflight", { jobIds }),

  /**
   * `dryRun` is required at the call site rather than defaulted here.
   *
   * The server treats anything but an explicit `false` as a rehearsal, and this mirrors that: sending
   * for real should be impossible to reach by leaving a field out.
   */
  send: (body: {
    targets: Array<{ jobId: string; channels: Array<"email" | "whatsapp"> }>;
    dryRun: boolean;
    delaySeconds?: number;
    allowMismatch?: string[];
  }) => post<Started>("/api/send", body),

  // ── Batches ─────────────────────────────────────────────────────────────────
  batch: (id: string) => request<Started>(`/api/batches/${encodeURIComponent(id)}`),
  cancelBatch: (id: string) =>
    post<{ cancelled: boolean }>(`/api/batches/${encodeURIComponent(id)}/cancel`, {}),
};

/**
 * A running batch, as it happens.
 *
 * Each message is a whole snapshot rather than a delta, so a listener that joins late — or a reload
 * halfway through a fourteen-minute drafting run — is immediately correct.
 */
export function streamBatch(
  id: string,
  onSnapshot: (snapshot: Started) => void,
  onClosed?: () => void,
): () => void {
  const source = new EventSource(`/api/batches/${encodeURIComponent(id)}/stream`);

  source.onmessage = (event: MessageEvent<string>) => {
    try {
      const snapshot = JSON.parse(event.data) as Started;
      onSnapshot(snapshot);
      // The server ends the stream itself when the run finishes; close from this side too so a
      // finished batch does not leave EventSource retrying against a route that now 404s.
      if (snapshot.batch.status !== "running") {
        source.close();
        onClosed?.();
      }
    } catch {
      // A malformed frame is not worth tearing the run's display down over.
    }
  };

  source.onerror = () => {
    source.close();
    onClosed?.();
  };

  return () => source.close();
}

/** The server has returned `{ jobs }` and a bare array at different times; accept both. */
export function jobsFrom(payload: { jobs: Job[] } | Job[]): Job[] {
  return Array.isArray(payload) ? payload : payload.jobs;
}

/** "4m 20s" — batch ETAs are minutes, so seconds alone reads as a number rather than a wait. */
export function humanSeconds(total: number): string {
  if (total <= 0) return "a moment";
  if (total < 60) return `${Math.round(total)}s`;
  const minutes = Math.floor(total / 60);
  const seconds = Math.round(total % 60);
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

/**
 * How closely an opening matches the CV.
 *
 * Three bands rather than a number on screen: the score is a weighted sum with no natural unit, and
 * "2.86" tells nobody anything. Measured on a 207-job feed the split is roughly 20 strong, 81 with
 * something in common, and 104 with literally no word shared with the CV.
 */
export type Relevance = "strong" | "some" | "none";

export function relevanceOf(job: Job): Relevance {
  const score = job.fit?.score ?? 0;
  if (score >= 3) return "strong";
  return score > 0 ? "some" : "none";
}
