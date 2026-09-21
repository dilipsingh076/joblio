import "./env.js";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import dotenv from "dotenv";
import * as batch from "./batch.js";
import { hasResolvableCredential, MODEL } from "./draft/claude.js";
import { defaultFields, draftJob, emailOnly, readDraft, writeDraft } from "./draft/index.js";
import { estimateSeconds, type DraftField } from "./draft/ollama.js";
import { measuredSecondsPerDraft, recordDraftSeconds, secondsPerDraft } from "./draft/throughput.js";
import { assessAll , rankAll } from "./fit.js";
import * as followup from "./followup.js";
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
import * as ollama from "./draft/ollama.js";
import { jobId } from "./id.js";
import { parseJobList } from "./ingest.js";
import * as mail from "./mail.js";
import { ENV_FILE, ROOT } from "./paths.js";
import { findPhone } from "./phone.js";
import { fillSenderGaps, loadProfile, profileGaps, writeSender } from "./profile.js";
import * as sentlog from "./sentlog.js";
import * as store from "./store.js";
import {
  renderTemplate,
  TEMPLATE_VARIABLES,
  templateValues,
} from "./draft/template.js";
import { draftReply } from "./draft/reply.js";
import { canGenerate, EXAMPLE_JOB, generateTemplate } from "./draft/templategen.js";
import { isTemplateKey, readTemplates, writeTemplate } from "./templates.js";
import { isStatus, type JobRecord } from "./types.js";
import * as whatsapp from "./whatsapp.js";
import {
  getAutoFetchState,
  runAutoFetch,
  startAutoFetchScheduler,
  updateAutoFetchConfig,
} from "./sources/autofetch.js";
import * as autopilot from "./autopilot.js";
import { generateFormAnswers } from "./draft/formanswers.js";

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
function sendBatchError(response: ServerResponse, error: unknown): void {
  if (error instanceof batch.BatchBusyError) {
    sendJson(response, 409, { error: error.message, runningId: error.runningId });
    return;
  }
  const status = error instanceof batch.BatchError ? 400 : 500;
  sendJson(response, status, { error: (error as Error).message });
}

async function sampleJob(id?: string): Promise<JobRecord | undefined> {
  // None of the real listings carry a company, so the clauses around one would
  // never be visible in a preview without an explicit complete example.
  if (id === EXAMPLE_JOB.id) return EXAMPLE_JOB;
  const jobs = await store.load();
  if (id) {
    const wanted = jobs.find((job) => job.id === id);
    if (wanted) return wanted;
  }
  return (
    jobs.find((job) => job.company && job.contactPhone) ?? jobs.find((job) => job.company) ?? jobs[0]
  );
}

const HOST = "127.0.0.1";
const PORT = Number(process.env.UI_PORT ?? 4321);

/**
 * The page can trigger email sends and reads your CV, so it is bound to
 * loopback only. The Host check additionally blocks DNS-rebinding, where a
 * hostile page resolves its own domain to 127.0.0.1 and talks to this server
 * from the browser's context.
 */
const ALLOWED_HOSTS = new Set([
  `127.0.0.1:${PORT}`,
  `localhost:${PORT}`,
  `[::1]:${PORT}`,
  `127.0.0.1:5180`,
  `localhost:5180`,
]);

