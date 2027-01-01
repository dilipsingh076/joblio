import "./env.js";
import * as ai from "./ai.js";
import { AiQuotaError } from "./ai.js";
import { type ChatTurn, draftFromInstruction, ReplyDraftError } from "./reply-draft.js";
import { ReplyError, sendPersonalReply } from "./personal-reply.js";
import {
  CompanyReplyError,
  companyFollowUpsDue,
  companyFollowUpText,
  sendCompanyMessage,
} from "./company-reply.js";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  AuthError,
  checkAuthRateLimit,
  clearSessionCookie,
  effectiveSignupPolicy,
  isHosted,
  login,
  logout,
  parseSessionCookie,
  sessionCookie,
  sessionUser,
  signup,
  userOwnsProfile,
} from "./auth.js";
import * as batch from "./batch.js";
import {
  CompanySendError,
  checkCompanySendBlock,
  ensureCompanySendReady,
  prepareCompanySend,
  reserveAndSendCompany,
} from "./company-send.js";
import { hasResolvableCredential, MODEL } from "./draft/claude.js";
import { defaultFields, draftJob, emailOnly, readDraft, writeDraft } from "./draft/index.js";
import { PitchError, assertCompanyDraftAllowed } from "./draft/pitch.js";
import { findPlaceholder } from "./placeholders.js";
import { estimateSeconds, type DraftField } from "./draft/ollama.js";
import { measuredSecondsPerDraft, recordDraftSeconds, secondsPerDraft } from "./draft/throughput.js";
import { assessAll , rankAll } from "./fit.js";
import * as followup from "./followup.js";
import { insights } from "./insights.js";
import { hasValidShape, knownDead } from "./emailcheck.js";
import { applyKind, applyStage } from "./pipeline.js";
import type { ReplyKind, Stage } from "./types.js";
import { readRequirements } from "../shared/requirements.js";
import {
  appliedBefore,
  applicationBlock,
  dailyLimit,
  dailyLimitReason,
  deliver,
  settleSends,
  unsettledSends,
  reserveSend,
  sentToday,
} from "./sendguard.js";
import * as inbox from "./inbox.js";
import * as hn from "./sources/hn.js";
import { loadEmployers } from "./sources/ats.js";
import * as answers from "./answers.js";
import { CvError } from "./cvfile.js";
import {
  addResume,
  cvStatus,
  listResumes,
  removeResume,
  renameResume,
  resumeText,
  setActive,
} from "./resumes.js";
import * as alerts from "./sources/alerts.js";
import * as imported from "./sources/imported.js";
import * as registry from "./sources/registry.js";
import { SAVED_TEXT_LIMIT } from "./sources/types.js";
import * as ollama from "./draft/ollama.js";
import { jobId } from "./id.js";
import { parseJobList } from "./ingest.js";
import * as mail from "./mail.js";
import * as mailboxes from "./mailboxes.js";
import { DEFAULT_PROFILE_ID } from "./db.js";
import { ENV_FILE, ROOT } from "./paths.js";
import { findPhone } from "./phone.js";
import { fillSenderGaps, loadProfile, profileGaps, writeSender } from "./profile.js";
import {
  ProfileError,
  companyRouteRefusal,
  firstProfileForOwner,
  isCompanyProfile,
  listProfiles,
  readCompanyData,
  resolveProfileId,
} from "./profiles.js";
import { handleProfiles } from "./profiles-routes.js";
import { parseJobPath } from "./job-path.js";
import { LeadError, addCompanyLead, importCompanyLeadsCsv } from "./leads.js";
import { matchCompanyLead } from "../shared/company-match.js";
import {
  classifyRelevance,
  matchCompanyIndustries,
  rankCompanyJobs,
} from "../shared/relevance.js";
import {
  findCompanyUnsupportedClaims,
  formatCompanyClaimErrors,
  type CompanyClaimIssue,
} from "../shared/company-claims.js";
import * as sentlog from "./sentlog.js";
import * as store from "./store.js";
import * as suppression from "./suppression.js";
import {
  renderTemplate,
  TEMPLATE_VARIABLES,
  templateValues,
} from "./draft/template.js";
import { draftReply } from "./draft/reply.js";
import { canGenerate, EXAMPLE_JOB, generateTemplate } from "./draft/templategen.js";
import { isTemplateKey, readTemplates, writeTemplate } from "./templates.js";
import { effectiveJobKind, inferJobKind, isJobKind, isStatus, type JobKind, type JobRecord } from "./types.js";
import * as whatsapp from "./whatsapp.js";
import {
  getAutoFetchState,
  runAutoFetch,
  startAutoFetchScheduler,
  updateAutoFetchConfig,
} from "./sources/autofetch.js";
import * as autopilot from "./autopilot.js";
import { isPurgeEnabled, runPurge } from "./purge.js";
import { runLinkCheck } from "./linkcheck.js";
import { enrichInBackground } from "./company-enrich.js";
import { handleLinkedIn } from "./linkedin/routes.js";
import { handleOutreach } from "./outreach/routes.js";
import { loadPreferences, savePreferences } from "./preferences.js";
import { generateFormAnswers } from "./draft/formanswers.js";
import { cvChangedSince, cvDetails, cvRecord, cvVersion, saveCvEdits } from "./cvdata.js";

dotenv.config({ path: ENV_FILE, quiet: true });

/**
 * The job a template preview renders against.
 *
 * Prefers the requested one, then any job with both a company and a phone so the
 * optional clauses actually appear — a preview against a bare role hides exactly
 * the parts of a template most likely to read badly.
 */
/**
 * Batch failures. A "busy" refusal carries the running run's id so the client can
 * attach to it instead of just showing an error.
 */
function sendBatchError(
  response: ServerResponse,
  error: unknown,
  profileId = DEFAULT_PROFILE_ID,
): void {
  if (error instanceof batch.BatchBusyError) {
    const visible = batch.getBatchForProfile(error.runningId, profileId);
    if (visible) {
      sendJson(response, 409, { error: error.message, runningId: error.runningId });
    } else {
      sendJson(response, 409, {
        error: "another drafting or sending run is already in progress — please wait for it to finish",
      });
    }
    return;
  }
  if (error instanceof CompanySendError) {
    sendJson(response, error.status, { error: error.message });
    return;
  }
  const status = error instanceof batch.BatchError ? 400 : 500;
  sendJson(response, status, { error: (error as Error).message });
}

async function sampleJob(id?: string, profileId = DEFAULT_PROFILE_ID): Promise<JobRecord | undefined> {
  // None of the real listings carry a company, so the clauses around one would
  // never be visible in a preview without an explicit complete example.
  if (id === EXAMPLE_JOB.id) return EXAMPLE_JOB;
  const jobs = await store.load(profileId);
  if (id) {
    const wanted = jobs.find((job) => job.id === id);
    if (wanted) return wanted;
  }
  return (
    jobs.find((job) => job.company && job.contactPhone) ?? jobs.find((job) => job.company) ?? jobs[0]
  );
}

const HOST = process.env.HOST?.trim() || "127.0.0.1";
const PORT = Number(process.env.PORT ?? process.env.UI_PORT ?? 4321);
const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "DELETE", "PATCH"]);

function configuredSiteOrigin(): URL | undefined {
  const raw = process.env.SITE_ORIGIN?.trim();
  if (!raw) return undefined;
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

/**
 * The page can trigger email sends and reads your CV, so locally it is bound to
 * loopback only. The Host check additionally blocks DNS-rebinding, where a
 * hostile page resolves its own domain to 127.0.0.1 and talks to this server
 * from the browser's context. When SITE_ORIGIN is set (hosted mode), its host
 * and origin are also permitted.
 */
function allowedHosts(): Set<string> {
  const hosts = new Set([
    `127.0.0.1:${PORT}`,
    `localhost:${PORT}`,
    `[::1]:${PORT}`,
    `127.0.0.1:5180`,
    `localhost:5180`,
  ]);
  const site = configuredSiteOrigin();
  if (site) hosts.add(site.host);
  return hosts;
}

function allowedOrigins(): Set<string> {
  const origins = new Set([
    `http://127.0.0.1:${PORT}`,
    `http://localhost:${PORT}`,
    `http://[::1]:${PORT}`,
    `http://127.0.0.1:5180`,
    `http://localhost:5180`,
  ]);
  const site = configuredSiteOrigin();
  if (site) origins.add(site.origin);
  return origins;
}

export function isAllowedHost(request: IncomingMessage): boolean {
  const host = request.headers.host;
  return typeof host === "string" && allowedHosts().has(host);
}

export function isAllowedOrigin(request: IncomingMessage): boolean {
  if (request.headers["sec-fetch-site"] === "cross-site") return false;
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  if (typeof origin !== "string" || origin === "null") return false;
  return allowedOrigins().has(origin);
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  response.end(text);
}

function publicProfileSummary(userId: string): Array<{ id: string; name: string; type: string }> {
  return listProfiles(userId).map((p) => ({ id: p.id, name: p.name, type: p.type }));
}

async function handleAuth(
  path: string,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  if (!path.startsWith("/api/auth/")) return false;

  if (path === "/api/auth/signup" && method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      sendJson(response, 400, { error: (error as Error).message });
      return true;
    }
    const ip = request.socket?.remoteAddress ?? "unknown";
    const email = typeof body.email === "string" ? body.email : "";
    const password = typeof body.password === "string" ? body.password : "";
    const inviteCode = typeof body.inviteCode === "string" ? body.inviteCode : undefined;
    const limit = checkAuthRateLimit(ip, email);
    if (!limit.allowed) {
      sendJson(
        response,
        429,
        { error: "Too many attempts. Please try again later." },
        { "retry-after": String(limit.retryAfterSeconds) },
      );
      return true;
    }
    try {
      const user = await signup(email, password, { inviteCode });
      const loggedIn = await login(email, password);
      sendJson(
        response,
        201,
        {
          hosted: true,
          user: { id: user.id, email: user.email },
          profiles: publicProfileSummary(user.id),
          signup: effectiveSignupPolicy(),
        },
        { "set-cookie": sessionCookie(loggedIn.token) },
      );
    } catch (error) {
      if (error instanceof AuthError) {
        sendJson(response, error.status, { error: error.message });
      } else {
        sendJson(response, 400, { error: (error as Error).message });
      }
    }
    return true;
  }

  if (path === "/api/auth/login" && method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      sendJson(response, 400, { error: (error as Error).message });
      return true;
    }
    const ip = request.socket?.remoteAddress ?? "unknown";
    const email = typeof body.email === "string" ? body.email : "";
    const password = typeof body.password === "string" ? body.password : "";
    const limit = checkAuthRateLimit(ip, email);
    if (!limit.allowed) {
      sendJson(
        response,
        429,
        { error: "Too many attempts. Please try again later." },
        { "retry-after": String(limit.retryAfterSeconds) },
      );
      return true;
    }
    try {
      const result = await login(email, password);
      sendJson(
        response,
        200,
        {
          hosted: true,
          user: { id: result.user.id, email: result.user.email },
          profiles: publicProfileSummary(result.user.id),
          signup: effectiveSignupPolicy(),
        },
        { "set-cookie": sessionCookie(result.token) },
      );
    } catch (error) {
      if (error instanceof AuthError) {
        sendJson(response, error.status, { error: error.message });
      } else {
        sendJson(response, 401, { error: "Invalid email or password" });
      }
    }
    return true;
  }

  if (path === "/api/auth/logout" && method === "POST") {
    const token = parseSessionCookie(request.headers.cookie);
    logout(token);
    sendJson(response, 200, { ok: true }, { "set-cookie": clearSessionCookie() });
    return true;
  }

  if (path === "/api/auth/me" && method === "GET") {
    const signupMode = effectiveSignupPolicy();
    const user = sessionUser(request.headers.cookie);
    if (!user) {
      sendJson(response, 401, { hosted: true, signup: signupMode, error: "not signed in" });
      return true;
    }
    sendJson(response, 200, {
      hosted: true,
      user: { id: user.id, email: user.email },
      profiles: publicProfileSummary(user.id),
      signup: signupMode,
    });
    return true;
  }

  sendJson(response, 404, { error: `no route for ${method} ${path}` });
  return true;
}

