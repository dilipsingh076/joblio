/**
 * Talking to the Node server, which is where all the work happens.
 *
 * Nothing here reaches a network service. The server is on loopback, does the SMTP and IMAP, and owns
 * the tracker; this half of the program draws it.
 */

import {
  PROFILE_STORAGE_KEY,
  createTabProfile,
  createUnauthorizedNotifier,
  parseAuthMeResult,
  shouldTriggerUnauthorized,
  type AuthSessionResponse,
  type AuthStatus,
} from "./authState";

export type {
  AuthMeResponse,
  AuthProfileSummary,
  AuthSessionResponse,
  AuthStatus,
  AuthUserSummary,
  SignupMode,
} from "./authState";
export { PROFILE_STORAGE_KEY };

export interface ThreadMessage {
  id: string;
  direction: "out" | "in";
  from: string;
  to: string;
  date: string;
  subject: string;
  text: string;
  automatic: boolean;
}

export interface OutreachContact {
  email: string;
  name?: string;
  company?: string;
  status: "pending" | "sent" | "failed" | "skipped" | "replied" | "bounced";
  detail?: string;
  sentAt?: string;
}

export interface OutreachState {
  contacts: OutreachContact[];
  message: { subject: string; body: string };
  attachCv: boolean;
  running: { total: number; done: number } | null;
  sendingArmed: boolean;
  delaySeconds: number;
  dailyLimit: number;
  sentToday: number;
}

export type Status = "NEW" | "DRAFTED" | "SENT" | "REPLIED" | "REJECTED" | "GHOSTED";

export type JobKind = "job" | "contract" | "project" | "lead";

export interface LeadInput {
  company?: string;
  contactName?: string;
  email?: string;
  country?: string;
  website?: string;
  source?: string;
  note?: string;
  raw?: string;
}

export interface LeadPreviewItem {
  company: string;
  contactName: string;
  email: string;
  country: string;
  website: string;
  source: string;
  note: string;
  raw?: string;
  action: "new" | "duplicate";
  existingId?: string;
  mergedFields: string[];
}

export interface LeadImportResult {
  dryRun: boolean;
  totalRows: number;
  newCount: number;
  duplicateInFile: number;
  duplicateExisting: number;
  added: number;
  merged: number;
  invalidEmails: Array<{ row: number; value: string }>;
  invalidWebsites: Array<{ row: number; value: string }>;
  skippedEmpty: number;
  items: LeadPreviewItem[];
}

export type ProfileType = "person" | "company";

export interface ProfileRecord {
  id: string;
  type: ProfileType;
  name: string;
  createdAt: string;
}

export interface CompanyProject {
  name: string;
  description: string;
  tech?: string;
  url?: string;
}

export interface CompanyConfig {
  name: string;
  website: string;
  linkedin?: string;
  /** @deprecated Unused — company mail sends strictly as the company, never a person. */
  senderName?: string;
  senderEmail: string;
  mailboxId: string;
  address: string;
  services: string[];
  industries: string[];
  tech: string[];
  teamSize: string;
  projects: CompanyProject[];
  targetCountries: string[];
}

export interface ProfileDetail {
  profile: ProfileRecord;
  company?: CompanyConfig;
  facts?: string;
}

const tabProfile = createTabProfile(
  () => sessionStorage,
  () => localStorage,
);

/** The profile of this tab. Other tabs can be on a different one. */
export const getActiveProfile = (): string => tabProfile.get();
export const setActiveProfile = (id: string): void => tabProfile.set(id);
export const clearActiveProfile = (): void => tabProfile.clear();