function isAllowedHost(request: IncomingMessage): boolean {
  const host = request.headers.host;
  return typeof host === "string" && ALLOWED_HOSTS.has(host);
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(text);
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
function streamBatch(id: string, response: ServerResponse): void {
  const current = batch.getBatch(id);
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

/** Every job leaves this server with somewhere to read it, however it got in. */
function withLinks(job: JobRecord): JobRecord & { sourceUrl?: string } {
  return { ...job, sourceUrl: sourceUrlOf(job) };
}

async function jobDetail(job: JobRecord) {
  const draft = await readDraft(job.id);

  let preview: string | undefined;
  let sendable = false;
  let blockedReason: string | undefined;
  let whatsappLink: string | undefined;
  let whatsappMessage: string | undefined;
  let whatsappBlockedReason: string | undefined;

  if (draft) {
    try {
      preview = mail.renderPreview(await mail.prepare(job, draft));
      sendable = true;
    } catch (error) {
      blockedReason = (error as Error).message;
    }

    try {
      const prepared = await whatsapp.prepare(job, draft);
      whatsappLink = prepared.link;
      whatsappMessage = prepared.message;
    } catch (error) {
      whatsappBlockedReason = (error as Error).message;
    }
  }

  return {
    job: withLinks(job),
    draft: draft ?? null,
    preview,
    sendable,
    blockedReason,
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

  if (path === "/api/health" && method === "GET") {
    const profile = await loadProfile();
    let smtp: string | undefined;
    try {
      const config = mail.readSmtpConfig();
      smtp = `${config.user} via ${config.host}:${config.port}`;
    } catch (error) {
      smtp = undefined;
    }
    sendJson(response, 200, {
      model: MODEL,
      claudeCredential: hasResolvableCredential(),
      profileGaps: profileGaps(profile),
      smtp: smtp ?? null,
      sendingArmed: mail.sendingAllowed(),
      whatsappApi: whatsapp.apiSendingAvailable(),
      defaultDelaySeconds: mail.sendDelaySeconds(),
      ollama: await ollama.status(),
      emailOnly: emailOnly(),
      draftFields: defaultFields(),
      secondsPerDraft: await secondsPerDraft(defaultFields()),
      // Whether that number came from a stopwatch or from token arithmetic. The UI says which, because
      // an estimate that has never been checked against this machine deserves to be read as a guess.
      secondsPerDraftMeasured: (await measuredSecondsPerDraft()) !== undefined,
      inbox: inbox.available(),
      followUpAfterDays: followup.waitDays(),
      addressCooldownDays: batch.addressCooldownDays(),
    });
    return;
  }

  if (path === "/api/jobs" && method === "GET") {
    const jobs = await store.load();
    /**
     * Scored and ordered, not merely gated.
     *
     * The list used to arrive in the order it was saved, which on 207 openings means the best match
     * can sit at position 190. The gate stays — it is still what stops an out-of-field role being
     * drafted — but the ordering is what makes a long list workable.
     */
    const fits = await rankAll(jobs);
    // Whether a draft file exists, rather than what the status says. The two drift:
    // a run killed mid-write left two jobs marked DRAFTED with nothing on disk, and
    // "Draft the undrafted" — which keyed off the status — would never have picked
    // them up again while a send skipped them for having no draft. Reading 55 draft
    // files costs about a millisecond, so the truth is cheap.
    const drafted = await Promise.all(jobs.map(async (job) => Boolean(await readDraft(job.id))));
    sendJson(response, 200, {
      jobs: jobs
        .map((job, index) => ({ ...withLinks(job), fit: fits.get(job.id), hasDraft: drafted[index] }))
        // Best fit first; an equal score keeps the order it was found in.
        .sort((a, b) => (b.fit?.score ?? 0) - (a.fit?.score ?? 0)),
    });
    return;
  }

  // Dashboard numbers.
  if (path === "/api/stats" && method === "GET") {
    const jobs = await store.load();
    const byStatus: Record<string, number> = {};
    for (const job of jobs) byStatus[job.status] = (byStatus[job.status] ?? 0) + 1;
    const drafted = await Promise.all(jobs.map((job) => readDraft(job.id)));
    sendJson(response, 200, {
      total: jobs.length,
      byStatus,
      withEmail: jobs.filter((job) => job.contactEmail).length,
      withPhone: jobs.filter((job) => job.contactPhone).length,
      withNeither: jobs.filter((job) => !job.contactEmail && !job.contactPhone).length,
      drafted: drafted.filter(Boolean).length,
      emailSent: jobs.filter((job) => job.sentAt).length,
      whatsappSent: jobs.filter((job) => job.whatsappSentAt).length,
      withErrors: jobs.filter((job) => job.lastError).length,
      likelyMismatch: [...(await assessAll(jobs)).values()].filter((f) => f.likelyMismatch).length,
      batches: (await batch.listBatches()).length,
    });
    return;
  }

  // Manual entry.
  if (path === "/api/jobs" && method === "POST") {
    const body = await readJsonBody(request);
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

    const existing = new Set((await store.load()).map((job) => job.id));
    let id = jobId(company, role || "role");
    for (let n = 2; existing.has(id); n++) id = `${jobId(company, role || "role")}-${n}`;

    const record: JobRecord = {
      id,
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
    await store.upsertMany([record]);
    sendJson(response, 200, { job: record, phoneWarning: phone?.suspicious ?? null });
    return;
  }

  // Template editing.
  if (path === "/api/templates" && method === "GET") {
    sendJson(response, 200, { templates: await readTemplates() });
    return;
  }
  if (path === "/api/templates" && method === "PUT") {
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
    const sample = await sampleJob(typeof body.jobId === "string" ? body.jobId : undefined);
    if (!sample) {
      sendJson(response, 400, { error: "no jobs loaded to preview against — add data first" });
      return;
    }
    try {
      const rendered = await renderTemplate(body.content, sample);
      const values = await templateValues(sample);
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
    const status = await ollama.status();
    if (!status.reachable || !status.modelPresent) {
      sendJson(response, 503, {
        error: `Ollama is not ready — ${status.reachable ? `run: ollama pull ${status.model}` : `start it with: ollama serve`}`,
      });
      return;
    }
    const sample = await sampleJob(typeof body.jobId === "string" ? body.jobId : undefined);
    if (!sample) {
      sendJson(response, 400, { error: "no jobs loaded to check the template against" });
      return;
    }
    try {
      const current = (await readTemplates()).find((entry) => entry.key === key)?.content ?? "";
      sendJson(response, 200, await generateTemplate(key, sample, current));
    } catch (error) {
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
      });
      sendJson(response, 200, result);
    } catch (error) {
      sendJson(response, 502, { error: (error as Error).message });
    }
    return;
  }

  if (path === "/api/sources/alerts" && method === "GET") {
    sendJson(response, 200, await alerts.alertStatus());
    return;
  }

  if (path === "/api/sources/alerts" && method === "DELETE") {
    sendJson(response, 200, { removed: await alerts.clearAlerts(), ...(await alerts.alertStatus()) });
    return;
  }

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
    sendJson(response, 200, await cvStatus());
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
    sendJson(response, 200, { ...(await listResumes()), status: await cvStatus() });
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
      const { entry, parsed, library } = await addResume(filename, Buffer.concat(chunks), label);
      /**
       * The resume is read for its contact details too, not just its text.
       *
       * Only blanks are filled — see fillSenderGaps. `filled` says what it took, so the screen can
       * report it instead of leaving the user to spot that four fields changed on another tab.
       */
      const { filled } = await fillSenderGaps(parsed.contact);
      sendJson(response, 200, {
        entry,
        notes: parsed.notes,
        facts: parsed.facts,
        contact: parsed.contact,
        filled,
        ...library,
        status: await cvStatus(),
      });
    } catch (error) {
      sendJson(response, error instanceof CvError ? 400 : 500, { error: (error as Error).message });
    }
    return;
  }

  const resumeMatch = /^\/api\/resumes\/([^/]+)(\/activate|\/text)?$/.exec(path);
  if (resumeMatch) {
    const id = decodeURIComponent(resumeMatch[1]!);
    const action = resumeMatch[2];
    try {
      if (action === "/activate" && method === "POST") {
        sendJson(response, 200, { ...(await setActive(id)), status: await cvStatus() });
        return;
      }
      // Any resume's text, so two can be compared before one is chosen.
      if (action === "/text" && method === "GET") {
        sendJson(response, 200, await resumeText(id));
        return;
      }
      if (!action && method === "PATCH") {
        const body = await readJsonBody(request);
        const label = typeof body.label === "string" ? body.label : "";
        sendJson(response, 200, { ...(await renameResume(id, label)), status: await cvStatus() });
        return;
      }
      if (!action && method === "DELETE") {
        sendJson(response, 200, { ...(await removeResume(id)), status: await cvStatus() });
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
    sendJson(response, 200, (await loadProfile()).sender);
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
    await writeSender(sender);
    sendJson(response, 200, sender);
    return;
  }

  if (path === "/api/answers" && method === "GET") {
    sendJson(response, 200, await answers.readAnswers());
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
    const saved = await answers.writeAnswers(clean);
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
      const outcome = await imported.importListings(body.portal, body.rows);
      sendJson(response, 200, outcome);
    } catch (error) {
      sendJson(response, 400, { error: (error as Error).message });
    }
    return;
  }

  if (path === "/api/sources/import" && method === "GET") {
    sendJson(response, 200, await imported.importStatus());
    return;
  }

  if (path === "/api/sources/import" && method === "DELETE") {
    const portal = str(url.searchParams.get("portal"));
    const removed = await imported.clearImported(
      imported.isPortal(portal) ? portal : undefined,
    );
    sendJson(response, 200, { removed, ...(await imported.importStatus()) });
    return;
  }

  if (path === "/api/sources/fetch" && method === "POST") {
    const body = await readJsonBody(request);
    const keys = Array.isArray(body.keys)
      ? body.keys.filter((v): v is string => typeof v === "string")
      : [];
    try {
      const profile = await loadProfile();
      const result = await registry.fetchSources(keys, {
        cv: profile.cv || undefined,
        emailOnly: body.emailOnly === true,
        remoteOnly: body.remoteOnly === true,
        match: typeof body.match === "string" ? body.match : undefined,
        freshOnly: body.freshOnly !== false,
        limit: typeof body.limit === "number" ? body.limit : 300,
        // Must be sent deliberately; a source that reads mail is skipped without it.
        consent: body.consent === true,
      });

      // Out-of-field roles are never saved silently: 13 of the first 40
      // applications went to roles like housekeeping and nursing.
      const savable = result.listings.filter((l) => body.includeUnrelated === true || !l.unrelated);

      if (body.save !== true) {
        sendJson(response, 200, { ...result, savable: savable.length, saved: null });
        return;
      }
      const records: JobRecord[] = savable.map((l) => ({
        id: l.id,
        company: l.company,
        role: l.role,
        contactEmail: l.contactEmail,
        location: l.location,
        applyUrl: l.applyUrl,
        sourceUrl: l.sourceUrl,
        notes: [l.remote ? "remote" : "", `via ${l.sourceName}: ${l.sourceUrl}`]
          .filter(Boolean)
          .join("; "),
        raw: l.excerpt.slice(0, 300),
        source: l.sourceKey,
        status: "NEW",
        addedAt: new Date().toISOString(),
      }));
      const saved = await store.upsertMany(records);
      sendJson(response, 200, { ...result, savable: savable.length, saved });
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
    try {
      const result = await runAutoFetch();
      sendJson(response, 200, { success: true, ...result, state: getAutoFetchState() });
    } catch (error) {
      sendJson(response, 400, { error: (error as Error).message, state: getAutoFetchState() });
    }
    return;
  }

  if (path === "/api/autofetch/config" && method === "POST") {
    const body = await readJsonBody(request);
    const updated = updateAutoFetchConfig(body);
    sendJson(response, 200, updated);
    return;
  }

  if (path === "/api/autopilot" && method === "GET") {
    sendJson(response, 200, await autopilot.getAutopilotState());
    return;
  }

  if (path === "/api/autopilot/trigger" && method === "POST") {
    try {
      const result = await autopilot.runAutopilotCycle();
      sendJson(response, 200, { success: true, ...result });
    } catch (error) {
      sendJson(response, 400, { error: (error as Error).message, state: await autopilot.getAutopilotState() });
    }
    return;
  }

  if (path === "/api/autopilot/config" && method === "POST") {
    const body = await readJsonBody(request);
    const updated = await autopilot.updateAutopilotConfig(body);
    sendJson(response, 200, updated);
    return;
  }

  if (path === "/api/ollama/test" && method === "POST") {
    const body = await readJsonBody(request);
    const prompt = typeof body.prompt === "string" ? body.prompt : "Hello";
    try {
      const s = await ollama.status();
      if (!s.reachable) {
        sendJson(response, 200, {
          success: false,
          error: `Ollama is offline or unreachable at ${s.host}. Start it with 'ollama serve'.`,
          status: s,
        });
        return;
      }
      const res = await fetch(`${s.host}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: s.model,
          stream: false,
          messages: [{ role: "user", content: prompt }],
        }),
      });
      const data = (await res.json()) as { message?: { content?: string } };
      sendJson(response, 200, {
        success: true,
        content: data.message?.content || "No response received",
        model: s.model,
      });
    } catch (error) {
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
      if (body.save !== true) {
        sendJson(response, 200, { ...result, saved: null });
        return;
      }
      // Strip the preview-only fields before they reach the store.
      const records: JobRecord[] = result.openings.map(({ remote, excerpt, hnUrl, ...rest }) => ({
        ...(rest as JobRecord),
        raw: rest.raw || excerpt,
        sourceUrl: hnUrl,
        notes: [rest.notes, `via HN: ${hnUrl}`].filter(Boolean).join("; "),
      }));
      const saved = await store.upsertMany(records);
      sendJson(response, 200, { ...result, saved });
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
      });
      sendJson(response, 200, result);
    } catch (error) {
      const status = error instanceof inbox.InboxError ? 400 : 500;
      sendJson(response, status, { error: (error as Error).message });
    }
    return;
  }

  // One message body, fetched only because the user asked to answer that message.
  if (path === "/api/inbox/message" && method === "POST") {
    const body = await readJsonBody(request);
    const uid = Number(body.uid);
    if (!Number.isInteger(uid) || uid <= 0) {
      sendJson(response, 400, { error: "a message uid is required" });
      return;
    }
    try {
      sendJson(response, 200, await inbox.fetchMessageBody(uid));
    } catch (error) {
      sendJson(response, 400, { error: (error as Error).message });
    }
    return;
  }

  // A drafted answer to a recruiter's question, from profile/answers.md.
  if (path === "/api/reply/draft" && method === "POST") {
    const body = await readJsonBody(request);
    const jobId = typeof body.jobId === "string" ? body.jobId : "";
    const question = typeof body.question === "string" ? body.question : "";
    const job = await store.get(jobId);
    if (!job) {
      sendJson(response, 404, { error: `no job with id "${jobId}"` });
      return;
    }
    try {
      sendJson(response, 200, await draftReply(job, question));
    } catch (error) {
      sendJson(response, 502, { error: (error as Error).message });
    }
    return;
  }

  // Applications that have gone quiet.
  if (path === "/api/followups" && method === "GET") {
    const due = await followup.candidates();
    sendJson(response, 200, {
      waitDays: followup.waitDays(),
      due: due.map(({ job, daysWaiting }) => ({
        id: job.id, role: job.role, address: job.contactEmail, daysWaiting,
      })),
      next: (await followup.nextDue()) ?? null,
    });
    return;
  }

  if (path === "/api/followups/send" && method === "POST") {
    const body = await readJsonBody(request);
    try {
      const started = await batch.startFollowUpBatch({
        dryRun: body.dryRun !== false,
        delaySeconds:
          typeof body.delaySeconds === "number" && body.delaySeconds >= 0 ? body.delaySeconds : undefined,
      });
      sendJson(response, 200, { batch: started, summary: batch.summarize(started) });
    } catch (error) {
      sendBatchError(response, error);
    }
    return;
  }

  // Batch sending.
  if (path === "/api/send" && method === "POST") {
    const body = await readJsonBody(request);
    const targets = Array.isArray(body.targets) ? body.targets : [];
    const cleaned = targets.flatMap((entry: unknown) => {
      if (typeof entry !== "object" || entry === null) return [];
      const { jobId: id, channels } = entry as { jobId?: unknown; channels?: unknown };
      if (typeof id !== "string" || !Array.isArray(channels)) return [];
      const valid = channels.filter(
        (c): c is "email" | "whatsapp" => c === "email" || c === "whatsapp",
      );
      return valid.length > 0 ? [{ jobId: id, channels: valid }] : [];
    });

    try {
      const started = await batch.startSendBatch({
        targets: cleaned,
        dryRun: body.dryRun !== false,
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
      sendBatchError(response, error);
    }
    return;
  }

  // Batch drafting — the slow operation, so it gets the same progress stream.
  if (path === "/api/draft" && method === "POST") {
    const body = await readJsonBody(request);
    const ids = Array.isArray(body.jobIds) ? body.jobIds.filter((v): v is string => typeof v === "string") : [];
    const fields = Array.isArray(body.fields)
      ? body.fields.filter((f): f is DraftField => f === "email" || f === "whatsapp" || f === "cover")
      : undefined;
    try {
      const started = await batch.startDraftBatch({
        jobIds: ids,
        fields: fields && fields.length > 0 ? fields : undefined,
        force: body.force === true,
        scope: body.scope === "sendable" ? "sendable" : "all",
      });
      sendJson(response, 200, { batch: started, summary: batch.summarize(started) });
    } catch (error) {
      sendBatchError(response, error);
    }
    return;
  }

  // How many emails a selection would actually send, after per-address dedupe.
  // The UI shows this before the run so the held-back ones are no surprise.
  if (path === "/api/send/preflight" && method === "POST") {
    const body = await readJsonBody(request);
    const ids = Array.isArray(body.jobIds) ? body.jobIds.filter((v): v is string => typeof v === "string") : [];
    const jobs = (await store.load()).filter((job) => ids.includes(job.id) && job.contactEmail);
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
    const drafted = await Promise.all(jobs.map(async (job) => Boolean(await readDraft(job.id))));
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
    const batches = await batch.listBatches();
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
      streamBatch(id, response);
      return;
    }
    if (action === "/cancel" && method === "POST") {
      sendJson(response, 200, { cancelled: batch.cancel(id) });
      return;
    }
    if (!action && method === "GET") {
      const found = batch.getBatch(id) ?? (await batch.listBatches()).find((b) => b.id === id);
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

    if (body.dryRun !== false) {
      sendJson(response, 200, { dryRun: true, layout, warnings, records });
      return;
    }
    const { added, updated } = await store.upsertMany(records);
    sendJson(response, 200 , { dryRun: false, layout, warnings, records, added, updated });
    return;
  }

  const jobMatch = /^\/api\/jobs\/([^/]+)(\/[a-z-]+)?$/.exec(path);
  if (jobMatch) {
    const id = decodeURIComponent(jobMatch[1]!);
    const action = jobMatch[2];
    const job = await store.get(id);
    if (!job) {
      sendJson(response, 404, { error: `no job with id "${id}"` });
      return;
    }

    if (!action && method === "GET") {
      sendJson(response, 200, await jobDetail(job));
      return;
    }

    if (!action && method === "DELETE") {
      sendJson(response, 200, { removed: await store.remove([job.id]) });
      return;
    }

    // Inline row editing from the Data Preview screen.
    if (!action && method === "PATCH") {
      const body = await readJsonBody(request);
      const patch: Partial<JobRecord> = {};

      for (const field of ["company", "role", "contactName", "location", "notes"] as const) {
        if (field in body) patch[field] = str(body[field]) ?? "";
      }
      if ("contactEmail" in body) patch.contactEmail = str(body.contactEmail);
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

      if (patch.company === "" && (patch.role ?? job.role) === "") {
        sendJson(response, 400, { error: "a company or a role is required" });
        return;
      }

      const updated = await store.update(job.id, patch);
      sendJson(response, 200, await jobDetail(updated));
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
      const existing = await readDraft(job.id);
      if (!existing) {
        sendJson(response, 400, { error: "there is no letter to edit yet — write one first" });
        return;
      }
      const emailBody = typeof body.emailBody === "string" ? body.emailBody.trim() : "";
      if (!emailBody) {
        sendJson(response, 400, { error: "a letter cannot be empty" });
        return;
      }
      await writeDraft(job, {
        ...existing,
        subject: typeof body.subject === "string" && body.subject.trim() ? body.subject.trim() : existing.subject,
        emailBody,
        coverLetter: typeof body.coverLetter === "string" ? body.coverLetter : existing.coverLetter,
        // The model still wrote it; a person changed it afterwards, and both are worth knowing.
        editedAt: new Date().toISOString(),
      });
      sendJson(response, 200, await jobDetail((await store.get(job.id))!));
      return;
    }

    if (action === "/draft" && method === "POST") {
      const body = await readJsonBody(request);
      // Timed like the batch path: a letter written one at a time from the form route is the same
      // generation, and leaving it out would bias the measurement toward whatever batches happened to run.
      const draftStartedAt = Date.now();
      const result = await draftJob(job, {
        force: body.force === true,
        templateOnly: body.templateOnly === true,
        // What the user asked for about this particular letter, if anything.
        instructions: typeof body.instructions === "string" ? body.instructions : undefined,
      });
      if (!result.cached) await recordDraftSeconds((Date.now() - draftStartedAt) / 1000);
      if (job.status === "NEW") await store.update(job.id, { status: "DRAFTED" });
      const fresh = (await store.get(job.id))!;
      sendJson(response, 200, {
        ...(await jobDetail(fresh)),
        cached: result.cached,
        attempts: result.attempts,
      });
      return;
    }

    if (action === "/status" && method === "POST") {
      const body = await readJsonBody(request);
      const next = body.status;
      if (typeof next !== "string" || !isStatus(next)) {
        sendJson(response, 400, { error: `invalid status: ${String(next)}` });
        return;
      }
      sendJson(response, 200, { job: await store.update(job.id, { status: next }) });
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
      const draft = await readDraft(job.id);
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
      });
      sendJson(response, 200, { job: updated, draft });
      return;
    }

    if (action === "/send" && method === "POST") {
      const body = await readJsonBody(request);
      const dryRun = body.dryRun !== false;
      const draft = await readDraft(job.id);
      if (!draft) {
        sendJson(response, 400, { error: "no draft yet — generate one first" });
        return;
      }

      let message: mail.PreparedMessage;
      try {
        message = await mail.prepare(job, draft);
      } catch (error) {
        const reason = (error as Error).message;
        await store.update(job.id, { lastError: reason });
        sendJson(response, 400, { error: reason });
        return;
      }

      if (dryRun) {
        sendJson(response, 200, { dryRun: true, preview: mail.renderPreview(message) });
        return;
      }

      // A disarmed gate is a precondition failure here, not an upstream error.
      if (!mail.sendingAllowed()) {
        sendJson(response, 403, {
          error: "ALLOW_SEND is not set to 1 in .env — refusing to send",
        });
        return;
      }

      try {
        const messageId = await mail.send(message);
        const sentAt = new Date().toISOString();
        await sentlog.record(message.to, sentAt);
        const updated = await store.update(job.id, {
          status: "SENT",
          sentAt,
          appliedVia: "mail",
          lastError: undefined,
        });
        sendJson(response, 200, { dryRun: false, messageId, job: updated });
      } catch (error) {
        const reason = (error as Error).message;
        await store.update(job.id, { lastError: reason });
        sendJson(response, 502, { error: reason });
      }
      return;
    }

    if (action === "/test-send" && method === "POST") {
      const draft = await readDraft(job.id);
      if (!draft) {
        sendJson(response, 400, { error: "no draft yet — generate one first" });
        return;
      }
      const profile = await loadProfile();
      const ownEmail = profile.sender.email || process.env.SMTP_USER;
      if (!ownEmail) {
        sendJson(response, 400, { error: "No email address found in profile or SMTP settings" });
        return;
      }
      try {
        const message = await mail.prepare(job, draft);
        message.to = ownEmail;
        message.subject = `[TEST APPLICATION] ${message.subject}`;
        const messageId = await mail.send(message);
        sendJson(response, 200, { success: true, messageId, sentTo: ownEmail });
      } catch (error) {
        sendJson(response, 502, { error: (error as Error).message });
      }
      return;
    }

    if (action === "/form-answers" && (method === "GET" || method === "POST")) {
      try {
        const answers = await generateFormAnswers(job);
        sendJson(response, 200, answers);
      } catch (error) {
        sendJson(response, 500, { error: (error as Error).message });
      }
      return;
    }

    if (action === "/followup/send" && method === "POST") {
      if (!job.contactEmail) {
        sendJson(response, 400, { error: "This opening has no direct recruiter email address" });
        return;
      }
      if (job.appliedVia === "link") {
        sendJson(response, 400, { error: "This was submitted as a link application with no email recipient" });
        return;
      }
      const daysWaiting = job.sentAt ? Math.floor((Date.now() - Date.parse(job.sentAt)) / 86_400_000) : 0;
      try {
        const nudge = await followup.compose(job, daysWaiting);
        const nudgeDraft = {
          subject: nudge.subject,
          emailBody: nudge.body,
          coverLetter: "",
          generatedBy: "template" as const,
          generatedAt: new Date().toISOString(),
        };
        const message = await mail.prepare(job, nudgeDraft);

        if (!mail.sendingAllowed()) {
          sendJson(response, 403, { error: "Sending is disarmed (ALLOW_SEND is not 1)" });
          return;
        }

        await mail.send(message);
        if (job.contactEmail) {
          await sentlog.record(job.contactEmail);
        }
        const updated = await store.update(job.id, {
          followUpSentAt: new Date().toISOString(),
        });
        sendJson(response, 200, { success: true, job: await jobDetail(updated), subject: nudge.subject });
      } catch (error) {
        sendJson(response, 502, { error: (error as Error).message });
      }
      return;
    }

    if (action === "/cover" && method === "POST") {
      // The cover letter is never emailed and costs more than half the
      // generation time, so it is generated only when asked for, merged onto
      // the existing draft rather than replacing it.
      const result = await draftJob(job, { force: true, fields: ["cover"], merge: true });
      sendJson(response, 200, { ...(await jobDetail((await store.get(job.id))!)), attempts: result.attempts });
      return;
    }

    if (action === "/whatsapp" && method === "POST") {
      const body = await readJsonBody(request);
      const draft = await readDraft(job.id);
      if (!draft) {
        sendJson(response, 400, { error: "no draft yet — generate one first" });
        return;
      }

      let prepared: whatsapp.PreparedWhatsApp;
      try {
        prepared = await whatsapp.prepare(job, draft);
      } catch (error) {
        sendJson(response, 400, { error: (error as Error).message });
        return;
      }

      // "opened" records that you used the click-to-chat link, since the send
      // itself happens inside WhatsApp and we cannot observe it.
      if (body.mode === "opened") {
        const updated = await store.update(job.id, {
          whatsappSentAt: new Date().toISOString(),
        });
        sendJson(response, 200, { mode: "opened", job: updated });
        return;
      }

      if (body.mode === "api") {
        if (!mail.sendingAllowed()) {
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
          });
          sendJson(response, 200, { mode: "api", sid, job: updated });
        } catch (error) {
          const reason = (error as Error).message;
          await store.update(job.id, { lastError: reason });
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

const server = createServer((request, response) => {
  if (!isAllowedHost(request)) {
    sendJson(response, 403, { error: "this server only accepts requests addressed to localhost" });
    return;
  }
  handle(request, response).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    // Log it. A 500 that only ever appears in the browser's network tab is a
    // failure you cannot debug — the concurrent-write bug hid here for exactly
    // that reason.
    console.error(`${request.method} ${request.url} failed: ${message}`);
    if (error instanceof Error && error.stack) console.error(error.stack);
    if (!response.headersSent) sendJson(response, 500, { error: message });
    else response.end();
  });
});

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

server.listen(PORT, HOST, () => {
  console.log(`jopapplier UI  →  http://${HOST}:${PORT}`);
  console.log(
    mail.sendingAllowed()
      ? "sending is ARMED (ALLOW_SEND=1) — the Send button will really send"
      : "sending is disarmed (ALLOW_SEND is not 1) — Send will refuse; Preview always works",
  );
  /**
   * Credential problems are reported at startup, not at the first send.
   *
   * A placeholder password fails with the same opaque 535 as a wrong one, and finding that out
   * partway through a batch is the worst possible moment. Deliberately not a refusal to boot:
   * drafting letters and working the link queue need no mail at all, so a tracker that will
   * not start because SMTP is unset would be worse than one that simply cannot send.
   */
  const credentials = mail.credentialProblem();
  if (credentials) {
    console.log(`\n  ! ${credentials}`);
    console.log("    Drafting and applying by link still work — only sending is disabled.");
  }
  startAutoFetchScheduler();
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