async function handleMailboxes(
  path: string,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
  profileId: string,
): Promise<boolean> {
  if (path !== "/api/mailboxes" && !path.startsWith("/api/mailboxes/")) return false;
  if (STATE_CHANGING_METHODS.has(method) && !isAllowedOrigin(request)) {
    sendJson(response, 403, { error: "cross-site request refused" });
    return true;
  }
  try {
    if (path === "/api/mailboxes" && method === "GET") {
      sendJson(response, 200, {
        mailboxes: mailboxes.list(profileId),
        encryption: mailboxes.mailboxEncryptionStatus(),
        providers: mailboxes.mailboxPresets(),
      });
      return true;
    }

    if (path === "/api/mailboxes" && method === "POST") {
      const body = await readJsonBody(request);
      const created = await mailboxes.create(profileId, {
        label: body.label,
        from: body.from,
        smtp: body.smtp,
        imap: body.imap,
      });
      sendJson(response, 201, { mailbox: created });
      return true;
    }

    if (path === "/api/mailboxes/env-status" && method === "GET") {
      sendJson(response, 200, await mailboxes.envStatus(profileId));
      return true;
    }

    if (path === "/api/mailboxes/import-env" && method === "POST") {
      const body = await readJsonBody(request);
      const envIds = Array.isArray(body.envIds)
        ? body.envIds.filter((v): v is string => typeof v === "string")
        : undefined;
      const assignments =
        typeof body.assignments === "object" && body.assignments !== null && !Array.isArray(body.assignments)
          ? (Object.fromEntries(
              Object.entries(body.assignments as Record<string, unknown>).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            ) as Record<string, string>)
          : undefined;
      const result = await mailboxes.importFromEnv(profileId, { envIds, assignments });
      sendJson(response, 200, result);
      return true;
    }

    const match = /^\/api\/mailboxes\/([^/]+)(\/test)?$/.exec(path);
    if (!match) {
      sendJson(response, 404, { error: `no route for ${method} ${path}` });
      return true;
    }
    const id = decodeURIComponent(match[1]!);
    const action = match[2];

    if (action === "/test" && method === "POST") {
      const result = await mailboxes.test(profileId, id);
      sendJson(response, 200, result);
      return true;
    }

    if (!action && method === "DELETE") {
      if (!mailboxes.remove(profileId, id)) {
        sendJson(response, 404, { error: "Mailbox not found" });
        return true;
      }
      sendJson(response, 200, { deleted: true, id });
      return true;
    }

    sendJson(response, 405, { error: `method ${method} not allowed for ${path}` });
    return true;
  } catch (error) {
    if (error instanceof mailboxes.MailboxError) {
      sendJson(response, error.status, { error: error.message });
      return true;
    }
    sendJson(response, 400, { error: (error as Error).message });
    return true;
  }
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > 1_000_000) throw new Error("request body too large");
    chunks.push(Buffer.from(chunk as Buffer));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) throw new Error("body must be a JSON object");
  return parsed as Record<string, unknown>;
}

function str(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Streams batch progress as Server-Sent Events. Each message is a full snapshot,
 * so a client that reconnects is immediately correct without replaying history.
 */
function streamBatch(
  id: string,
  response: ServerResponse,
  profileId = DEFAULT_PROFILE_ID,
): void {
  const current = batch.getBatchForProfile(id, profileId);
  if (!current) {
    sendJson(response, 404, { error: `no running batch "${id}"` });
    return;
  }

  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    connection: "keep-alive",
  });

  /**
   * subscribe() delivers the first snapshot **synchronously**, before it returns.
   *
   * That is deliberate — a client must be correct the moment it connects rather than
   * waiting for the next change — but it means the listener can run while the variable
   * holding its own unsubscribe function is still uninitialised. For a finished batch the
   * first snapshot is already terminal, so the listener reached for `unsubscribe` in its
   * temporal dead zone and threw:
   *
   *   ReferenceError: Cannot access 'unsubscribe' before initialization
   *
   * which meant **attaching to any completed run crashed the request** — exactly what a
   * page does when it reloads after a long drafting batch has finished.
   *
   * So everything the listener touches is declared before subscribing, and the
   * already-finished case is handled after subscribe() returns.
   */
  let unsubscribe: (() => void) | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  const stop = (endResponse: boolean): void => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    // Undefined when the batch was already finished; the caller below tidies that up.
    unsubscribe?.();
    if (endResponse) response.end();
  };

  unsubscribe = batch.subscribe(id, (snapshot) => {
    if (closed) return;
    response.write(`data: ${JSON.stringify({ batch: snapshot, summary: batch.summarize(snapshot) })}\n\n`);
    if (snapshot.status !== "running") stop(true);
  });

  if (closed) {
    // The run had already finished: the snapshot went out, the response is ended, and the
    // listener registered a moment ago is still attached. Drop it now that we hold it.
    unsubscribe();
    return;
  }

  // Comment lines keep proxies and idle timeouts from closing a quiet stream.
  heartbeat = setInterval(() => response.write(": ping\n\n"), 15_000);
  response.on("close", () => stop(false));
  response.on("error", () => stop(false));
}

/** Draft plus, per channel, the exact message that would go out. */
/**
 * The link to the posting itself, derived when it was not stored.
 *
 * `sourceUrl` is recorded on every job fetched from now on, but the rows already in the tracker
 * predate the field — and for those the URL is sitting in `notes`, which every source writes as
 * "via <Name>: <url>". Reading it back means existing jobs get their link without a migration.
 */
function sourceUrlOf(job: JobRecord): string | undefined {
  if (job.sourceUrl?.trim()) return job.sourceUrl.trim();
  const found = job.notes?.match(/via [^:]+:\s*(https?:\/\/\S+)/i);
  return found?.[1]?.replace(/[).,;]+$/, "");
}

/** Every job leaves this server with somewhere to read it and its effective kind, however it got in. */
function withLinks(job: JobRecord): JobRecord & { kind: JobKind; sourceUrl?: string } {
  return { ...job, kind: effectiveJobKind(job), sourceUrl: sourceUrlOf(job) };
}

/** This job's mail whose outcome is unknown, while it still matters: same address, and nothing recorded since. */
function unsettledFor(job: JobRecord, unsettled: ReturnType<typeof unsettledSends>) {
  const send = unsettled.get(job.id);
  if (!send || send.address !== job.contactEmail?.trim().toLowerCase()) return undefined;
  return (send.purpose === "followup" ? job.followUpSentAt : job.sentAt) ? undefined : send;
}

/** The CV that letters are compared with. */
async function currentCv(profileId: string) {
  return { version: cvVersion(await cvRecord(profileId)), resumeId: (await loadProfile(profileId)).resumeId };
}