export function withProfile(path: string, profileId = getActiveProfile()): string {
  if (!profileId || profileId === "me") return path;
  if (path === "/api/profiles" || path.startsWith("/api/profiles/")) return path;
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}profile=${encodeURIComponent(profileId)}`;
}

/** How an opening can actually be applied to — one decision, read everywhere. */
export type Route = "mail" | "form" | "none";

export type ReplyKind = "interview" | "question" | "rejection" | "automatic" | "other";

export interface InsightRow {
  label: string;
  sent: number;
  replied: number;
  positive: number;
  bounced: number;
}

export interface Insights {
  total: InsightRow;
  bySource: InsightRow[];
  byRole: InsightRow[];
  byMatch: InsightRow[];
}

export interface Job {
  /** Why this counts as already applied to, though never sent itself. */
  appliedBefore?: string;
  /** The address cannot receive mail. */
  deadAddress?: string;
  replyAt?: string;
  replyText?: string;
  replySubject?: string;
  replyUid?: number;
  replyFolder?: string;
  replyFrom?: string;
  bounceUid?: number;
  bounceFolder?: string;
  optedOutAt?: string;
  replyKind?: ReplyKind;
  stage?: "interview" | "offer" | "rejected";
  nextAction?: string;
  nextActionAt?: string;
  id: string;
  kind?: JobKind;
  ownerProfileId?: string;
  company: string;
  role: string;
  contactEmail?: string;
  contactPhone?: string;
  contactName?: string;
  location?: string;
  applyUrl?: string;
  companyUrl?: string;
  careersUrl?: string;
  companyContactUrl?: string;
  contactEmailSource?: "company-site";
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
  /** SMTP account id the application went from. */
  sentFrom?: string;
  hasDraft?: boolean;
  /** The CV has changed since the letter was written. */
  cvChanged?: boolean;
  /** Why the written letter cannot be sent as it stands. */
  blockedReason?: string;
  /** Unapplied and older than 60 days. */
  stale?: boolean;
  /** Deterministic service/industry classification (present on company profiles). */
  relevance?: {
    relevant: boolean;
    services: string[];
    industries: string[];
    companyIndustries: string[];
    reason: string;
  };
  fit?: {
    likelyMismatch: boolean;
    overlap: string[];
    domain: string;
    /** Match with your CV, 0–99: role, skills the listing names, and whether you can work there. */
    score: number;
    /** The CV skills the listing asks for. */
    matched: string[];
    /** Skills the listing names that your CV does not. */
    missing?: string[];
    /** Plain-language reasons for the score, strongest first. */
    reasons?: string[];
    /** Whether the location works for you: true yes, false no, null unclear. */
    location?: { ok: boolean | null; note: string };
    /** The post names no skill, so `score` is a placeholder: say so instead of showing it. */
    skillsUnknown?: boolean;
    /** The old word-overlap score, kept for comparison. */
    raw?: number;
  };
}

export interface WorkPreferences {
  /** The country you live and can work in, e.g. "India". */
  country?: string;
  cities?: string[];
  /** Remote roles are welcome. */
  remote?: boolean;
  /** Willing to move for an on-site role. */
  relocate?: boolean;
  /** Daily fetch time, HH:MM. */
  fetchAt?: string;
  /** False until you have saved these once. */
  confirmed?: boolean;
  sponsorship?: boolean;
  languages?: string[];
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

export interface DraftClaimIssue {
  kind: "technology" | "years" | "team_size" | "clients" | "results" | "private_note";
  detail: string;
  sentence: string;
}

export interface JobDetail {
  job: Job;
  /** The CV has changed since the letter was written. */
  cvChanged?: boolean;
  /** A mail that may or may not have gone out: the app closed or the connection dropped while sending. */
  maybeSent?: { address: string; at: string; purpose: "application" | "followup" };
  draft: Draft | null;
  /** The rendered message, headers and all. Only meaningful for the mail route. */
  preview?: string;
  /** Hash of the exact previewed company message required for live sending. */
  previewHash?: string;
  sendable: boolean;
  blockedReason?: string;
  /** Claim guard issues found on a company pitch draft, if any. */
  draftIssues?: DraftClaimIssue[];
  mailboxId?: string | null;
  mailboxFrom?: string | null;
  dailyLimit?: number;
  sentToday?: number;
  /** What the post asks applicants to do, quoted from it. */
  requirements?: string[];
}

export interface SuppressionEntry {
  address: string;
  reason: string;
  source: string;
  profileId?: string;
  addedAt: string;
}

export interface SmtpAccount {
  id: string;
  from: string;
  host: string;
  label?: string;
  source?: "env" | "db";
  verifiedAt?: string | null;
  problem?: string;
}

export interface MailboxSummary {
  id: string;
  accountId: string;
  label: string;
  from: string;
  smtp: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
  };
  imap: {
    host: string;
    port: number;
    user: string;
  } | null;
  verifiedAt: string | null;
  createdAt: string;
}

export interface MailboxPreset {
  id: string;
  label: string;
  host: string;
  port: number;
  secure: boolean;
  imapHost: string;
  imapPort: number;
  note?: string;
}

export interface LegacyMailboxReference {
  source: "applications" | "send_events" | "company" | "batches";
  profileId: string;
  count: number;
}

export interface EnvMailboxStatusItem {
  id: string;
  from: string;
  host: string;
  user: string;
  hasImap: boolean;
  hasReplyTo: boolean;
  targetProfileId: string;
  problem?: string;
  existsInDb: boolean;
  verified: boolean;
  dbMailboxId: string | null;
  aliasExists: boolean;
  unaliasedReferences: LegacyMailboxReference[];
  safeToRemove: boolean;
}

export interface EnvMailboxStatusResponse {
  envAccounts: EnvMailboxStatusItem[];
  encryption: {
    available: boolean;
    problem: string | null;
  };
  safeToRemove: boolean;
  imapOnlyEnv: boolean;
}

export interface ImportEnvResultItem {
  envId: string;
  legacyId: string;
  profileId: string;
  from: string;
  host: string;
  status: "imported" | "already_exists" | "failed";
  mailbox?: MailboxSummary;
  reason?: string;
  warning?: string;
}

export interface ImportEnvResponse {
  results: ImportEnvResultItem[];
  imported: number;
  alreadyExists: number;
  failed: number;
}

export interface MailboxesResponse {
  mailboxes: MailboxSummary[];
  encryption: {
    available: boolean;
    problem: string | null;
  };
  providers: MailboxPreset[];
}

export interface CreateMailboxPayload {
  label: string;
  from: string;
  smtp: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    pass: string;
  };
  imap?: {
    host: string;
    port: number;
    user?: string;
    pass?: string;
  };
}

export interface AiUsage {
  provider: "ollama" | "groq" | "gemini" | "claude";
  used: number;
  limit: number | null;
}

export interface Health {
  smtp?: string;
  smtpAccounts?: SmtpAccount[];
  sendingArmed?: boolean;
  mailboxId?: string;
  mailboxFrom?: string | null;
  mailboxProblem?: string | null;
  dailyLimit?: number;
  sentToday?: number;
  profileGaps?: string[];
  ollama?: { reachable: boolean; host?: string; model?: string; models?: string[]; modelPresent?: boolean };
  emailOnly?: boolean;
  draftFields?: string[];
  secondsPerDraft?: number;
  /** True once enough drafts have been timed on this machine that the figure is a measurement. */
  secondsPerDraftMeasured?: boolean;
  defaultDelaySeconds?: number;
  inbox?: boolean;
  inboxLastScan?: { at: string; error?: string };
  followUpAfterDays?: number;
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

/** Corrections to what was read from a resume. */
export interface CvEdits {
  years?: number;
  skills: { added: string[]; removed: string[] };
  jobs: { added: string[]; removed: string[] };
  education: { added: string[]; removed: string[] };
  certifications: { added: string[]; removed: string[] };
}

/** What was read from one resume, corrections applied. Matching and the claim check use this. */
export interface CvDetails {
  record: {
    years?: number;
    yearsFrom?: "you" | "cv" | "dates";
    yearsEvidence?: string;
    skills: Array<{ name: string; where: "work" | "project" | "listed" | "you"; evidence: string; years?: number; lastUsed?: string }>;
    jobs: Array<{ role: string; company: string; start: string; end: string; line: string; years?: number }>;
    education: string[];
    certifications: string[];
  };
  edits: CvEdits;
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
  folder?: string;
  text?: string;
  replyKind?: ReplyKind;
}

export interface ScanResult {
  scanned: number;
  since: string;
  replies: InboxMatch[];
  bounces: InboxMatch[];
  /** Jobs whose status this scan changed. */
  updated: string[];
  /** Mailboxes that could not be read, when at least one other could. */
  failed?: string[];
}

export interface FollowUps {
  waitDays: number;
  due: Array<{ id: string; role: string; address?: string; daysWaiting: number }>;
  next: { role: string; inDays: number } | null;
  /** Company profiles only: the exact first message. */
  preview?: { subject: string; body: string };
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
  skippedOffField?: number;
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
  to?: string;
  from?: string;
  subject?: string;
  body?: string;
  account?: string;
  previewHash?: string;
  wouldSend?: boolean;
  finishedAt?: string;
}

export interface Batch {
  id: string;
  kind: "draft" | "send";
  profileId?: string;
  createdAt: string;
  finishedAt?: string;
  /** "interrupted": the app was closed part-way. */
  status: "running" | "done" | "cancelled" | "interrupted";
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
  /** Daily fetch time, HH:MM, when intervalHours is 0. */
  fetchAt?: string;
  running: boolean;
  lastRunAt: string | null;
  lastAdded: number;
  lastUpdated: number;
  lastSkippedOffField?: number;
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

export class ApiError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

let hostedMode = false;
let unauthorizedHandler: (() => void) | null = null;
const unauthorizedNotifier = createUnauthorizedNotifier(() => {
  unauthorizedHandler?.();
});

export function configureAuthHandling(opts: {
  hosted: boolean;
  onUnauthorized?: (() => void) | null;
}): void {
  hostedMode = opts.hosted;
  if (opts.onUnauthorized !== undefined) {
    unauthorizedHandler = opts.onUnauthorized;
  }
  unauthorizedNotifier.reset();
}

function handleUnauthorizedIfNeeded(path: string, status: number): void {
  if (shouldTriggerUnauthorized(path, status, hostedMode)) {
    unauthorizedNotifier.notify();
  }
}

async function request<T>(path: string, init?: RequestInit, profileId?: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(withProfile(path, profileId), {
      ...init,
      credentials: "same-origin",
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
    handleUnauthorizedIfNeeded(path, response.status);
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(body.error ?? `That did not work (HTTP ${response.status}).`, response.status);
  }
  return (await response.json()) as T;
}

const post = <T>(path: string, body: unknown, profileId?: string): Promise<T> =>
  request<T>(path, { method: "POST", body: JSON.stringify(body) }, profileId);

export const api = {
  // ── Auth ────────────────────────────────────────────────────────────────────
  me: async (): Promise<AuthStatus> => {
    let response: Response;
    try {
      response = await fetch("/api/auth/me", {
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
      });
    } catch {
      throw new ApiError("The solo server is not answering. Start it with: npm start");
    }
    const body = await response.json().catch(() => ({}));
    if (response.ok || response.status === 401) {
      return parseAuthMeResult(response.status, body);
    }
    const error = (body as { error?: string }).error;
    throw new ApiError(error ?? `That did not work (HTTP ${response.status}).`, response.status);
  },

  login: (email: string, password: string) =>
    post<AuthSessionResponse>("/api/auth/login", { email, password }),

  signup: (email: string, password: string, inviteCode?: string) =>
    post<AuthSessionResponse>("/api/auth/signup", {
      email,
      password,
      ...(inviteCode ? { inviteCode } : {}),
    }),

  logout: () => post<{ ok: boolean }>("/api/auth/logout", {}),

  // ── Profiles ────────────────────────────────────────────────────────────────
  profiles: () => request<{ profiles: ProfileRecord[] }>("/api/profiles"),
  getProfile: (id: string) => request<ProfileDetail>(`/api/profiles/${encodeURIComponent(id)}`),
  createCompanyProfile: (payload: {
    id?: string;
    name: string;
    company?: Partial<CompanyConfig>;
    facts?: string;
  }) =>
    request<{ profile: ProfileRecord; company: CompanyConfig; facts: string }>("/api/profiles", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateCompanyProfile: (
    id: string,
    payload: { name?: string; company?: Partial<CompanyConfig>; facts?: string },
  ) =>
    request<{ profile: ProfileRecord; company: CompanyConfig; facts: string }>(
      `/api/profiles/${encodeURIComponent(id)}`,
      { method: "PUT", body: JSON.stringify(payload) },
    ),

  jobs: (profileId?: string) =>
    request<{ jobs: Job[] } | Job[]>("/api/jobs", undefined, profileId),
  job: (id: string) => request<JobDetail>(`/api/jobs/${encodeURIComponent(id)}`),

  addLead: (lead: LeadInput) =>
    post<{ job: Job; merged: boolean }>("/api/leads", lead),

  importLeadsCsv: (payload: { csv: string; defaultSource?: string; save?: boolean }) =>
    post<LeadImportResult>("/api/leads/import", payload),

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

  /** Says whether a mail that was cut off while sending did go out. */
  settleSend: (id: string, sent: boolean) =>
    post<JobDetail>(`/api/jobs/${encodeURIComponent(id)}/settle-send`, { sent }),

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

  sendEmail: (
    id: string,
    dryRun = false,
    account?: string,
    options?: { confirm?: boolean; previewHash?: string },
  ) =>
    post<{
      dryRun?: boolean;
      sent?: boolean;
      messageId?: string;
      preview?: string;
      previewHash?: string;
      account?: string;
      from?: string;
      to?: string;
      dailyLimit?: number;
      sentToday?: number;
    }>(`/api/jobs/${encodeURIComponent(id)}/send`, {
      dryRun,
      account,
      ...(options?.confirm !== undefined ? { confirm: options.confirm } : {}),
      ...(options?.previewHash !== undefined ? { previewHash: options.previewHash } : {}),
    }),

  suppression: () => request<{ entries: SuppressionEntry[] }>("/api/suppression"),

  addSuppression: (address: string, reason?: string) =>
    post<{ entry: SuppressionEntry; added: boolean }>("/api/suppression", { address, reason }),

  testSendEmail: (id: string, account?: string) =>
    post<{ success: boolean; messageId: string; sentTo: string }>(
      `/api/jobs/${encodeURIComponent(id)}/test-send`,
      { account },
    ),

  testOllama: (prompt: string) =>
    post<{ success: boolean; content?: string; error?: string; model?: string }>(
      "/api/ollama/test",
      { prompt },
    ),

  /** Deletes a job. It is remembered, so the daily fetch will not add it again. */
  deleteJob: (id: string) =>
    request<{ removed: number }>(`/api/jobs/${encodeURIComponent(id)}`, { method: "DELETE" }),
  deleteJobs: (ids: string[]) => post<{ removed: number }>("/api/jobs/delete", { ids }),

  saveJob: (id: string, patch: Partial<Job>) =>
    request<JobDetail>(`/api/jobs/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  health: () => request<Health>("/api/health"),
  aiUsage: () => request<AiUsage>("/api/ai/usage"),
  insights: () => request<Insights>("/api/insights"),
  setPipeline: (id: string, change: { replyKind?: ReplyKind; stage?: string; nextAction?: string; nextActionAt?: string }) =>
    post<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}/pipeline`, change),
  batches: () => request<{ batches: Array<Batch & { summary: BatchSummary }> }>("/api/batches"),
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
    const response = await fetch(withProfile("/api/resumes?" + query.toString()), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/octet-stream" },
      body: file,
    });
    if (!response.ok) {
      handleUnauthorizedIfNeeded("/api/resumes", response.status);
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      throw new ApiError(body.error ?? "Could not read that file (HTTP " + response.status + ").", response.status);
    }
    return (await response.json()) as AddedResume;
  },

  /** Any resume's text, so two can be compared before one is chosen. */
  resumeText: (id: string) =>
    request<{ entry: ResumeEntry; text: string }>("/api/resumes/" + encodeURIComponent(id) + "/text"),

  cvDetails: (id: string) => request<CvDetails>("/api/resumes/" + encodeURIComponent(id) + "/details"),

  saveCvEdits: (id: string, edits: CvEdits) =>
    request<CvDetails>("/api/resumes/" + encodeURIComponent(id) + "/details", {
      method: "PUT",
      body: JSON.stringify(edits),
    }),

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
  scanInbox: (sinceDays?: number, profileId?: string) =>
    post<ScanResult>("/api/inbox/scan", { sinceDays }, profileId),
  companyMessage: (input: { jobId: string; kind: "followup" | "reply"; subject: string; body: string; confirm: true }) =>
    post<{ to: string }>("/api/company/message", input),
  outreach: () => request<OutreachState>("/api/outreach"),
  inboxThread: (jobId: string) => post<{ messages: ThreadMessage[] }>("/api/inbox/thread", { jobId }),
  outreachThread: (outreachEmail: string) =>
    post<{ messages: ThreadMessage[] }>("/api/inbox/thread", { outreachEmail }),
  draftThreadReply: (input: { jobId: string; instruction: string; incoming: string; mode: "reply" | "rephrase"; history: Pick<ThreadMessage, "direction" | "text" | "automatic">[] }) =>
    post<{ body: string }>("/api/inbox/draft", input),
  sendReply: (input: { jobId: string; subject: string; body: string; confirm: true }) =>
    post<{ to: string }>("/api/inbox/reply", input),
  inboxMessage: (uid: number, folder: string | undefined, jobId: string) =>
    post<{ subject: string; text: string }>("/api/inbox/message", { uid, folder, jobId }),

  draftReply: (jobId: string, question: string) =>
    post<{ subject: string; body: string }>("/api/reply/draft", { jobId, question }),

  followUps: () => request<FollowUps>("/api/followups"),

  /** `dryRun` is explicit at the call site for the same reason sending is. */
  sendFollowUps: (dryRun: boolean, account?: string) => 
    post<Started>("/api/followups/send", { dryRun, account, confirm: !dryRun }),

  // ── Who the letters are from ────────────────────────────────────────────────
  sender: () => request<Sender>("/api/sender"),
  saveSender: (sender: Sender) =>
    request<Sender>("/api/sender", { method: "PUT", body: JSON.stringify(sender) }),

  // ── Per-profile mailboxes ───────────────────────────────────────────────────
  mailboxes: () => request<MailboxesResponse>("/api/mailboxes"),
  createMailbox: (payload: CreateMailboxPayload) =>
    post<{ mailbox: MailboxSummary }>("/api/mailboxes", payload),
  testMailbox: (id: string) =>
    post<{ ok: true; mailbox: MailboxSummary }>(
      `/api/mailboxes/${encodeURIComponent(id)}/test`,
      {},
    ),
  deleteMailbox: (id: string) =>
    request<{ deleted: boolean; id: string }>(`/api/mailboxes/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  mailboxEnvStatus: () => request<EnvMailboxStatusResponse>("/api/mailboxes/env-status"),
  importEnvMailboxes: (payload: { envIds?: string[]; assignments?: Record<string, string> } = {}) =>
    post<ImportEnvResponse>("/api/mailboxes/import-env", payload),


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
    post<{ openings: Listing[]; skippedOffField?: number; saved: { added?: number; updated?: number } | null }>("/api/sources/hn", body),

  readAlerts: () =>
    post<{ messages: number; skippedSenders: number; found: number; added: number; total: number }>(
      "/api/sources/alerts",
      { consent: true },
    ),

  // ── Auto-Fetch Background Engine ───────────────────────────────────────────
  getAutoFetch: () => request<AutoFetchStatus>("/api/autofetch"),
  triggerAutoFetch: () =>
    post<{ success: boolean; added: number; updated: number; totalFound: number; skippedOffField?: number; state: AutoFetchStatus }>(
      "/api/autofetch/trigger",
      {},
    ),
  updateAutoFetchConfig: (config: { enabled?: boolean; intervalHours?: number; fetchAt?: string }) =>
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

  /** Where you can work; every match score is checked against it. */
  preferences: () => request<WorkPreferences>("/api/preferences"),
  savePreferences: (patch: Partial<WorkPreferences>) =>
    request<WorkPreferences>("/api/preferences", { method: "PUT", body: JSON.stringify(patch) }),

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
    targets: Array<{ jobId: string; channels: Array<"email" | "whatsapp">; previewHash?: string }>;
    dryRun: boolean;
    confirm?: boolean;
    account?: string;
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
  const source = new EventSource(withProfile(`/api/batches/${encodeURIComponent(id)}/stream`));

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
  if (score >= GOOD_MATCH) return "strong";
  return score >= 35 ? "some" : "none";
}