async function jobDetail(job: JobRecord, profileId = DEFAULT_PROFILE_ID) {
  const draft = await readDraft(job.id, profileId);
  const companyProfile = isCompanyProfile(profileId);
  const cvChanged = Boolean(
    draft && !companyProfile && !job.sentAt && cvChangedSince(draft, await currentCv(profileId)),
  );

  let preview: string | undefined;
  let previewHash: string | undefined;
  let sendable = false;
  let blockedReason: string | undefined;
  let draftIssues: CompanyClaimIssue[] | undefined;
  let mailboxId: string | undefined;
  let mailboxFrom: string | undefined;
  let mailboxLimit: number | undefined;
  let mailboxSentToday: number | undefined;
  let whatsappLink: string | undefined;
  let whatsappMessage: string | undefined;
  let whatsappBlockedReason: string | undefined;

  if (companyProfile) {
    const { company, facts } = await readCompanyData(profileId);
    const mailbox = mail.companyMailboxStatus(company.mailboxId, process.env, profileId);
    mailboxId = company.mailboxId || undefined;
    mailboxFrom = mailbox.from;
    if (mailbox.ok && mailbox.id) {
      mailboxLimit = dailyLimit(process.env, mailbox.id);
      mailboxSentToday = await sentToday(mailbox.id);
    }

    if (draft) {
      const placeholder = findPlaceholder(draft.subject, draft.emailBody);
      const issues = findCompanyUnsupportedClaims(
        [draft.subject, draft.emailBody].filter(Boolean).join("\n\n"),
        company,
        facts,
        job,
      );
      if (issues.length > 0) draftIssues = issues;

      if (placeholder) {
        blockedReason = `Draft contains an unfilled placeholder ${JSON.stringify(placeholder)}.`;
      } else if (issues.length > 0) {
        blockedReason = formatCompanyClaimErrors(issues);
      } else {
        try {
          const message = await mail.prepareCompany(job, draft, company, facts, process.env, profileId);
          preview = mail.renderPreview(message);
          previewHash = mail.messageHash(message, profileId, job.id);
          blockedReason = job.sentAt
            ? undefined
            : ((await applicationBlock(job, await store.load(profileId), profileId)) ??
              (await dailyLimitReason(message.account)));
          sendable = !blockedReason && !job.sentAt;
        } catch (error) {
          blockedReason = (error as Error).message;
          sendable = false;
        }
      }
    } else if (!mailbox.ok) {
      blockedReason = mailbox.problem;
    }
  } else if (draft) {
    try {
      preview = mail.renderPreview(await mail.prepare(job, draft, undefined, profileId));
      blockedReason = job.sentAt ? undefined : await applicationBlock(job, await store.load(profileId), profileId);
      sendable = !blockedReason && !job.sentAt;
    } catch (error) {
      blockedReason = (error as Error).message;
    }

    try {
      const prepared = await whatsapp.prepare(job, draft, profileId);
      whatsappLink = prepared.link;
      whatsappMessage = prepared.message;
    } catch (error) {
      whatsappBlockedReason = (error as Error).message;
    }
  }

  const maybeSent = unsettledFor(job, unsettledSends(profileId));
  return {
    job: withLinks(job),
    ...(maybeSent ? { maybeSent } : {}),
    ...(cvChanged ? { cvChanged } : {}),
    draft: draft ?? null,
    preview,
    ...(previewHash ? { previewHash } : {}),
    sendable,
    blockedReason,
    ...(draftIssues ? { draftIssues } : {}),
    ...(companyProfile
      ? {
          mailboxId: mailboxId ?? null,
          mailboxFrom: mailboxFrom ?? null,
          dailyLimit: mailboxLimit ?? 0,
          sentToday: mailboxSentToday ?? 0,
        }
      : {}),
    requirements: readRequirements(job.raw ?? ""),
    whatsappLink,
    whatsappMessage,
    whatsappBlockedReason,
  };
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${HOST}:${PORT}`);
  const path = url.pathname;
  const method = request.method ?? "GET";

  /**
   * Every screen's address serves the same page.
   *
   * The UI is one self-contained file with client-side routing, so /find and /send/running have
   * to return it too — otherwise a refresh or a pasted link 404s, which is exactly when a real
   * address matters most. The list is explicit rather than a catch-all, so a typo still 404s
   * instead of quietly returning HTML to an API caller.
   */
  const UI_PATHS = new Set(["/", "/find", "/replies", "/settings", "/send", "/send/running", "/send/result"]);

  /**
   * The rebuilt frontend's own files.
   *
   * Vite emits hashed names under /assets, so they are immutable and safe to cache hard — and the
   * hash in the name is what makes that true. Restricted to that one directory: this server can read
   * the CV and the drafted letters, and a path that walked out of `web/dist` would hand them over.
   */
  if (path.startsWith("/assets/") && method === "GET") {
    const name = path.slice("/assets/".length);
    if (/^[A-Za-z0-9._-]+$/.test(name) && !name.includes("..")) {
      const file = join(ROOT, "web", "dist", "assets", name);
      try {
        const bytes = await readFile(file);
        const type = name.endsWith(".css")
          ? "text/css; charset=utf-8"
          : name.endsWith(".js")
            ? "text/javascript; charset=utf-8"
            : name.endsWith(".map")
              ? "application/json; charset=utf-8"
              : "application/octet-stream";
        response.writeHead(200, { "content-type": type, "cache-control": "public, max-age=31536000, immutable" });
        response.end(bytes);
        return;
      } catch {
        // Fall through to the 404 at the end.
      }
    }
  }

  if (UI_PATHS.has(path.replace(/\/+$/, "") || "/") && method === "GET") {
    /**
     * The built frontend, which is now the whole UI.
     *
     * There used to be a fallback to a single self-contained page when no bundle had been built. That
     * page is gone, so a missing build says what to run instead of silently serving something else —
     * a wrong screen is harder to diagnose than an absent one.
     */
    const built = join(ROOT, "web", "dist", "index.html");
    const html = await readFile(built, "utf8").catch(() => undefined);

    if (html === undefined) {
      response.writeHead(503, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      response.end("The interface has not been built yet.\n\nRun:  npm run web:build\n");
      return;
    }

    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy":
        "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:",
    });
    response.end(html);
    return;
  }

  // Every API route resolves and validates ?profile=<id>.
  // In hosted mode (HOSTED=1), every /api/* route except /api/auth/* requires a valid session
  // (unauthenticated GET /api/health returns a minimal { ok: true } for uptime checks),
  // and every resolved profile must belong to the session user.
  let profileId = DEFAULT_PROFILE_ID;
  let isCompany = false;
  /** Owner to put on a job this request adds by hand: only that profile sees it. Local mode shares with your own profiles. */
  let privateOwner: string | undefined;
  if (path.startsWith("/api/")) {
    if (isHosted()) {
      if (STATE_CHANGING_METHODS.has(method) && !isAllowedOrigin(request)) {
        sendJson(response, 403, { error: "cross-site request refused" });
        return;
      }
      if (await handleAuth(path, method, request, response)) return;

      const user = sessionUser(request.headers.cookie);
      if (!user) {
        if (path === "/api/health" && method === "GET") {
          sendJson(response, 200, { ok: true });
          return;
        }
        sendJson(response, 401, { error: "not signed in" });
        return;
      }
      if (await handleProfiles(url, method, request, response, { sendJson, readJsonBody, ownerUserId: user.id })) {
        return;
      }

      const requestedProfile = url.searchParams.get("profile")?.trim();
      if (!requestedProfile) {
        const first = firstProfileForOwner(user.id);
        if (!first) {
          sendJson(response, 404, { error: "unknown profile" });
          return;
        }
        profileId = first.id;
      } else {
        if (!userOwnsProfile(user.id, requestedProfile)) {
          sendJson(response, 404, { error: "unknown profile" });
          return;
        }
        profileId = requestedProfile;
      }
    } else {
      if (path === "/api/auth/me" && method === "GET") {
        sendJson(response, 200, { hosted: false });
        return;
      }
      profileId = resolveProfileId(url.searchParams.get("profile"));
      if (await handleProfiles(url, method, request, response, { sendJson, readJsonBody })) return;
    }

    isCompany = isCompanyProfile(profileId);
    privateOwner = isCompany || isHosted() ? profileId : undefined;
    if (isCompany) {
      const refusal = companyRouteRefusal(method, path);
      if (refusal) {
        sendJson(response, 403, { error: refusal });
        return;
      }
    }
    if (await handleMailboxes(path, method, request, response, profileId)) return;
  }

  if (path === "/api/health" && method === "GET") {
    if (isCompany) {
      const { company } = await readCompanyData(profileId);
      const mailbox = mail.companyMailboxStatus(company.mailboxId, process.env, profileId);
      const mailboxId = mailbox.ok && mailbox.id ? mailbox.id : undefined;
      const profileMailboxes = mailboxes.list(profileId);
      const matchedDb = mailboxId ? profileMailboxes.find((m) => m.accountId === mailboxId) : undefined;
      sendJson(response, 200, {
        profileId,
        profileType: "company",
        model: MODEL,
        claudeCredential: hasResolvableCredential(),
        profileGaps: [],
        mailboxId: company.mailboxId || "",
        mailboxFrom: mailbox.from ?? null,
        mailboxProblem: mailbox.ok ? null : (mailbox.problem ?? null),
        dailyLimit: mailboxId ? dailyLimit(process.env, mailboxId) : 0,
        sentToday: mailboxId ? await sentToday(mailboxId) : 0,
        smtp: mailbox.ok && mailbox.from ? `${mailbox.from} (mailbox ${mailbox.id})` : null,
        smtpAccounts:
          mailbox.ok && mailbox.id && mailbox.from
            ? [
                {
                  id: mailbox.id,
                  from: mailbox.from,
                  host: mailbox.host ?? "",
                  ...(matchedDb
                    ? { label: matchedDb.label, source: "db" as const, verifiedAt: matchedDb.verifiedAt }
                    : { source: "env" as const }),
                },
              ]
            : [],
        sendingArmed: Boolean(mailboxId && mail.sendingAllowed(process.env, mailboxId, profileId)),
        whatsappApi: false,
        defaultDelaySeconds: mail.sendDelaySeconds(),
        ollama: await ollama.status(),
        emailOnly: emailOnly(),
        draftFields: defaultFields(),
        secondsPerDraft: await secondsPerDraft(defaultFields(), profileId),
        secondsPerDraftMeasured: (await measuredSecondsPerDraft(profileId)) !== undefined,
        inbox: mailbox.ok && inbox.companyInboxAvailable(company.mailboxId, process.env, profileId),
        inboxLastScan: inbox.lastScan(profileId) ?? null,
        followUpAfterDays: followup.waitDays(),
        addressCooldownDays: batch.addressCooldownDays(),
      });
      return;
    }
    const profile = await loadProfile(profileId);
    const accounts = mailboxes.resolveMailboxes(profileId, process.env);
    const first = accounts[0];
    const smtp = first ? `${first.from} via ${first.host}` : undefined;
    const sendingArmed = accounts.some(
      (a) => !a.problem && mail.sendingAllowed(process.env, a.id, profileId),
    );
    sendJson(response, 200, {
      model: MODEL,
      claudeCredential: hasResolvableCredential(),
      profileGaps: profileGaps(profile),
      smtp: smtp ?? null,
      smtpAccounts: accounts,
      sendingArmed,
      whatsappApi: whatsapp.apiSendingAvailable(),
      defaultDelaySeconds: mail.sendDelaySeconds(),
      ollama: await ollama.status(),
      emailOnly: emailOnly(),
      draftFields: defaultFields(),
      secondsPerDraft: await secondsPerDraft(defaultFields(), profileId),
      // Whether that number came from a stopwatch or from token arithmetic. The UI says which, because
      // an estimate that has never been checked against this machine deserves to be read as a guess.
      secondsPerDraftMeasured: (await measuredSecondsPerDraft(profileId)) !== undefined,
      inbox: inbox.available(process.env, profileId),
      inboxLastScan: inbox.lastScan(profileId),
      followUpAfterDays: followup.waitDays(),
      addressCooldownDays: batch.addressCooldownDays(),
    });
    return;
  }

  if (path === "/api/ai/usage" && method === "GET") {
    const usage = ai.getAiUsage(profileId);
    sendJson(response, 200, {
      provider: usage.provider,
      used: usage.used,
      limit: usage.limit,
    });
    return;
  }

  if (path === "/api/jobs" && method === "GET") {
    const jobs = await store.load(profileId);
    const companyData = isCompany ? await readCompanyData(profileId) : undefined;
    /**
     * Scored and ordered, not merely gated.
     *
     * Person profiles score against the CV (shared/match.ts). Company profiles score
     * solely against company.json and facts.md (shared/company-match.ts), omitting
     * `fit` altogether when there is nothing to score against.
     */
    const fits: Awaited<ReturnType<typeof rankAll>> = isCompany ? new Map() : await rankAll(jobs, undefined, profileId);
    const applied = appliedBefore(jobs, (await sentlog.all(profileId)).map((e) => e.address));
    const drafts = await Promise.all(jobs.map((job) => readDraft(job.id, profileId)));
    const cvNow = isCompany ? undefined : await currentCv(profileId);
    const blocked = isCompany
      ? await Promise.all(
          jobs.map(async (job, index) => {
            const draft = drafts[index];
            if (!draft || !companyData) return undefined;
            const placeholder = findPlaceholder(draft.subject, draft.emailBody);
            if (placeholder) {
              return `Pitch contains an unfilled placeholder ${JSON.stringify(placeholder)}.`;
            }
            const issues = findCompanyUnsupportedClaims(
              [draft.subject, draft.emailBody].filter(Boolean).join("\n\n"),
              companyData.company,
              companyData.facts,
              job,
            );
            return issues.length > 0 ? formatCompanyClaimErrors(issues) : undefined;
          }),
        )
      : await Promise.all(
          jobs.map(async (job, index) => {
            const draft = drafts[index];
            if (!draft || job.status !== "DRAFTED" || !job.contactEmail) return undefined;
            return mail.prepare(job, draft, undefined, profileId).then(() => undefined, (error: Error) => error.message);
          }),
        );
    const unsettled = unsettledSends(profileId);
    const rows = jobs.map((job, index) => {
      const maybeSent = unsettledFor(job, unsettled);
      const fit = companyData
        ? matchCompanyLead(job, companyData.company, companyData.facts)
        : fits.get(job.id);
      const relevance = companyData
        ? (() => {
            const rel = classifyRelevance(job);
            return {
              ...rel,
              companyIndustries: matchCompanyIndustries(rel.industries, companyData.company.industries),
            };
          })()
        : undefined;
      return {
        ...withLinks(job),
        ...(fit ? { fit } : {}),
        ...(relevance ? { relevance } : {}),
        hasDraft: Boolean(drafts[index]),
        ...(cvNow && !job.sentAt && drafts[index] && cvChangedSince(drafts[index], cvNow) ? { cvChanged: true } : {}),
        blockedReason:
          maybeSent?.purpose === "application"
            ? `This may already have gone to ${maybeSent.address}. Open it and say whether it did.`
            : blocked[index],
        appliedBefore: applied.get(job.id),
        deadAddress: job.contactEmail && !job.sentAt ? knownDead(job.contactEmail) : undefined,
        stale: job.status === "NEW" && Date.now() - Date.parse(job.addedAt) > 60 * 86_400_000,
      };
    });
    sendJson(response, 200, {
      jobs: isCompany
        ? // Company profile: rank industry matches first, then higher match score.
          rankCompanyJobs(rows)
        : // Best fit first; unscored rows stay after scored ones and keep discovery order.
          rows.sort((a, b) => (b.fit?.score ?? -1) - (a.fit?.score ?? -1)),
    });
    return;
  }

  // Dashboard numbers.
  if (path === "/api/insights" && method === "GET") {
    const jobs = await store.load(profileId);
    const scores = isCompany
      ? new Map<string, number>()
      : new Map([...(await rankAll(jobs, undefined, profileId))].map(([id, fit]) => [id, fit.score]));
    sendJson(response, 200, insights(jobs, scores));
    return;
  }

  if (path === "/api/stats" && method === "GET") {
    const jobs = await store.load(profileId);
    const byStatus: Record<string, number> = {};
    for (const job of jobs) byStatus[job.status] = (byStatus[job.status] ?? 0) + 1;
    const drafted = await Promise.all(jobs.map((job) => readDraft(job.id, profileId)));
    sendJson(response, 200, {
      total: jobs.length,
      byStatus,
      // Same rule as the Jobs list: unapplied openings older than 60 days are hidden.
      withEmail: jobs.filter((job) => job.contactEmail && !(job.status === "NEW" && Date.now() - Date.parse(job.addedAt) > 60 * 86_400_000)).length,
      withPhone: jobs.filter((job) => job.contactPhone).length,
      withNeither: jobs.filter((job) => !job.contactEmail && !job.contactPhone).length,
      drafted: drafted.filter(Boolean).length,
      emailSent: jobs.filter((job) => job.sentAt).length,
      whatsappSent: jobs.filter((job) => job.whatsappSentAt).length,
      withErrors: jobs.filter((job) => job.lastError).length,
      likelyMismatch: isCompany ? 0 : [...(await assessAll(jobs, undefined, profileId)).values()].filter((f) => f.likelyMismatch).length,
      batches: (await batch.listBatches(profileId)).length,
    });
    return;
  }

  // Shared suppression list (applies globally; in hosted mode GET returns only this profile's entries).
  if (path === "/api/suppression" && method === "GET") {
    sendJson(response, 200, { entries: suppression.list(isHosted() ? profileId : undefined) });
    return;
  }

  if (path === "/api/suppression" && method === "POST") {
    const body = await readJsonBody(request);
    const address = typeof body.address === "string" ? body.address : "";
    const reason = typeof body.reason === "string" ? body.reason : undefined;
    try {
      const result = suppression.add({ address, reason, source: "manual", profileId });
      sendJson(response, result.added ? 201 : 200, result);
    } catch (error) {
      sendJson(response, 400, { error: (error as Error).message });
    }
    return;
  }

  // One confirmed follow-up or reply from the company mailbox.
  if (path === "/api/company/message" && method === "POST") {
    if (!isCompany) {
      sendJson(response, 403, { error: "Only company profiles use this route." });
      return;
    }
    const body = await readJsonBody(request);
    try {
      const result = await sendCompanyMessage({
        profileId,
        jobId: str(body.jobId) ?? "",
        kind: body.kind === "reply" ? "reply" : "followup",
        subject: str(body.subject) ?? "",
        body: str(body.body) ?? "",
        confirm: body.confirm === true,
      });
      sendJson(response, 200, result);
    } catch (error) {
      const status = error instanceof CompanyReplyError ? error.status : 400;
      sendJson(response, status, { error: (error as Error).message });
    }
    return;
  }

  // Company lead manual add (profile-owned, invisible to `me`).
  if (path === "/api/leads" && method === "POST") {
    const body = await readJsonBody(request);
    try {
      const result = await addCompanyLead(profileId, body);
      sendJson(response, result.merged ? 200 : 201, result);
    } catch (error) {
      if (error instanceof LeadError || error instanceof ProfileError) {
        sendJson(response, error.status, { error: error.message });
        return;
      }
      sendJson(response, 400, { error: (error as Error).message });
    }
    return;
  }

  // Company lead CSV import with preview before saving (dryRun by default).
  if (path === "/api/leads/import" && method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      const message = (error as Error).message;
      sendJson(response, /too large/i.test(message) ? 413 : 400, { error: message });
      return;
    }
    const csv = typeof body.csv === "string" ? body.csv : "";
    const defaultSource = typeof body.defaultSource === "string" ? body.defaultSource : undefined;
    const save = body.save === true || body.dryRun === false;
    try {
      const result = await importCompanyLeadsCsv(profileId, { csv, defaultSource, save });
      sendJson(response, 200, result);
    } catch (error) {
      if (error instanceof LeadError || error instanceof ProfileError) {
        sendJson(response, error.status, { error: error.message });
        return;
      }
      sendJson(response, 400, { error: (error as Error).message });
    }
    return;
  }

  // Manual entry.
  if (path === "/api/jobs" && method === "POST") {
    const body = await readJsonBody(request);
    if (isCompany) {
      try {
        const result = await addCompanyLead(profileId, {
          company: body.company,
          contactName: body.contactName,
          contactEmail: body.contactEmail,
          country: body.country ?? body.location,
          website: body.website ?? body.applyUrl,
          source: body.source,
          note: body.note ?? body.notes,
          raw: body.raw ?? body.postText ?? body.requirement,
        });
        sendJson(response, 200, { job: result.job, merged: result.merged, phoneWarning: null });
      } catch (error) {
        if (error instanceof LeadError || error instanceof ProfileError) {
          sendJson(response, error.status, { error: error.message });
          return;
        }
        sendJson(response, 400, { error: (error as Error).message });
      }
      return;
    }

    const company = typeof body.company === "string" ? body.company.trim() : "";
    const role = typeof body.role === "string" ? body.role.trim() : "";
    if (!company && !role) {
      sendJson(response, 400, { error: "a company or a role is required" });
      return;
    }

    const phoneRaw = typeof body.contactPhone === "string" ? body.contactPhone.trim() : "";
    const phone = phoneRaw ? findPhone(phoneRaw) : undefined;
    if (phoneRaw && !phone) {
      sendJson(response, 400, { error: `not a usable phone number: ${phoneRaw}` });
      return;
    }

    const existing = new Set((await store.load(profileId)).map((job) => job.id));
    // An owned job carries its owner in the id: another person may have added the same company and role.
    const baseId = `${privateOwner ? `${privateOwner}-` : ""}${jobId(company, role || "role")}`.slice(0, 110);
    let id = baseId;
    for (let n = 2; existing.has(id); n++) id = `${baseId}-${n}`;

    const record: JobRecord = {
      id,
      kind: isJobKind(body.kind) && body.kind !== "lead" ? body.kind : "job",
      ...(privateOwner ? { ownerProfileId: privateOwner } : {}),
      company,
      role: role || "Unspecified Role",
      contactEmail: str(body.contactEmail),
      contactPhone: phone?.e164,
      contactName: str(body.contactName),
      applyUrl: str(body.applyUrl),
      location: str(body.location),
      notes: str(body.notes),
      source: "manual",
      status: "NEW",
      addedAt: new Date().toISOString(),
    };
    await store.upsertMany([record], { evenIfDeleted: true }, profileId);
    sendJson(response, 200, { job: record, phoneWarning: phone?.suspicious ?? null });
    return;
  }

  // Template editing.
  if (path === "/api/templates" && method === "GET") {
    sendJson(response, 200, { templates: await readTemplates() });
    return;
  }
  if (path === "/api/templates" && method === "PUT") {
    if (isHosted()) {
      sendJson(response, 403, { error: "Shared templates cannot be edited in hosted mode." });
      return;
    }
    const body = await readJsonBody(request);
    const key = typeof body.key === "string" ? body.key : "";
    if (!isTemplateKey(key)) {
      sendJson(response, 400, { error: `unknown template "${key}"` });
      return;
    }
    if (typeof body.content !== "string") {
      sendJson(response, 400, { error: "content must be a string" });
      return;
    }
    await writeTemplate(key, body.content);
    sendJson(response, 200, { templates: await readTemplates() });
    return;
  }

  // Render an unsaved template against a real job, so the editor can show what
  // the wording actually produces before it is committed to 50 letters.
  if (path === "/api/templates/preview" && method === "POST") {
    const body = await readJsonBody(request);
    if (typeof body.content !== "string") {
      sendJson(response, 400, { error: "content must be a string" });
      return;
    }
    const sample = await sampleJob(typeof body.jobId === "string" ? body.jobId : undefined, profileId);
    if (!sample) {
      sendJson(response, 400, { error: "no jobs loaded to preview against — add data first" });
      return;
    }
    try {
      const rendered = await renderTemplate(body.content, sample, profileId);
      const values = await templateValues(sample, undefined, profileId);
      sendJson(response, 200, {
        rendered,
        words: rendered.trim() ? rendered.trim().split(/\s+/).length : 0,
        job: { id: sample.id, role: sample.role, company: sample.company },
        // The reference panel shows each variable's real value for this job.
        variables: TEMPLATE_VARIABLES.map((name) => ({ name, value: values[name] ?? "" })),
      });
    } catch (error) {
      sendJson(response, 500, { error: (error as Error).message });
    }
    return;
  }

  // Write a template with the local model. Returns a candidate for review; it is
  // never saved here, because a bad template would go out fifty times.
  if (path === "/api/templates/generate" && method === "POST") {
    const body = await readJsonBody(request);
    const key = typeof body.key === "string" ? body.key : "";
    if (!isTemplateKey(key)) {
      sendJson(response, 400, { error: `unknown template "${key}"` });
      return;
    }
    if (!canGenerate(key)) {
      sendJson(response, 400, {
        error:
          `"${key}" is edited by hand: its section headers decide which snippet matches which ` +
          `role, so regenerating it would silently change the matching`,
      });
      return;
    }
    const useHosted = ai.hasConfiguredHostedProvider();
    if (!useHosted) {
      const status = await ollama.status();
      if (!status.reachable || !status.modelPresent) {
        sendJson(response, 503, {
          error: `Ollama is not ready — ${status.reachable ? `run: ollama pull ${status.model}` : `start it with: ollama serve`}`,
        });
        return;
      }
    }
    const sample = await sampleJob(typeof body.jobId === "string" ? body.jobId : undefined, profileId);
    if (!sample) {
      sendJson(response, 400, { error: "no jobs loaded to check the template against" });
      return;
    }
    try {
      const current = (await readTemplates()).find((entry) => entry.key === key)?.content ?? "";
      sendJson(response, 200, await generateTemplate(key, sample, current, profileId));
    } catch (error) {
      if (error instanceof AiQuotaError) {
        sendJson(response, 429, { error: error.message });
        return;
      }
      sendJson(response, 502, { error: (error as Error).message });
    }
    return;
  }

  // Every job source behind one call: which exist, and a fetch that previews then
  // saves through the same path a pasted list uses.
  if (path === "/api/sources" && method === "GET") {
    sendJson(response, 200, {
      sources: registry.SOURCES.map((source) => ({
        key: source.key,
        label: source.label,
        description: source.description,
        carriesEmail: source.carriesEmail,
        needsKey: source.needsKey === true,
        readsMailbox: source.readsMailbox === true,
        freshDays: source.freshDays,
      })),
      employers: (await loadEmployers()).employers.length,
    });
    return;
  }

  /**
   * Roles the browser extension captured from a page the user was looking at.
   *
   * This is the one route something outside the UI posts to, so it is the one that
   * has to hold up against a hostile caller. Three things keep it shut to web pages:
   *
   *  - No CORS headers are sent and OPTIONS is never answered, so a preflight fails.
   *  - application/json is required, which forces that preflight — a page cannot
   *    reach it with a "simple" request the way it could with text/plain.
   *  - An Origin that is a website is refused outright. The extension's service
   *    worker sends either no Origin or a chrome-extension:// one; only those pass.
   *
   * Without the content-type requirement, any site the user had open could POST
   * fabricated listings into their tracker.
   */
  /**
   * The standing answers, as a form.
   *
   * Read and write live here rather than under /api/profile because they are the only
   * part of the profile the UI may change — the CV is the user's own document and this
   * app has no business rewriting it.
   */
  /**
   * Reads the Indeed and LinkedIn alert emails and keeps only the listings.
   *
   * POST rather than GET because it is an action with a real-world effect — it opens
   * mail — and must never be something a page can trigger by being loaded, prefetched
   * or refreshed.
   */
  if (path === "/api/sources/alerts" && method === "POST") {
    const body = await readJsonBody(request);
    // The client has to say so explicitly. Guarding the one route in this app that
    // opens a message body behind a flag the caller must set means it cannot happen
    // as a side effect of anything else.
    if (body.consent !== true) {
      sendJson(response, 400, {
        error:
          "this reads the body of Indeed and LinkedIn alert emails, so it needs consent: true. " +
          "No other sender is opened, and only the job listings are kept.",
      });
      return;
    }
    try {
      const result = await alerts.scanAlerts({
        sinceDays: typeof body.sinceDays === "number" ? body.sinceDays : undefined,
        limit: typeof body.limit === "number" ? body.limit : undefined,
        profileId,
      });
      sendJson(response, 200, result);
    } catch (error) {
      sendJson(response, 502, { error: (error as Error).message });
    }
    return;
  }

  if (path === "/api/sources/alerts" && method === "GET") {
    sendJson(response, 200, await alerts.alertStatus(profileId));
    return;
  }

  if (path === "/api/sources/alerts" && method === "DELETE") {
    sendJson(response, 200, { removed: await alerts.clearAlerts(profileId), ...(await alerts.alertStatus(profileId)) });
    return;
  }

  // LinkedIn through your own session: status, search, invites, messages. See src/linkedin/.
  if (await handleLinkedIn(path, method, request, response, { sendJson, readJsonBody })) return;
  if (await handleOutreach(url, method, request, response, { sendJson, readJsonBody, profileId })) return;

  /**
   * The CV, uploaded from the UI.
   *
   * Everything in this app is downstream of this file, so it is also the one gate worth
   * enforcing: with no CV, drafting and sending refuse below rather than producing generic
   * letters that go to real employers under the user's name.
   */
  /**
   * What resume is in play, for the Setup screen and the drafting gate.
   *
   * The POST and PUT that used to sit here wrote `profile/cv.md` directly, which the resume library
   * does not know about: uploading through them produced a CV that drafting would quote while the
   * header said "no resume". Adding a resume goes through /api/resumes now, which is the only path
   * that keeps the index and the files agreeing.
   */
  if (path === "/api/cv" && method === "GET") {
    sendJson(response, 200, await cvStatus(profileId));
    return;
  }

  /**
   * The resume library.
   *
   * Uploading does not switch which resume letters are written from — adding to a library and
   * choosing from it are different decisions, and conflating them would silently re-ground every
   * future letter on whatever was uploaded last.
   */
  if (path === "/api/resumes" && method === "GET") {
    sendJson(response, 200, { ...(await listResumes(profileId)), status: await cvStatus(profileId) });
    return;
  }

  if (path === "/api/resumes" && method === "POST") {
    const filename = str(url.searchParams.get("filename")) ?? "cv";
    const label = str(url.searchParams.get("label"));
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += (chunk as Buffer).length;
        // Checked as it arrives: the point of a limit is not to buffer past it.
        if (size > 9 * 1024 * 1024) {
          request.destroy();
          throw new CvError("that file is too large — the limit is 8 MB");
        }
        chunks.push(Buffer.from(chunk as Buffer));
      }
      const { entry, parsed, library } = await addResume(filename, Buffer.concat(chunks), label, profileId);
      /**
       * The resume is read for its contact details too, not just its text.
       *
       * Only blanks are filled — see fillSenderGaps. `filled` says what it took, so the screen can
       * report it instead of leaving the user to spot that four fields changed on another tab.
       */
      const { filled } = await fillSenderGaps(parsed.contact, profileId);
      sendJson(response, 200, {
        entry,
        notes: parsed.notes,
        facts: parsed.facts,
        contact: parsed.contact,
        filled,
        ...library,
        status: await cvStatus(profileId),
      });
    } catch (error) {
      sendJson(response, error instanceof CvError ? 400 : 500, { error: (error as Error).message });
    }
    return;
  }

  const resumeMatch = /^\/api\/resumes\/([^/]+)(\/activate|\/text|\/details)?$/.exec(path);
  if (resumeMatch) {
    const id = decodeURIComponent(resumeMatch[1]!);
    const action = resumeMatch[2];
    try {
      if (action === "/activate" && method === "POST") {
        sendJson(response, 200, { ...(await setActive(id, profileId)), status: await cvStatus(profileId) });
        return;
      }
      // Any resume's text, so two can be compared before one is chosen.
      if (action === "/text" && method === "GET") {
        sendJson(response, 200, await resumeText(id, profileId));
        return;
      }
      // What was read from this resume, with the person's corrections. Matching and the claim check use it.
      if (action === "/details" && method === "GET") {
        sendJson(response, 200, await cvDetails(id, profileId));
        return;
      }
      if (action === "/details" && method === "PUT") {
        sendJson(response, 200, await saveCvEdits(id, await readJsonBody(request), profileId));
        return;
      }
      if (!action && method === "PATCH") {
        const body = await readJsonBody(request);
        const label = typeof body.label === "string" ? body.label : "";
        sendJson(response, 200, { ...(await renameResume(id, label, profileId)), status: await cvStatus(profileId) });
        return;
      }
      if (!action && method === "DELETE") {
        sendJson(response, 200, { ...(await removeResume(id, profileId)), status: await cvStatus(profileId) });
        return;
      }
    } catch (error) {
      sendJson(response, error instanceof CvError ? 400 : 500, { error: (error as Error).message });
      /**
       * The request is answered, so nothing below may run.
       *
       * Without this the handler carried on to the remaining routes and tried to answer a second
       * time — "Cannot write headers after they are sent to the client" on every failed rename.
       */
      return;
    }
  }

  /**
   * Who the letters are from.
   *
   * Every application is signed with this and sent from that address, and until this existed the only
   * way to set it was to hand-write profile/sender.json — so a fresh install produced unsigned letters
   * with no way to discover why from inside the app.
   */
  if (path === "/api/sender" && method === "GET") {
    sendJson(response, 200, (await loadProfile(profileId)).sender);
    return;
  }

  if (path === "/api/sender" && method === "PUT") {
    const body = await readJsonBody(request);
    const text = (value: unknown, max = 120): string =>
      typeof value === "string" ? value.trim().slice(0, max) : "";

    const links: Record<string, string> = {};
    if (typeof body.links === "object" && body.links !== null && !Array.isArray(body.links)) {
      for (const [name, href] of Object.entries(body.links as Record<string, unknown>)) {
        const label = text(name, 40);
        const target = text(href, 300);
        if (label && target) links[label] = target;
      }
    }

    const sender = {
      name: text(body.name),
      email: text(body.email),
      phone: text(body.phone, 40),
      location: text(body.location),
      links,
    };
    if (!sender.name || !sender.email) {
      sendJson(response, 400, {
        error: "a name and an email are required — they sign the letter and receive the reply",
      });
      return;
    }
    await writeSender(sender, profileId);
    sendJson(response, 200, sender);
    return;
  }

  if (path === "/api/answers" && method === "GET") {
    sendJson(response, 200, await answers.readAnswers(profileId));
    return;
  }

  if (path === "/api/answers" && method === "PUT") {
    const body = await readJsonBody(request);
    const values = body.values;
    if (typeof values !== "object" || values === null || Array.isArray(values)) {
      sendJson(response, 400, { error: "values must be an object of field key to answer" });
      return;
    }
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
      // Only the known fields, and only strings. An unknown key would otherwise be
      // written as a label and start licensing topics nobody chose.
      if (!answers.ANSWER_FIELDS.some((f) => f.key === key)) continue;
      if (typeof value === "string") clean[key] = value;
    }
    const saved = await answers.writeAnswers(clean, profileId);
    // The profile is cached on the newest mtime in profile/, so the next draft picks
    // this up without a restart.
    sendJson(response, 200, saved);
    return;
  }

  if (path === "/api/sources/import" && method === "POST") {
    const origin = request.headers.origin;
    if (typeof origin === "string" && /^https?:\/\//i.test(origin)) {
      sendJson(response, 403, {
        error: "this route is for the browser extension, not for web pages",
      });
      return;
    }
    const contentType = request.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().includes("application/json")) {
      sendJson(response, 415, { error: "content-type must be application/json" });
      return;
    }

    const body = await readJsonBody(request);
    if (!imported.isPortal(body.portal)) {
      sendJson(response, 400, {
        error: `portal must be one of: ${imported.PORTALS.join(", ")}`,
      });
      return;
    }
    try {
      const outcome = await imported.importListings(body.portal, body.rows, profileId);
      sendJson(response, 200, outcome);
    } catch (error) {
      sendJson(response, 400, { error: (error as Error).message });
    }
    return;
  }

  if (path === "/api/sources/import" && method === "GET") {
    sendJson(response, 200, await imported.importStatus(profileId));
    return;
  }

  if (path === "/api/sources/import" && method === "DELETE") {
    const portal = str(url.searchParams.get("portal"));
    const removed = await imported.clearImported(
      imported.isPortal(portal) ? portal : undefined,
      profileId,
    );
    sendJson(response, 200, { removed, ...(await imported.importStatus(profileId)) });
    return;
  }

  if (path === "/api/sources/fetch" && method === "POST") {
    const body = await readJsonBody(request);
    const keys = Array.isArray(body.keys)
      ? body.keys.filter((v): v is string => typeof v === "string")
      : [];
    try {
      const cv = isCompany ? undefined : (await loadProfile(profileId)).cv || undefined;
      const result = await registry.fetchSources(keys, {
        cv,
        emailOnly: body.emailOnly === true,
        remoteOnly: body.remoteOnly === true,
        match: typeof body.match === "string" ? body.match : undefined,
        freshOnly: body.freshOnly !== false,
        limit: typeof body.limit === "number" ? body.limit : 300,
        // Must be sent deliberately; a source that reads mail is skipped without it.
        consent: body.consent === true,
        profileId,
      });

      // Clearly off-field roles are never saved; report how many were skipped.
      const { savable, skippedOffField } = registry.partitionRelevantListings(result.listings, {
        includeCvMismatch: body.includeUnrelated === true,
      });
      const tagged = savable.map((l) => {
        const notes = [l.remote ? "remote" : "", `via ${l.sourceName}: ${l.sourceUrl}`]
          .filter(Boolean)
          .join("; ");
        return {
          listing: l,
          notes,
          kind: inferJobKind({ role: l.role, notes, text: l.excerpt }),
        };
      });
      const companySavable = tagged;

      if (body.save !== true) {
        sendJson(response, 200, {
          ...result,
          skippedOffField,
          listings: result.listings.map((l) => ({
            ...l,
            kind: inferJobKind({ role: l.role, text: l.excerpt }),
          })),
          savable: companySavable.length,
          saved: null,
        });
        return;
      }
      // A public listing joins the shared pool. One from this person's mailbox or browser stays theirs when hosted.
      const ownerOf = (sourceKey: string) =>
        isCompany || store.isPersonalSource(sourceKey) ? privateOwner : undefined;
      const records: JobRecord[] = companySavable.map(({ listing: l, notes, kind }) => ({
        id: ownerOf(l.sourceKey) ? `${profileId}-${l.id}`.slice(0, 110) : l.id,
        kind,
        ...(ownerOf(l.sourceKey) ? { ownerProfileId: profileId } : {}),
        company: l.company,
        role: l.role,
        contactEmail: l.contactEmail,
        location: l.location,
        applyUrl: l.applyUrl,
        sourceUrl: l.sourceUrl,
        notes,
        raw: (l.excerpt || l.role).slice(0, SAVED_TEXT_LIMIT),
        source: l.sourceKey,
        status: "NEW",
        addedAt: new Date().toISOString(),
      }));
      const saved = await store.upsertMany(records, {}, profileId);
      if (saved.added > 0) enrichInBackground();
      sendJson(response, 200, { ...result, skippedOffField, savable: companySavable.length, saved });
    } catch (error) {
      sendJson(response, 502, { error: (error as Error).message });
    }
    return;
  }

  if (path === "/api/autofetch" && method === "GET") {
    sendJson(response, 200, getAutoFetchState());
    return;
  }

  if (path === "/api/autofetch/trigger" && method === "POST") {
    if (isHosted()) {
      sendJson(response, 403, { error: "Auto-fetch runs centrally on the hosted schedule." });
      return;
    }
    try {
      const result = await runAutoFetch();
      sendJson(response, 200, { success: true, ...result, state: getAutoFetchState() });
    } catch (error) {
      sendJson(response, 400, { error: (error as Error).message, state: getAutoFetchState() });
    }
    return;
  }

  if (path === "/api/autofetch/config" && method === "POST") {
    if (isHosted()) {
      sendJson(response, 403, { error: "Auto-fetch settings are managed by the server in hosted mode." });
      return;
    }
    const body = await readJsonBody(request);
    const updated = updateAutoFetchConfig(body);
    sendJson(response, 200, updated);
    return;
  }

  // Where you can work: the match score checks every job against this.
  if (path === "/api/preferences" && method === "GET") {
    sendJson(response, 200, await loadPreferences(profileId));
    return;
  }

  if (path === "/api/preferences" && method === "PUT") {
    const body = await readJsonBody(request);
    const saved = await savePreferences(body, profileId);
    if (!isHosted() && saved.fetchAt) updateAutoFetchConfig({ fetchAt: saved.fetchAt });
    sendJson(response, 200, saved);
    return;
  }

  if (path === "/api/autopilot" && method === "GET") {
    sendJson(response, 200, await autopilot.getAutopilotState(profileId));
    return;
  }

  if (path === "/api/autopilot/trigger" && method === "POST") {
    try {
      const result = await autopilot.runAutopilotCycle(profileId);
      sendJson(response, 200, { success: true, ...result });
    } catch (error) {
      sendJson(response, 400, { error: (error as Error).message, state: await autopilot.getAutopilotState(profileId) });
    }
    return;
  }

  if (path === "/api/autopilot/config" && method === "POST") {
    const body = await readJsonBody(request);
    const updated = await autopilot.updateAutopilotConfig(body, profileId);
    sendJson(response, 200, updated);
    return;
  }

  if (path === "/api/ollama/test" && method === "POST") {
    const body = await readJsonBody(request);
    const prompt = typeof body.prompt === "string" ? body.prompt : "Hello";
    try {
      const activeProvider = ai.resolveProvider();
      if (activeProvider === "ollama" && !ai.hasConfiguredHostedProvider()) {
        const s = await ollama.status();
        if (!s.reachable) {
          sendJson(response, 200, {
            success: false,
            error: `Ollama is offline or unreachable at ${s.host}. Start it with 'ollama serve'.`,
            status: s,
          });
          return;
        }
      }
      const res = await ai.generateTextWithMeta({
        prompt,
        profileId,
        timeoutMs: 60_000,
      });
      sendJson(response, 200, {
        success: true,
        content: res.text || "No response received",
        model: res.model,
        provider: res.provider,
      });
    } catch (error) {
      if (error instanceof AiQuotaError) {
        sendJson(response, 429, { success: false, error: error.message });
        return;
      }
      sendJson(response, 502, { success: false, error: (error as Error).message });
    }
    return;
  }

  // Openings from Hacker News's monthly hiring thread — free, global, no key, and
  // the only such source that carries a contact address. Preview then save, like
  // every other way data gets in.
  if (path === "/api/sources/hn" && method === "POST") {
    const body = await readJsonBody(request);
    try {
      const result = await hn.fetchOpenings({
        emailOnly: body.emailOnly !== false,
        remoteOnly: body.remoteOnly === true,
        match: typeof body.match === "string" ? body.match : undefined,
      });
      const relevantOpenings = result.openings.filter(
        (opening) => classifyRelevance({ role: opening.role, company: opening.company, raw: opening.raw, excerpt: opening.excerpt }).relevant,
      );
      const skippedOffField = result.openings.length - relevantOpenings.length;
      if (body.save !== true) {
        sendJson(response, 200, { ...result, openings: relevantOpenings, skippedOffField, saved: null });
        return;
      }
      // Strip the preview-only fields before they reach the store.
      const taggedRecords: JobRecord[] = relevantOpenings.map(({ remote, excerpt, hnUrl, ...rest }) => {
        const notes = [rest.notes, `via HN: ${hnUrl}`].filter(Boolean).join("; ");
        const kind = inferJobKind({ role: rest.role, notes, text: excerpt });
        return {
          ...(rest as JobRecord),
          id: isCompany ? `${profileId}-${rest.id}`.slice(0, 110) : rest.id!,
          kind,
          ...(isCompany ? { ownerProfileId: profileId } : {}),
          raw: rest.raw || excerpt,
          sourceUrl: hnUrl,
          notes,
        };
      });
      const records = taggedRecords;
      const saved = await store.upsertMany(records, {}, profileId);
      sendJson(response, 200, { ...result, openings: relevantOpenings, skippedOffField, saved });
    } catch (error) {
      const status = error instanceof hn.SourceError ? 502 : 500;
      sendJson(response, status, { error: (error as Error).message });
    }
    return;
  }

  // What happened to the applications. Reads envelopes only — see inbox.ts.
  if (path === "/api/inbox/scan" && method === "POST") {
    const body = await readJsonBody(request);
    try {
      const result = await inbox.scan({
        sinceDays: typeof body.sinceDays === "number" ? body.sinceDays : undefined,
        profileId,
      });
      sendJson(response, 200, result);
    } catch (error) {
      const status = error instanceof inbox.InboxError ? 400 : 500;
      sendJson(response, status, { error: (error as Error).message });
    }
    return;
  }

  // One message body, fetched only because the user asked to read or answer that message.
  if (path === "/api/inbox/message" && method === "POST") {
    const body = await readJsonBody(request);
    const uid = Number(body.uid);
    if (!Number.isInteger(uid) || uid <= 0) {
      sendJson(response, 400, { error: "a message uid is required" });
      return;
    }
    try {
      const result = await inbox.fetchMessageBody(uid, str(body.folder), profileId, {
        jobId: str(body.jobId),
      });
      sendJson(response, 200, result);
    } catch (error) {
      const status = error instanceof inbox.InboxError ? error.status : 400;
      sendJson(response, status, { error: (error as Error).message });
    }
    return;
  }

  // Both sides of one conversation, for the chat view (job or sent outreach contact).
  if (path === "/api/inbox/thread" && method === "POST") {
    const body = await readJsonBody(request);
    try {
      sendJson(response, 200, await inbox.resolveThreadRequest(body, profileId));
    } catch (error) {
      const status = error instanceof inbox.InboxError ? error.status : 502;
      sendJson(response, status, { error: (error as Error).message });
    }
    return;
  }

  if (path === "/api/inbox/draft" && method === "POST") {
    const body = await readJsonBody(request);
    try {
      const result = await draftFromInstruction(
        {
          jobId: str(body.jobId) ?? "",
          instruction: str(body.instruction) ?? "",
          incoming: str(body.incoming) ?? "",
          currentDraft: str(body.currentDraft),
          history: Array.isArray(body.history) ? (body.history as ChatTurn[]) : [],
          mode: body.mode === "rephrase" ? "rephrase" : "reply",
        },
        profileId,
      );
      sendJson(response, 200, result);
    } catch (error) {
      if (error instanceof AiQuotaError) {
        sendJson(response, 429, { error: error.message });
        return;
      }
      const status = error instanceof ReplyDraftError ? error.status : 502;
      sendJson(response, status, { error: (error as Error).message });
    }
    return;
  }

  if (path === "/api/inbox/reply" && method === "POST") {
    const body = await readJsonBody(request);
    try {
      const result = await sendPersonalReply({
        jobId: str(body.jobId) ?? "",
        subject: str(body.subject) ?? "",
        body: str(body.body) ?? "",
        confirm: body.confirm === true,
        profileId,
      });
      sendJson(response, 200, result);
    } catch (error) {
      const status = error instanceof ReplyError ? error.status : 400;
      sendJson(response, status, { error: (error as Error).message });
    }
    return;
  }

  // A drafted answer to a recruiter's question, from profile/answers.md.
  if (path === "/api/reply/draft" && method === "POST") {
    const body = await readJsonBody(request);
    const jobId = typeof body.jobId === "string" ? body.jobId : "";
    const question = typeof body.question === "string" ? body.question : "";
    const job = await store.get(jobId, profileId);
    if (!job) {
      sendJson(response, 404, { error: `no job with id "${jobId}"` });
      return;
    }
    const suppressed = suppression.blockReason(job.contactEmail);
    if (suppressed) {
      sendJson(response, 409, { error: suppressed });
      return;
    }
    try {
      sendJson(response, 200, await draftReply(job, question, profileId));
    } catch (error) {
      if (error instanceof AiQuotaError) {
        sendJson(response, 429, { error: error.message });
        return;
      }
      sendJson(response, 502, { error: (error as Error).message });
    }
    return;
  }

  // Applications that have gone quiet.
  if (path === "/api/followups" && method === "GET") {
    const due = isCompany
      ? await companyFollowUpsDue(profileId)
      : await followup.candidates(Date.now(), profileId);
    const first = isCompany ? due[0]?.job : undefined;
    sendJson(response, 200, {
      waitDays: followup.waitDays(),
      due: due.map(({ job, daysWaiting }) => ({
        id: job.id,
        role: isCompany ? [job.company, job.role].filter(Boolean).join(" · ") : job.role,
        address: job.contactEmail,
        daysWaiting,
      })),
      ...(first ? { preview: companyFollowUpText(first, (await readCompanyData(profileId)).company.name) } : {}),
      next: (await followup.nextDue(Date.now(), profileId)) ?? null,
    });
    return;
  }

  if (path === "/api/followups/send" && method === "POST") {
    const body = await readJsonBody(request);
    try {
      const started = await batch.startFollowUpBatch({
        dryRun: body.dryRun !== false,
        confirm: body.confirm === true,
        account: str(body.account),
        profileId,
        delaySeconds:
          typeof body.delaySeconds === "number" && body.delaySeconds >= 0 ? body.delaySeconds : undefined,
      });
      sendJson(response, 200, { batch: started, summary: batch.summarize(started) });
    } catch (error) {
      sendBatchError(response, error, profileId);
    }
    return;
  }

  // Batch sending.
  if (path === "/api/send" && method === "POST") {
    const body = await readJsonBody(request);
    const targets = Array.isArray(body.targets) ? body.targets : [];

    if (isCompany) {
      const cleaned = targets.flatMap((entry: unknown) => {
        if (typeof entry !== "object" || entry === null) return [];
        const { jobId: id, channels, previewHash } = entry as {
          jobId?: unknown;
          channels?: unknown;
          previewHash?: unknown;
        };
        if (typeof id !== "string" || !id.trim()) return [];
        if (Array.isArray(channels) && !channels.includes("email")) return [];
        const hash = str(previewHash);
        return [{ jobId: id, ...(hash ? { previewHash: hash } : {}) }];
      });

      try {
        const started = await batch.startCompanySendBatch({
          profileId,
          targets: cleaned,
          dryRun: body.dryRun !== false,
          confirm: body.confirm === true,
          delaySeconds:
            typeof body.delaySeconds === "number" && body.delaySeconds >= 0
              ? body.delaySeconds
              : undefined,
          oneEmailPerAddress: body.oneEmailPerAddress !== false,
        });
        sendJson(response, 200, { batch: started, summary: batch.summarize(started) });
      } catch (error) {
        sendBatchError(response, error, profileId);
      }
      return;
    }

    const cleaned = targets.flatMap((entry: unknown) => {
      if (typeof entry !== "object" || entry === null) return [];
      const { jobId: id, channels, previewHash } = entry as {
        jobId?: unknown;
        channels?: unknown;
        previewHash?: unknown;
      };
      if (typeof id !== "string" || !Array.isArray(channels)) return [];
      const valid = channels.filter(
        (c): c is "email" | "whatsapp" => c === "email" || c === "whatsapp",
      );
      const hash = str(previewHash);
      return valid.length > 0
        ? [{ jobId: id, channels: valid, ...(hash ? { previewHash: hash } : {}) }]
        : [];
    });

    try {
      const started = await batch.startSendBatch({
        targets: cleaned,
        dryRun: body.dryRun !== false,
        profileId,
        account: str(body.account),
        delaySeconds:
          typeof body.delaySeconds === "number" && body.delaySeconds >= 0
            ? body.delaySeconds
            : undefined,
        oneEmailPerAddress: body.oneEmailPerAddress !== false,
        allowMismatch: Array.isArray(body.allowMismatch)
          ? body.allowMismatch.filter((v): v is string => typeof v === "string")
          : undefined,
      });
      sendJson(response, 200, { batch: started, summary: batch.summarize(started) });
    } catch (error) {
      sendBatchError(response, error, profileId);
    }
    return;
  }

  // Batch drafting — the slow operation, so it gets the same progress stream.
  if (path === "/api/draft" && method === "POST") {
    const body = await readJsonBody(request);
    const ids = Array.isArray(body.jobIds) ? body.jobIds.filter((v): v is string => typeof v === "string") : [];
    const fields = isCompany
      ? undefined
      : Array.isArray(body.fields)
        ? body.fields.filter((f): f is DraftField => f === "email" || f === "whatsapp" || f === "cover")
        : undefined;
    try {
      const started = await batch.startDraftBatch({
        jobIds: ids,
        fields: fields && fields.length > 0 ? fields : undefined,
        force: body.force === true,
        scope: !isCompany && body.scope === "sendable" ? "sendable" : "all",
        profileId,
      });
      sendJson(response, 200, { batch: started, summary: batch.summarize(started) });
    } catch (error) {
      sendBatchError(response, error, profileId);
    }
    return;
  }

  // How many emails a selection would actually send, after per-address dedupe.
  // The UI shows this before the run so the held-back ones are no surprise.
  if (path === "/api/send/preflight" && method === "POST") {
    const body = await readJsonBody(request);
    const ids = Array.isArray(body.jobIds) ? body.jobIds.filter((v): v is string => typeof v === "string") : [];
    const jobs = (await store.load(profileId)).filter((job) => ids.includes(job.id) && job.contactEmail);
    const groups = new Map<string, string[]>();
    for (const job of jobs) {
      const key = job.contactEmail!.trim().toLowerCase();
      groups.set(key, [...(groups.get(key) ?? []), job.role]);
    }
    const shared = [...groups.entries()]
      .filter(([, roles]) => roles.length > 1)
      .map(([address, roles]) => ({ address, roles }));
    // Two more ways a selection wastes a run: rows with nothing to send, and rows
    // already applied to. Both are cheap to detect here and expensive to discover
    // halfway through a real send.
    const drafted = await Promise.all(jobs.map(async (job) => Boolean(await readDraft(job.id, profileId))));
    const noDraft = jobs.filter((_, index) => !drafted[index]).map((job) => job.role);
    const alreadySent = jobs
      .filter((job) => job.status === "SENT" || job.status === "REPLIED")
      .map((job) => job.role);
    sendJson(response, 200, {
      selected: jobs.length,
      addresses: groups.size,
      wouldSend: groups.size,
      heldBack: jobs.length - groups.size,
      shared,
      noDraft,
      alreadySent,
    });
    return;
  }

  if (path === "/api/batches" && method === "GET") {
    const batches = await batch.listBatches(profileId);
    sendJson(response, 200, {
      batches: batches.map((entry) => ({ ...entry, summary: batch.summarize(entry) })),
    });
    return;
  }

  const batchMatch = /^\/api\/batches\/([^/]+)(\/stream|\/cancel)?$/.exec(path);
  if (batchMatch) {
    const id = decodeURIComponent(batchMatch[1]!);
    const action = batchMatch[2];

    if (action === "/stream" && method === "GET") {
      streamBatch(id, response, profileId);
      return;
    }
    if (action === "/cancel" && method === "POST") {
      const found =
        batch.getBatchForProfile(id, profileId) ??
        (await batch.listBatches(profileId)).find((b) => b.id === id);
      if (!found) {
        sendJson(response, 404, { error: `no batch "${id}"` });
        return;
      }
      sendJson(response, 200, { cancelled: batch.cancel(id, profileId) });
      return;
    }
    if (!action && method === "GET") {
      const found =
        batch.getBatchForProfile(id, profileId) ??
        (await batch.listBatches(profileId)).find((b) => b.id === id);
      if (!found) {
        sendJson(response, 404, { error: `no batch "${id}"` });
        return;
      }
      sendJson(response, 200, { batch: found, summary: batch.summarize(found) });
      return;
    }
  }

  // Paste a job list straight from the browser.
  if (path === "/api/ingest" && method === "POST") {
    const body = await readJsonBody(request);
    const text = typeof body.text === "string" ? body.text : "";
    if (!text.trim()) {
      sendJson(response, 400, { error: "nothing pasted" });
      return;
    }
    const source = typeof body.source === "string" && body.source ? body.source : "pasted-list";
    const { records, warnings, layout } = parseJobList(text, source, {
      format: body.format === "csv" ? "csv" : "auto",
    });

    const tagged = isCompany
      ? records.map((record) => ({
          ...record,
          id: `lead-${profileId}-${record.id}`.slice(0, 110),
          kind: "lead" as const,
          ownerProfileId: profileId,
        }))
      : privateOwner
        ? records.map((record) => ({
            ...record,
            id: `${profileId}-${record.id}`.slice(0, 110),
            ownerProfileId: profileId,
          }))
        : records;

    if (body.dryRun !== false) {
      sendJson(response, 200, { dryRun: true, layout, warnings, records: tagged });
      return;
    }
    const { added, updated } = await store.upsertMany(tagged, {}, profileId);
    sendJson(response, 200 , { dryRun: false, layout, warnings, records: tagged, added, updated });
    return;
  }

  // Delete several jobs at once. Deleted jobs are remembered, so the daily fetch does not re-add them.
  if (path === "/api/jobs/delete" && method === "POST") {
    const body = await readJsonBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === "string") : [];
    if (!ids.length) {
      sendJson(response, 400, { error: "ids must be a non-empty list of job ids" });
      return;
    }
    if (ids.length > 5000) {
      sendJson(response, 400, { error: "at most 5000 jobs at a time" });
      return;
    }
    sendJson(response, 200, { removed: await store.remove(ids, {}, profileId) });
    return;
  }

  const jobPath = parseJobPath(path);
  if (jobPath) {
    const { id, action } = jobPath;
    const job = await store.get(id, profileId);
    if (!job) {
      sendJson(response, 404, { error: `no job with id "${id}"` });
      return;
    }

    if (!action && method === "GET") {
      sendJson(response, 200, await jobDetail(job, profileId));
      return;
    }

    if (!action && method === "DELETE") {
      sendJson(response, 200, { removed: await store.remove([job.id], {}, profileId) });
      return;
    }

    // Inline row editing from the Data Preview screen.
    if (!action && method === "PATCH") {
      const body = await readJsonBody(request);
      const patch: Partial<JobRecord> = {};

      for (const field of ["company", "role", "contactName", "location", "notes"] as const) {
        if (field in body) patch[field] = str(body[field]) ?? "";
      }
      if ("contactEmail" in body) {
        const rawEmail = str(body.contactEmail);
        if (!rawEmail) {
          patch.contactEmail = undefined;
        } else {
          let safe: string;
          try {
            safe = mail.assertSafeAddress(rawEmail, "recipient email").toLowerCase();
          } catch (error) {
            sendJson(response, 400, { error: (error as Error).message });
            return;
          }
          if (!hasValidShape(safe)) {
            sendJson(response, 400, { error: `not a valid email address: ${rawEmail}` });
            return;
          }
          patch.contactEmail = safe;
        }
      }
      if ("applyUrl" in body) patch.applyUrl = str(body.applyUrl);

      if ("contactPhone" in body) {
        const raw = str(body.contactPhone);
        if (!raw) {
          patch.contactPhone = undefined;
        } else {
          const phone = findPhone(raw);
          if (!phone) {
            sendJson(response, 400, { error: `not a usable phone number: ${raw}` });
            return;
          }
          patch.contactPhone = phone.e164;
        }
      }

      if (
        !isCompany &&
        patch.company === "" &&
        (patch.role ?? job.role) === ""
      ) {
        sendJson(response, 400, { error: "a company or a role is required" });
        return;
      }
      if (
        isCompany &&
        isJobKind(body.kind) &&
        (body.kind !== "lead" || job.ownerProfileId === profileId)
      ) {
        patch.kind = body.kind;
      }

      const updated = await store.update(job.id, patch, profileId);
      sendJson(response, 200, await jobDetail(updated, profileId));
      return;
    }

    /**
     * Saving a letter you have edited by hand.
     *
     * The written letter is the thing that actually gets sent, so it has to be correctable without
     * regenerating — a model that produced three good paragraphs and one wrong sentence should cost
     * one edit, not another full draft and a fresh roll of the dice on the other three.
     */
    if (action === "/draft" && method === "PUT") {
      const body = await readJsonBody(request);
      const existing = await readDraft(job.id, profileId);
      if (!existing) {
        sendJson(response, 400, { error: "there is no letter to edit yet — write one first" });
        return;
      }
      const emailBody = typeof body.emailBody === "string" ? body.emailBody.trim() : "";
      if (!emailBody) {
        sendJson(response, 400, { error: "a letter cannot be empty" });
        return;
      }
      const nextSubject =
        typeof body.subject === "string" && body.subject.trim()
          ? body.subject.trim()
          : existing.subject;
      if (isCompany) {
        const { company, facts } = await readCompanyData(profileId);
        try {
          assertCompanyDraftAllowed({ subject: nextSubject, emailBody }, company, facts, job);
        } catch (error) {
          if (error instanceof PitchError) {
            sendJson(response, error.status, {
              error: error.message,
              ...(error.claims ? { claims: error.claims } : {}),
            });
            return;
          }
          throw error;
        }
      }
      await writeDraft(job, {
        ...existing,
        subject: nextSubject,
        emailBody,
        coverLetter: typeof body.coverLetter === "string" ? body.coverLetter : existing.coverLetter,
        // The model still wrote it; a person changed it afterwards, and both are worth knowing.
        editedAt: new Date().toISOString(),
        // Whoever saves it has just read it against the CV as it is now.
        ...(isCompany ? {} : { cvVersion: cvVersion(await cvRecord(profileId)) }),
      }, profileId);
      sendJson(response, 200, await jobDetail((await store.get(job.id, profileId))!, profileId));
      return;
    }

    if (action === "/draft" && method === "POST") {
      const body = await readJsonBody(request);
      // Timed like the batch path: a letter written one at a time from the form route is the same
      // generation, and leaving it out would bias the measurement toward whatever batches happened to run.
      const draftStartedAt = Date.now();
      let result;
      try {
        result = await draftJob(job, {
          force: body.force === true,
          templateOnly: isCompany ? false : body.templateOnly === true,
          // What the user asked for about this particular letter, if anything (never used for company pitches).
          instructions: !isCompany && typeof body.instructions === "string" ? body.instructions : undefined,
          profileId,
        });
      } catch (error) {
        if (error instanceof AiQuotaError) {
          sendJson(response, 429, { error: error.message });
          return;
        }
        if (error instanceof PitchError) {
          sendJson(response, error.status, {
            error: error.message,
            ...(error.missing ? { missing: error.missing } : {}),
            ...(error.claims ? { claims: error.claims } : {}),
          });
          return;
        }
        throw error;
      }
      if (!isCompany && !result.cached) await recordDraftSeconds((Date.now() - draftStartedAt) / 1000, profileId);
      if (job.status === "NEW") await store.update(job.id, { status: "DRAFTED" }, profileId);
      const fresh = (await store.get(job.id, profileId))!;
      sendJson(response, 200, {
        ...(await jobDetail(fresh, profileId)),
        cached: result.cached,
        attempts: result.attempts,
      });
      return;
    }

    // Correcting what a reply was, and where the application stands.
    if (action === "/pipeline" && method === "POST") {
      const body = await readJsonBody(request);
      let next: JobRecord = job;
      const change = (patch: Partial<JobRecord>) => (next = { ...next, ...patch });
      if (["interview", "question", "rejection", "automatic", "other"].includes(body.replyKind as string)) {
        change({ ...applyKind(next, body.replyKind as ReplyKind), replyKindByUser: true });
      }
      if (["", "interview", "offer", "rejected"].includes(body.stage as string)) {
        change(applyStage(next, (body.stage || undefined) as Stage | undefined));
      }
      if (typeof body.nextAction === "string") change({ nextAction: body.nextAction.trim().slice(0, 200) || undefined });
      if (typeof body.nextActionAt === "string") {
        change({ nextActionAt: /^\d{4}-\d{2}-\d{2}$/.test(body.nextActionAt) ? body.nextActionAt : undefined });
      }
      // Fields that were cleared are undefined here, which removes them on save.
      sendJson(response, 200, { job: withLinks(await store.update(job.id, next, profileId)) });
      return;
    }

    // After a crash or a lost connection: the person looked in their Sent folder and says whether the mail went.
    if (action === "/settle-send" && method === "POST") {
      const body = await readJsonBody(request);
      if (typeof body.sent !== "boolean") {
        sendJson(response, 400, { error: "say whether the mail was sent" });
        return;
      }
      if (settleSends(profileId, job.id, body.sent) === 0) {
        sendJson(response, 409, { error: "there is no unconfirmed mail for this job" });
        return;
      }
      sendJson(response, 200, await jobDetail((await store.get(job.id, profileId)) ?? job, profileId));
      return;
    }

    if (action === "/status" && method === "POST") {
      const body = await readJsonBody(request);
      const next = body.status;
      if (typeof next !== "string" || !isStatus(next)) {
        sendJson(response, 400, { error: `invalid status: ${String(next)}` });
        return;
      }
      const patch: Partial<JobRecord> = { status: next };
      if (next === "SENT" && !job.sentAt) {
        patch.sentAt = new Date().toISOString();
        patch.appliedVia = job.contactEmail ? "mail" : "link";
        if (!isCompany && job.contactEmail) await sentlog.record(job.contactEmail, patch.sentAt);
      }
      sendJson(response, 200, { job: withLinks(await store.update(job.id, patch, profileId)) });
      return;
    }

    /**
     * Marking a link application as submitted.
     *
     * Most free global sources give an apply URL and no address — 83 of the 108
     * listings from one Hacker News thread. Those cannot be emailed, but the letter
     * is still worth writing and the application still worth tracking, so this
     * records that it went in by hand. Everything downstream then works: it counts
     * as sent, the address cooldown does not apply, and a follow-up is not offered
     * because there is nobody to follow up with.
     */
    if (action === "/applied" && method === "POST") {
      const draft = await readDraft(job.id, profileId);
      if (!draft) {
        sendJson(response, 400, { error: "no draft yet — write the letter first" });
        return;
      }
      if (!job.applyUrl) {
        sendJson(response, 400, {
          error: "this listing has no apply link, so there is nothing to submit by hand",
        });
        return;
      }
      const updated = await store.update(job.id, {
        status: "SENT",
        sentAt: new Date().toISOString(),
        appliedVia: "link",
        lastError: undefined,
      }, profileId);
      sendJson(response, 200, { job: withLinks(updated), draft });
      return;
    }

    if (action === "/send" && method === "POST") {
      const body = await readJsonBody(request);
      const dryRun = body.dryRun !== false;

      if (isCompany) {
        const prep = await prepareCompanySend(job, profileId);
        if (!prep.ok) {
          if (prep.reason !== "no draft yet — draft a pitch letter first") {
            await store.update(job.id, { lastError: prep.reason }, profileId);
          }
          sendJson(response, prep.status, { error: prep.reason });
          return;
        }
        const { prepared } = prep;
        const { message, previewHash, dailyLimit: limit, sentToday: usedToday } = prepared;

        if (dryRun) {
          sendJson(response, 200, {
            dryRun: true,
            preview: mail.renderPreview(message),
            previewHash,
            account: message.account,
            from: message.from,
            to: message.to,
            dailyLimit: limit,
            sentToday: usedToday,
          });
          return;
        }

        if (body.confirm !== true || body.previewHash !== previewHash) {
          sendJson(response, 400, {
            error: "Preview the exact message before sending (confirm: true and matching previewHash required).",
          });
          return;
        }

        try {
          await ensureCompanySendReady(message.account, profileId);
        } catch (error) {
          const status = error instanceof CompanySendError ? error.status : 409;
          sendJson(response, status, { error: (error as Error).message });
          return;
        }

        const freshJob = (await store.get(job.id, profileId)) ?? job;
        const block = await checkCompanySendBlock(freshJob, message, profileId, {
          allJobs: await store.load(profileId),
        });
        if (block) {
          sendJson(response, 409, { error: block.reason });
          return;
        }

        try {
          const sent = await reserveAndSendCompany(prepared, {
            expectedPreviewHash: previewHash,
          });
          sendJson(response, 200, { dryRun: false, messageId: sent.messageId, job: withLinks(sent.job) });
        } catch (error) {
          const status = error instanceof CompanySendError ? error.status : 502;
          sendJson(response, status, { error: (error as Error).message });
        }
        return;
      }

      const draft = await readDraft(job.id, profileId);
      if (!draft) {
        sendJson(response, 400, { error: "no draft yet — generate one first" });
        return;
      }

      const account =
        str(body.account) ?? (mailboxes.defaultMailboxFor(profileId)?.id ?? "");
      let message: mail.PreparedMessage;
      try {
        message = await mail.prepare(job, draft, account, profileId);
      } catch (error) {
        const reason = (error as Error).message;
        await store.update(job.id, { lastError: reason }, profileId);
        sendJson(response, 400, { error: reason });
        return;
      }

      if (dryRun) {
        sendJson(response, 200, { dryRun: true, preview: mail.renderPreview(message) });
        return;
      }

      // A disarmed gate is a precondition failure here, not an upstream error.
      if (!mail.sendingAllowed(process.env, message.account, profileId)) {
        sendJson(response, 403, {
          error: "sending from that account is off — add a mailbox in Profile → Mailboxes and ensure ALLOW_SEND=1",
        });
        return;
      }

      const block = (await applicationBlock(job, await store.load(profileId), profileId)) ?? (await dailyLimitReason(message.account));
      if (block) {
        sendJson(response, 409, { error: block });
        return;
      }

      const reservation = reserveSend({
        mailboxId: message.account,
        profileId,
        address: message.to,
        jobId: job.id,
      });
      if (!reservation.ok) {
        sendJson(response, 409, { error: reservation.reason });
        return;
      }

      try {
        const { messageId } = await deliver(reservation.reservation, () => mail.send(message, process.env, profileId));
        const updated = (await store.get(job.id, profileId)) ?? job;
        sendJson(response, 200, { dryRun: false, messageId, job: withLinks(updated) });
      } catch (error) {
        const reason = (error as Error).message;
        await store.update(job.id, { lastError: reason }, profileId);
        sendJson(response, 502, { error: reason });
      }
      return;
    }

    if (action === "/test-send" && method === "POST") {
      const draft = await readDraft(job.id, profileId);
      if (!draft) {
        sendJson(response, 400, { error: "no draft yet — generate one first" });
        return;
      }
      const profile = await loadProfile(profileId);
      const reqBody = await readJsonBody(request);
      const account =
        str(reqBody.account) ?? (mailboxes.defaultMailboxFor(profileId)?.id ?? "");
      const accountFrom = account
        ? mailboxes.findMailbox(profileId, account)?.from
        : undefined;
      const ownEmail = profile.sender.email || accountFrom;
      if (!ownEmail) {
        sendJson(response, 400, {
          error: "No email address found in profile or mailbox settings — add a mailbox in Profile → Mailboxes.",
        });
        return;
      }
      const suppressed = suppression.blockReason(ownEmail);
      if (suppressed) {
        sendJson(response, 409, { error: suppressed });
        return;
      }
      try {
        const message = await mail.prepare(job, draft, account, profileId);
        message.to = ownEmail;
        message.subject = `[TEST APPLICATION] ${message.subject}`;
        const messageId = await mail.send(message, process.env, profileId);
        sendJson(response, 200, { success: true, messageId, sentTo: ownEmail });
      } catch (error) {
        sendJson(response, 502, { error: (error as Error).message });
      }
      return;
    }

    if (action === "/form-answers" && (method === "GET" || method === "POST")) {
      try {
        const answers = await generateFormAnswers(job, profileId);
        sendJson(response, 200, answers);
      } catch (error) {
        if (error instanceof AiQuotaError) {
          sendJson(response, 429, { error: error.message });
          return;
        }
        sendJson(response, 500, { error: (error as Error).message });
      }
      return;
    }

    if (action === "/followup/send" && method === "POST") {
      const notDue = followup.notDueReason(job, await store.load(profileId));
      if (notDue) {
        sendJson(response, 409, { error: notDue });
        return;
      }
      const account =
        str((await readJsonBody(request)).account) ??
        job.sentFrom ??
        (mailboxes.defaultMailboxFor(profileId)?.id ?? "");
      const held =
        (await inbox.ensureFresh(undefined, profileId).then(() => undefined, (e: Error) => `could not check for replies first: ${e.message}`)) ??
        followup.notDueReason((await store.get(job.id, profileId))!, await store.load(profileId)) ??
        (await dailyLimitReason(account));
      if (held) {
        sendJson(response, 409, { error: held });
        return;
      }
      const daysWaiting = job.sentAt ? Math.floor((Date.now() - Date.parse(job.sentAt)) / 86_400_000) : 0;
      try {
        const nudge = await followup.compose(job, daysWaiting, profileId);
        const nudgeDraft = {
          subject: nudge.subject,
          emailBody: nudge.body,
          coverLetter: "",
          generatedBy: "template" as const,
          generatedAt: new Date().toISOString(),
        };
        const message = await mail.prepare(job, nudgeDraft, account, profileId);

        if (!mail.sendingAllowed(process.env, account, profileId)) {
          sendJson(response, 403, { error: "Sending is disarmed (ALLOW_SEND is not 1)" });
          return;
        }

        const reservation = reserveSend({
          mailboxId: message.account,
          profileId,
          address: message.to,
          jobId: job.id,
          purpose: "followup",
        });
        if (!reservation.ok) {
          sendJson(response, 409, { error: reservation.reason });
          return;
        }

        await deliver(reservation.reservation, () => mail.send(message, process.env, profileId));
        const updated = (await store.get(job.id, profileId)) ?? job;
        sendJson(response, 200, { success: true, job: await jobDetail(updated, profileId), subject: nudge.subject });
      } catch (error) {
        if (error instanceof AiQuotaError) {
          sendJson(response, 429, { error: error.message });
          return;
        }
        sendJson(response, 502, { error: (error as Error).message });
      }
      return;
    }

    if (action === "/cover" && method === "POST") {
      // The cover letter is never emailed and costs more than half the
      // generation time, so it is generated only when asked for, merged onto
      // the existing draft rather than replacing it.
      let result;
      try {
        result = await draftJob(job, { force: true, fields: ["cover"], merge: true, profileId });
      } catch (error) {
        if (error instanceof AiQuotaError) {
          sendJson(response, 429, { error: error.message });
          return;
        }
        throw error;
      }
      sendJson(response, 200, { ...(await jobDetail((await store.get(job.id, profileId))!, profileId)), attempts: result.attempts });
      return;
    }

    if (action === "/whatsapp" && method === "POST") {
      const body = await readJsonBody(request);
      const draft = await readDraft(job.id, profileId);
      if (!draft) {
        sendJson(response, 400, { error: "no draft yet — generate one first" });
        return;
      }

      let prepared: whatsapp.PreparedWhatsApp;
      try {
        prepared = await whatsapp.prepare(job, draft, profileId);
      } catch (error) {
        sendJson(response, 400, { error: (error as Error).message });
        return;
      }

      // "opened" records that you used the click-to-chat link, since the send
      // itself happens inside WhatsApp and we cannot observe it.
      if (body.mode === "opened") {
        const updated = await store.update(job.id, {
          whatsappSentAt: new Date().toISOString(),
        }, profileId);
        sendJson(response, 200, { mode: "opened", job: withLinks(updated) });
        return;
      }

      if (body.mode === "api") {
        const suppressed = suppression.blockReason(job.contactEmail);
        if (suppressed) {
          sendJson(response, 409, { error: suppressed });
          return;
        }
        if (process.env.ALLOW_SEND !== "1" || (!isHosted() && !mail.sendingAllowed(process.env, mailboxes.defaultMailboxFor(profileId)?.id ?? "", profileId))) {
          sendJson(response, 403, {
            error: "ALLOW_SEND is not set to 1 in .env — refusing to send",
          });
          return;
        }
        try {
          const sid = await whatsapp.sendViaTwilio(prepared);
          const updated = await store.update(job.id, {
            whatsappSentAt: new Date().toISOString(),
            lastError: undefined,
          }, profileId);
          sendJson(response, 200, { mode: "api", sid, job: withLinks(updated) });
        } catch (error) {
          const reason = (error as Error).message;
          await store.update(job.id, { lastError: reason }, profileId);
          sendJson(response, 502, { error: reason });
        }
        return;
      }

      sendJson(response, 200, {
        mode: "preview",
        link: prepared.link,
        preview: whatsapp.renderPreview(prepared),
      });
      return;
    }
  }

  sendJson(response, 404, { error: `no route for ${method} ${path}` });
}

export function handleRequest(request: IncomingMessage, response: ServerResponse): void {
  if (!isAllowedHost(request)) {
    sendJson(response, 403, { error: "this server only accepts requests addressed to localhost" });
    return;
  }
  handle(request, response).catch((error: unknown) => {
    if (error instanceof AiQuotaError) {
      if (!response.headersSent) sendJson(response, 429, { error: error.message });
      else response.end();
      return;
    }
    if (error instanceof ProfileError || error instanceof LeadError || error instanceof PitchError) {
      if (!response.headersSent) sendJson(response, error.status, { error: error.message });
      else response.end();
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    // Log it. A 500 that only ever appears in the browser's network tab is a
    // failure you cannot debug — the concurrent-write bug hid here for exactly
    // that reason.
    console.error(`${request.method} ${request.url} failed: ${message}`);
    if (error instanceof Error && error.stack) console.error(error.stack);
    if (!response.headersSent) sendJson(response, 500, { error: message });
    else response.end();
  });
}

const server = createServer(handleRequest);

// A port clash is an ordinary situation (an earlier run still going), not a
// reason to dump an unhandled-'error' stack trace at the user.
server.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EADDRINUSE") {
    console.error(
      `Port ${PORT} is already in use — an earlier \`npm start\` is probably still running.\n` +
        `Stop it, or start on another port with:  UI_PORT=4322 npm start\n` +
        `To find the process:  lsof -nP -iTCP:${PORT} -sTCP:LISTEN`,
    );
    process.exit(1);
  }
  console.error(`Server error: ${error.message}`);
  process.exit(1);
});

const entryScript = process.argv[1];
const isMain = entryScript !== undefined && resolve(entryScript) === fileURLToPath(import.meta.url);

if (isMain) server.listen(PORT, HOST, () => {
  console.log(`jopapplier UI  →  http://${HOST}:${PORT}`);
  if (isHosted()) {
    console.log("HOSTED=1 — accounts, session cookies, and per-profile DB mailboxes enabled.");
  } else {
    const resolved = mailboxes.resolveMailboxes(DEFAULT_PROFILE_ID);
    const armed = resolved.some(
      (b) => !b.problem && mail.sendingAllowed(process.env, b.id, DEFAULT_PROFILE_ID),
    );
    console.log(
      armed
        ? "sending is ARMED (ALLOW_SEND=1) — the Send button will really send"
        : "sending is disarmed (ALLOW_SEND is not 1 or no mailbox configured) — Send will refuse; Preview always works",
    );
    /**
     * Mailbox problems are reported at startup, not at the first send.
     * Deliberately not a refusal to boot: drafting and applying by link still work.
     */
    if (resolved.length === 0) {
      console.log("\n  ! No mailbox configured — add one in Profile → Mailboxes.");
      console.log("    Drafting and applying by link still work — only sending is disabled.");
    } else {
      for (const box of resolved) {
        if (box.problem) {
          console.log(`\n  ! Mailbox ${box.id}: ${box.problem}`);
        }
      }
    }
  }
  startAutoFetchScheduler();
  // Delete jobs older than 120d and unapplied jobs older than 60d (JOB_PURGE=0 turns this off).
  if (isPurgeEnabled()) {
    const purgeOldJobs = () =>
      void runPurge()
        .then((result) => {
          if (result.skipped) {
            console.log(`[purge] skipped (${result.skipped})`);
          } else {
            console.log(
              `[purge] deleted ${result.deleted} (${result.deletedOver120} >120d, ${result.deletedStale60} >60d unapplied), kept ${result.kept}`,
            );
          }
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[purge] failed: ${message}`);
        });
    purgeOldJobs();
    setInterval(purgeOldJobs, 24 * 60 * 60_000).unref();
  }
  // Daily check of apply links (LINK_CHECK=0 turns this off).
  if (process.env.LINK_CHECK?.trim() !== "0") {
    let linkCheckRunning = false;
    const checkLinks = async () => {
      if (linkCheckRunning) {
        console.log("[link-check] skipped (already running)");
        return;
      }
      if (batch.runningBatch()) {
        console.log("[link-check] skipped (batch_running)");
        return;
      }
      linkCheckRunning = true;
      try {
        const result = await runLinkCheck({ apply: true });
        console.log(
          `[link-check] checked ${result.checked}, removed ${result.removed}, strikes ${result.struck}`,
        );
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[link-check] failed: ${message}`);
      } finally {
        linkCheckRunning = false;
      }
    };
    setTimeout(() => void checkLinks(), 5 * 60_000).unref();
    setInterval(() => void checkLinks(), 24 * 60 * 60_000).unref();
  }
  // Replies and bounces: shortly after start, then every half hour. Read-only.
  const checkReplies = () =>
    void inbox
      .scanConfiguredProfiles({
        onError: (profileId, error) => console.warn(`[inbox:${profileId}] ${error.message}`),
      })
      .catch((error: Error) => console.warn(`[inbox] ${error.message}`));
  setTimeout(checkReplies, 15_000).unref();
  setInterval(checkReplies, 30 * 60_000).unref();
  // Catches jobs saved by any path (alerts, imports, retries of companies that had no site yet).
  setTimeout(enrichInBackground, 2 * 60_000).unref();
  setInterval(enrichInBackground, 6 * 60 * 60_000).unref();
  void autopilot.startAutopilotScheduler();
  console.log("Ctrl-C to stop.");

  // Load the model now, while the dashboard is being read, so the first draft
  // does not pay the 21s load that every later one avoids. Best effort: if
  // Ollama is not running, drafting will say so in its own words.
  if (!hasResolvableCredential()) {
    void ollama.warmUp().then((warm) => {
      if (warm) console.log(`${ollama.DEFAULT_MODEL} is loaded and ready.`);
    });
  }
});