/** A match worth applying to; the server scores 0–99. */
export const GOOD_MATCH = 60;
/** A strong match. */
export const STRONG_MATCH = 70;

/** The match percentage. The server already scores 0–99; this only clamps it. */
export function normalizeFitScore(score?: number): number {
  return Math.max(0, Math.min(99, Math.round(score ?? 0)));
}

/** The score as text. A post that names no skill has no real score to show. */
export function matchText(fit: { score: number; skillsUnknown?: boolean }): string {
  return fit.skillsUnknown ? "No skills listed" : `${normalizeFitScore(fit.score)}%`;
}

/** Maximum jobs allowed in one bulk draft batch (enforced by server too). */
export const MAX_DRAFT_BATCH_SIZE = 50;

/** Openings older than this are usually filled; they stay under All jobs but leave the to-do list. */
export const STALE_DAYS = 21;

export function isStale(job: Job): boolean {
  return !!job.addedAt && Date.now() - Date.parse(job.addedAt) > STALE_DAYS * 24 * 3600_000;
}

/** A job worth applying to: a good match, in your field, somewhere you can work, and recent. */
export function isGoodMatch(job: Job): boolean {
  return (
    (job.fit?.score ?? 0) >= GOOD_MATCH &&
    !job.fit?.likelyMismatch &&
    job.fit?.location?.ok !== false &&
    !isStale(job)
  );
}

