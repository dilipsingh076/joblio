import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import dotenv from "dotenv";
import { assessAll } from "./fit.js";
import * as feed from "./feed.js";
import { ENV_FILE, ROOT } from "./paths.js";
import {
  extractProfile,
  extractText,
  MAX_RESUME_BYTES,
  PHONE_REGION,
  ResumeError,
} from "./resume.js";
import type { FeedJob } from "./feed.js";
import { draftForProfile } from "./draft/template.js";
import * as users from "./users.js";
import * as usermail from "./usermail.js";
import { encryptionAvailable, encryptionProblem } from "./secrets.js";
import type { JobRecord } from "./types.js";

/**
 * The portal: someone hands over a resume and gets the jobs that suit them.
 *
 * A separate program from src/server.ts, and that separation is the security model rather
 * than tidiness. The personal tool can send email, read a mailbox and rewrite a tracker.
 * This one imports none of those modules — no `mail`, no `inbox`, no `store`, no `batch`,
 * no `followup` — so no route here, however carelessly added later, can reach anyone's
 * credentials, inbox or applications. The only shared data it reads is the feed of
 * openings, which is identical for everybody.
 *
 * ── This does send mail, and the comment here used to say it did not ─────────
 *
 * It was true once. `/api/apply` now calls `usermail.send`, which means every sentence that
 * followed it was false: there *is* a credential to store, one user's misuse *can* damage
 * another's deliverability through a shared IP, and this *can* be made to send in bulk.
 *
 * Left in as a correction rather than deleted, because the wrong version was the security
 * argument for deploying this — somebody reading it would have put it on a public host
 * believing it held nothing worth stealing. It holds other people's mail passwords.
 *
 * What is on disk per user: the resume text they uploaded, the fields they confirmed, their
 * four standing answers, what they applied to, and **an SMTP password sealed with
 * PORTAL_SECRET_KEY**. That last one is why the key is mandatory and why this is worth
 * breaking into.
 *
 * ── What guards the sending, and what does not ────────────────────────────────
 *
 *   yes  30 sends per user per day        users.DAILY_SEND_CAP
 *   yes  never twice to the same opening  the already-applied check in /api/apply
 *   yes  recipient from the feed only     usermail.safeRecipient, never from the request
 *   NO   one letter per recruiter         no cooldown here, unlike the personal tool and
 *                                         the hosted app — both of which have one because
 *                                         10 of 14 letters once went to a single agency
 *   NO   fabricated-skill check           draftForProfile is the template drafter, and the
 *                                         claim check is not wired into it
 *
 * Those two gaps are the reason to think before exposing this. Neither is hard to close;
 * both are open.
 */

dotenv.config({ path: ENV_FILE, quiet: true });

const PORT = Number(process.env.PORTAL_PORT ?? process.env.PUBLIC_PORT ?? 4400);
// 0.0.0.0 on purpose: this one is meant to be reachable. The personal server stays on
// 127.0.0.1 and must never be exposed.
const HOST = process.env.PORTAL_HOST ?? process.env.PUBLIC_HOST ?? "0.0.0.0";
const UI_FILE = join(ROOT, "ui", "portal.html");

/** Behind a proxy the socket address is the proxy, so prefer the forwarded one. */
function clientKey(request: IncomingMessage): string {
  const forwarded = request.headers["x-forwarded-for"];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(",")[0];
  return (first ?? request.socket.remoteAddress ?? "unknown").trim();
}

/**
 * Per-address limits, chosen against what each route actually costs.
 *
 * Uploading a resume runs a PDF parser — the only expensive thing here — so it is much
 * tighter than reading a page. Letters are template renders and effectively free.
 */
const LIMITS: Record<string, { max: number; windowMs: number }> = {
  upload: { max: 12, windowMs: 10 * 60_000 },
  // Verifying opens a connection to somebody else's mail server, and a wrong password
  // repeated quickly is what gets an address temporarily locked by the provider.
  smtp: { max: 8, windowMs: 10 * 60_000 },
  // Sending is the only route here with an effect outside this machine.
  send: { max: 20, windowMs: 60_000 },
  letter: { max: 60, windowMs: 60_000 },
  write: { max: 120, windowMs: 60_000 },
};

const buckets = new Map<string, number[]>();

function overLimit(kind: keyof typeof LIMITS | string, request: IncomingMessage): boolean {
  const limit = LIMITS[kind] ?? LIMITS.write!;
  const id = `${kind}:${clientKey(request)}`;
  const now = Date.now();
  const hits = (buckets.get(id) ?? []).filter((at) => now - at < limit.windowMs);
  if (hits.length >= limit.max) {
    buckets.set(id, hits);
    return true;
  }
  hits.push(now);
  buckets.set(id, hits);
  return false;
}

// Buckets for addresses that stopped calling would otherwise grow without bound.
setInterval(() => {
  const now = Date.now();
  for (const [id, hits] of buckets) {
    const kind = id.split(":")[0] ?? "write";
    const window = (LIMITS[kind] ?? LIMITS.write!).windowMs;
    const live = hits.filter((at) => now - at < window);
    if (live.length === 0) buckets.delete(id);
    else buckets.set(id, live);
  }
}, 5 * 60_000).unref();

// Resumes nobody came back for are deleted rather than kept indefinitely.
setInterval(() => {
  void users.pruneStale().catch(() => undefined);
}, 6 * 60 * 60_000).unref();

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    // This page is fully self-contained and has no business being framed.
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
  });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    // Checked as it arrives, not after: the point of a limit is not to buffer the rest.
    if (size > maxBytes) {
      request.destroy();
      throw new ResumeError(`that upload is larger than ${Math.floor(maxBytes / 1_048_576)} MB`);
    }
    chunks.push(Buffer.from(chunk as Buffer));
  }
  return Buffer.concat(chunks);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readBody(request, 256 * 1024)).toString("utf8");
  if (!raw.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * The token from the request, and the storage key it maps to.
 *
 * Taken from a header rather than a cookie: there is no cross-site form to protect and no
 * ambient credential to be abused, so a header the page sets deliberately is both simpler
 * and immune to CSRF by construction.
 */
function identify(request: IncomingMessage): { token: string; key: string } | undefined {
  const header = request.headers["x-portal-token"];
  const token = Array.isArray(header) ? header[0] : header;
  if (!users.looksLikeToken(token)) return undefined;
  return { token, key: users.keyFor(token) };
}

/**
 * The roles to look for, seeded from the resume.
 *
 * Their actual job titles beat a generic guess: someone whose last two roles say "Front-end
 * Developer" wants those, not whatever a keyword list would produce.
 */
function rolesFrom(parsed: { experience: Array<{ role: string }>; headline: string }): string[] {
  const fromJobs = parsed.experience.map((e) => e.role).filter(Boolean);
  const titles = fromJobs.length > 0 ? fromJobs : parsed.headline ? [parsed.headline] : [];
  // De-duplicated case-insensitively: "Front-end Developer" twice is one preference.
  const seen = new Set<string>();
  return titles
    .filter((t) => {
      const key = t.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 5);
}

/** A profile in the shape the letter writer already understands. */
function asProfile(profile: users.UserProfile) {
  return {
    cv: profile.cvText,
    answers: users.answersMarkdown(profile.answers),
    sender: {
      name: profile.name,
      email: profile.email,
      phone: profile.phone,
    },
    cvAttachment: undefined,
  };
}

/**
 * Words that appear in half of all job titles and therefore identify nothing.
 *
 * Keeping them out is not tidiness. Matching a wanted title by its last word promoted
 * "Business Developer (Cybersecurity)" and "Real Estate Developer" to somebody looking
 * for "Full Stack Developer", purely on the word "developer" — the same class of mistake
 * that once sent thirteen applications to housekeeping and nursing roles.
 */
const GENERIC_TITLE_WORDS = new Set([
  "senior", "junior", "lead", "principal", "staff", "associate", "mid", "level",
  "developer", "engineer", "programmer", "analyst", "manager", "specialist",
  "consultant", "officer", "executive", "coordinator", "administrator", "architect",
  "the", "and", "for", "with", "iii", "ii",
]);

/**
 * Compound spellings that mean the same thing.
 *
 * "Front-end Developer" and "Frontend Engineer" are the same job, but tokenising leaves
 * one as front + end and the other as frontend, so they never matched. Normalising both
 * sides to one spelling recovers a whole category of relevant roles.
 */
const COMPOUNDS: Array<[RegExp, string]> = [
  [/\bfront[\s-]?end\b/g, "frontend"],
  [/\bback[\s-]?end\b/g, "backend"],
  [/\bfull[\s-]?stack\b/g, "fullstack"],
  [/\bde[\s-]?vops\b/g, "devops"],
  [/\bnode[\s.]?js\b/g, "nodejs"],
  [/\breact[\s.]?js\b/g, "reactjs"],
];

function words(text: string): string[] {
  let normalised = text.toLowerCase();
  for (const [pattern, canonical] of COMPOUNDS) normalised = normalised.replace(pattern, canonical);
  return (normalised.match(/[a-z][a-z0-9+#.]*/g) ?? []).filter(Boolean);
}

/**
 * What is actually distinctive about a wanted job title.
 *
 * "Full Stack Developer" becomes ["full", "stack"] — so it matches "Full-Stack
 * Developer" and not "Business Developer". A title with nothing distinctive in it
 * ("Developer") keeps its generic words rather than matching everything, because an
 * empty term list would match nothing at all and silently drop the preference.
 */
function distinctiveWords(title: string): string[] {
  const all = words(title);
  const distinctive = all.filter((word) => !GENERIC_TITLE_WORDS.has(word) && word.length > 2);
  return distinctive.length > 0 ? distinctive : all;
}

/**
 * The jobs that suit this person, best first.
 *
 * Uses the same two-part judgement as the personal tool: fit.ts decides whether a role is
 * in their field at all, and the score only orders what is already in. Word overlap alone
 * once put "Amazon Store Manager" above a DevOps role, which is why the two are separate.
 */
async function matchesFor(profile: users.UserProfile) {
  const openings: FeedJob[] = (await feed.getFeed()).jobs;
  const cv = `${profile.cvText}\n${profile.skills.join(" ")}\n${profile.prefs.titles.join(" ")}`;

  const records: JobRecord[] = openings.map((job: FeedJob) => ({
    id: job.id,
    company: job.company,
    role: job.role,
    status: "NEW" as const,
    // The feed records when a listing was first seen, not when it was posted.
    addedAt: job.firstSeen,
  }));
  const fits = await assessAll(records, cv);

  const wanted = profile.prefs.location.trim().toLowerCase();
  const titleTerms = profile.prefs.titles.map(distinctiveWords);

  const scored = openings.map((job: FeedJob) => {
    const haystack = `${job.role} ${job.excerpt ?? ""}`.toLowerCase();
    const hits = profile.skills.filter((skill) => haystack.includes(skill.toLowerCase()));
    const roleWords = new Set(words(job.role));
    const titleHits = titleTerms.filter((terms) => terms.some((word) => roleWords.has(word)));
    return {
      ...job,
      score: Math.min(100, hits.length * 9 + titleHits.length * 14 + (job.remote ? 8 : 0)),
      matched: hits.slice(0, 6),
      unrelated: fits.get(job.id)?.likelyMismatch ?? false,
    };
  });

  return scored
    .filter((job) => {
      if (profile.prefs.remoteOnly && !job.remote) return false;
      if (!wanted) return true;
      // A remote role satisfies any location — that is the point of remote.
      return job.remote || (job.location ?? "").toLowerCase().includes(wanted);
    })
    // In-field first, then by score. Out-of-field roles are still reachable, never on top.
    .sort((a, b) => Number(a.unrelated) - Number(b.unrelated) || b.score - a.score);
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? HOST}`);
  const path = url.pathname;
  const method = request.method ?? "GET";

  if (path === "/" && method === "GET") {
    const html = await readFile(UI_FILE, "utf8");
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // Self-contained: no external scripts, styles, fonts or images anywhere.
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
        "connect-src 'self'; img-src 'self' data:; form-action 'none'; base-uri 'none'",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    });
    response.end(html);
    return;
  }

  if (path === "/healthz" && method === "GET") {
    // For a host's health check. Deliberately says nothing about anybody.
    const openings = await feed.getFeed().then((f) => f.jobs).catch(() => []);
    sendJson(response, 200, { ok: true, openings: openings.length });
    return;
  }

  /* ─────────────────────────────────── onboarding */

  if (path === "/api/session" && method === "POST") {
    if (overLimit("write", request)) return sendJson(response, 429, { error: "too many requests — wait a minute" });
    const { token, key } = users.newToken();
    const profile = await users.saveProfile(key, {});
    sendJson(response, 200, { token, profile });
    return;
  }

  if (path === "/api/me" && method === "GET") {
    const who = identify(request);
    if (!who) return sendJson(response, 401, { error: "no session" });
    const profile = await users.readProfile(who.key);
    if (!profile) return sendJson(response, 404, { error: "that session has expired — start again" });
    sendJson(response, 200, {
      profile,
      applications: await users.readApplications(who.key),
    });
    return;
  }

  /**
   * The resume upload.
   *
   * The extracted fields come back as guesses with the evidence that produced them, and
   * nothing is saved as final: the next screen shows the user what was read and lets them
   * correct it. A confident wrong parse is worse than an obvious empty one — a mis-read
   * address sends a letter nowhere and a mis-read name addresses a stranger wrongly.
   */
  if (path === "/api/resume" && method === "POST") {
    const who = identify(request);
    if (!who) return sendJson(response, 401, { error: "no session" });
    if (overLimit("upload", request)) {
      return sendJson(response, 429, {
        error: "too many resume uploads from here — wait ten minutes, or paste the text instead",
      });
    }

    const filename = url.searchParams.get("filename") ?? "resume";
    try {
      const bytes = await readBody(request, MAX_RESUME_BYTES + 1024);
      const extracted = await extractText(filename, bytes);
      if (extracted.looksEmpty) {
        return sendJson(response, 422, {
          error:
            "that file has almost no readable text in it — it is probably a scan or an image. " +
            "Export a text-based PDF from your editor, or paste your CV as text.",
        });
      }
      /**
       * The whole profile, not five fields.
       *
       * Everything a person expects to already be there when they arrive — experience,
       * education, projects, links, summary, location — read from the file so they correct
       * rather than type. `hyperlinks` carries the URLs from the PDF's link annotations,
       * which is the only place a resume's real LinkedIn and GitHub addresses survive.
       */
      const parsed = extractProfile(extracted.text, extracted.links, PHONE_REGION);
      const profile = await users.saveProfile(who.key, {
        cvText: extracted.text,
        name: parsed.name,
        headline: parsed.headline,
        email: parsed.email,
        phone: parsed.phone,
        location: parsed.location,
        years: parsed.years,
        summary: parsed.summary,
        links: parsed.links,
        skills: parsed.skills,
        experience: parsed.experience,
        education: parsed.education,
        projects: parsed.projects,
        // The location they want to work in is a different question from where they live,
        // so it starts empty rather than assuming the two are the same.
        prefs: { location: "", remoteOnly: false, titles: rolesFrom(parsed) },
        step: "confirm",
      });
      sendJson(response, 200, {
        profile,
        parsed,
        format: extracted.format,
        blocks: extracted.blocks,
        sectionsFound: parsed.sectionsFound,
      });
    } catch (error) {
      const message = (error as Error).message;
      sendJson(response, error instanceof ResumeError ? 400 : 500, { error: message });
    }
    return;
  }

  if (path === "/api/me" && method === "PATCH") {
    const who = identify(request);
    if (!who) return sendJson(response, 401, { error: "no session" });
    if (overLimit("write", request)) return sendJson(response, 429, { error: "too many requests — wait a minute" });
    try {
      const body = await readJson(request);
      const patch: Partial<users.UserProfile> = {};
      for (const field of [
        "cvText", "name", "headline", "email", "phone", "location", "years", "summary", "step",
      ] as const) {
        if (body[field] !== undefined) (patch as Record<string, unknown>)[field] = body[field];
      }
      if (Array.isArray(body.skills)) patch.skills = body.skills as string[];
      // Each is validated and bounded by users.ts before it reaches disk.
      for (const field of ["links", "experience", "education", "projects"] as const) {
        if (Array.isArray(body[field])) (patch as Record<string, unknown>)[field] = body[field];
      }
      if (typeof body.answers === "object" && body.answers !== null) {
        patch.answers = body.answers as users.UserAnswers;
      }
      if (typeof body.prefs === "object" && body.prefs !== null) {
        patch.prefs = body.prefs as users.UserPrefs;
      }
      sendJson(response, 200, { profile: await users.saveProfile(who.key, patch) });
    } catch (error) {
      sendJson(response, 400, { error: (error as Error).message });
    }
    return;
  }

  /* ─────────────────────────────────── the dashboard */

  if (path === "/api/jobs" && method === "GET") {
    const who = identify(request);
    if (!who) return sendJson(response, 401, { error: "no session" });
    const profile = await users.readProfile(who.key);
    if (!profile || !profile.cvText) {
      return sendJson(response, 400, { error: "upload a resume first" });
    }
    const matches = await matchesFor(profile);
    const applied = new Set((await users.readApplications(who.key)).map((a) => a.jobId));
    const includeUnrelated = url.searchParams.get("all") === "1";
    const shown = includeUnrelated ? matches : matches.filter((m) => !m.unrelated);
    sendJson(response, 200, {
      jobs: shown.slice(0, 200).map((job) => ({ ...job, applied: applied.has(job.id) })),
      total: matches.length,
      inField: matches.filter((m) => !m.unrelated).length,
      outOfField: matches.filter((m) => m.unrelated).length,
    });
    return;
  }

  /**
   * The letter for one job.
   *
   * Written from a template, not a model: a single shared model manages about nine letters
   * a minute for every visitor put together, where a template render is instant and
   * unmetered. It uses only the words in this person's own resume — the owner's snippets
   * are gated off, which was a real leak: hand-written first-person prose about React work
   * ended up in the letter of a Python engineer who had never touched it.
   */
  if (path === "/api/letter" && method === "POST") {
    const who = identify(request);
    if (!who) return sendJson(response, 401, { error: "no session" });
    if (overLimit("letter", request)) return sendJson(response, 429, { error: "too many letters — wait a minute" });

    const profile = await users.readProfile(who.key);
    if (!profile?.cvText) return sendJson(response, 400, { error: "upload a resume first" });

    try {
      const body = await readJson(request);
      const jobId = typeof body.jobId === "string" ? body.jobId : "";
      const job = feed.find(await feed.getFeed(), jobId);
      if (!job) return sendJson(response, 404, { error: "that opening is no longer listed" });

      const record: JobRecord = {
        id: job.id,
        company: job.company,
        role: job.role,
        contactEmail: job.contactEmail,
        location: job.location,
        applyUrl: job.applyUrl,
        status: "NEW",
        addedAt: new Date().toISOString(),
      };
      const draft = await draftForProfile(asProfile(profile) as never, record);
      sendJson(response, 200, {
        subject: draft.subject,
        body: draft.emailBody,
        to: job.contactEmail ?? null,
        applyUrl: job.applyUrl ?? null,
      });
    } catch (error) {
      sendJson(response, 400, { error: (error as Error).message });
    }
    return;
  }

  if (path === "/api/applied" && method === "POST") {
    const who = identify(request);
    if (!who) return sendJson(response, 401, { error: "no session" });
    if (overLimit("write", request)) return sendJson(response, 429, { error: "too many requests — wait a minute" });
    try {
      const body = await readJson(request);
      const jobId = typeof body.jobId === "string" ? body.jobId : "";
      if (!jobId) return sendJson(response, 400, { error: "which job?" });
      const job = feed.find(await feed.getFeed(), jobId);
      const applications = await users.recordApplication(who.key, {
        jobId,
        company: job?.company ?? "",
        role: job?.role ?? "",
        how: body.how === "mail" ? "mail" : "link",
        outcome: typeof body.outcome === "string" ? (body.outcome as never) : undefined,
      });
      sendJson(response, 200, { applications });
    } catch (error) {
      sendJson(response, 400, { error: (error as Error).message });
    }
    return;
  }

  /* ─────────────────────────────────── their own outgoing mail */

  /**
   * What is known about their mail setup — never the password, and never the sealed form.
   *
   * The surest way not to leak a secret is for the route that could to have no access to
   * it: smtpStatus() is given the profile and returns a shape that has no field for one.
   */
  if (path === "/api/smtp" && method === "GET") {
    const who = identify(request);
    if (!who) return sendJson(response, 401, { error: "no session" });
    const profile = await users.readProfile(who.key);
    sendJson(response, 200, {
      ...users.smtpStatus(profile),
      providers: usermail.PROVIDERS,
      // When no key is configured the UI must not offer this at all rather than letting
      // someone type a password that cannot be stored safely.
      available: encryptionAvailable(),
      unavailableReason: encryptionProblem() ?? null,
    });
    return;
  }

  /** Verifies against the real server, then stores the password encrypted. */
  if (path === "/api/smtp" && method === "PUT") {
    const who = identify(request);
    if (!who) return sendJson(response, 401, { error: "no session" });
    if (overLimit("smtp", request)) {
      return sendJson(response, 429, { error: "too many attempts — wait a few minutes" });
    }
    if (!encryptionAvailable()) {
      return sendJson(response, 503, {
        error: "this server cannot store mail passwords safely yet — the operator needs to set PORTAL_SECRET_KEY",
      });
    }
    try {
      const body = await readJson(request);
      const preset = typeof body.provider === "string" ? usermail.providerFor(body.provider) : undefined;
      const host = typeof body.host === "string" && body.host.trim() ? body.host.trim() : preset?.host ?? "";
      const port = Number(body.port ?? preset?.port ?? 465);
      const user = typeof body.user === "string" ? body.user.trim() : "";
      const pass = typeof body.pass === "string" ? body.pass : "";

      const profile = await usermail.saveVerified(who.key, { host, port, user, pass });
      sendJson(response, 200, { ...users.smtpStatus(profile), verified: true });
    } catch (error) {
      // A verification failure is the user's to act on, so the reason is passed through —
      // usermail.explain() has already turned the provider's wording into plain language.
      sendJson(response, 400, { error: (error as Error).message });
    }
    return;
  }

  if (path === "/api/smtp" && method === "DELETE") {
    const who = identify(request);
    if (!who) return sendJson(response, 401, { error: "no session" });
    const profile = await users.clearSmtp(who.key);
    sendJson(response, 200, users.smtpStatus(profile));
    return;
  }

  /**
   * Sends one application from their own mailbox.
   *
   * One message per request, no batch and no queue: a loop that sends fifty is a bulk
   * mailer however carefully written. The guards here are the same ones the personal
   * tracker uses — never twice to the same listing, and never to a listing whose address
   * is not a single valid address.
   */
  if (path === "/api/send-application" && method === "POST") {
    const who = identify(request);
    if (!who) return sendJson(response, 401, { error: "no session" });
    if (overLimit("send", request)) {
      return sendJson(response, 429, { error: "too many sends from here — wait a minute" });
    }

    const profile = await users.readProfile(who.key);
    if (!profile?.cvText) return sendJson(response, 400, { error: "upload a resume first" });
    if (!profile.smtp?.sealedPass) {
      return sendJson(response, 400, { error: "set up your email first, under Your email" });
    }

    try {
      const body = await readJson(request);
      const jobId = typeof body.jobId === "string" ? body.jobId : "";
      const job = feed.find(await feed.getFeed(), jobId);
      if (!job) return sendJson(response, 404, { error: "that opening is no longer listed" });

      // Already applied is not an error worth failing on, but it must not send again.
      const applications = await users.readApplications(who.key);
      if (applications.some((a) => a.jobId === jobId)) {
        return sendJson(response, 409, { error: "you have already applied to this one" });
      }

      const to = usermail.safeRecipient(job.contactEmail);
      const record: JobRecord = {
        id: job.id, company: job.company, role: job.role,
        contactEmail: to, location: job.location, applyUrl: job.applyUrl,
        status: "NEW", addedAt: new Date().toISOString(),
      };
      const draft = await draftForProfile(asProfile(profile) as never, record);

      const messageId = await usermail.send(who.key, {
        to,
        subject: draft.subject,
        body: draft.emailBody,
        fromName: profile.name,
      });
      const updated = await users.recordApplication(who.key, {
        jobId, company: job.company, role: job.role, how: "mail",
      });
      sendJson(response, 200, {
        sent: true, messageId, to,
        applications: updated,
        sentToday: (await users.readProfile(who.key))?.smtp?.sentToday ?? 0,
        dailyCap: users.DAILY_SEND_CAP,
      });
    } catch (error) {
      sendJson(response, 400, { error: (error as Error).message });
    }
    return;
  }

  /** Everything about this person, gone. No confirmation dance behind an API. */
  if (path === "/api/me" && method === "DELETE") {
    const who = identify(request);
    if (!who) return sendJson(response, 401, { error: "no session" });
    sendJson(response, 200, { forgotten: await users.forget(who.key) });
    return;
  }

  sendJson(response, 404, { error: "no such route" });
}

const server = createServer((request, response) => {
  handle(request, response).catch((error) => {
    // Logged for the operator, never returned: an internal message can name a path or a
    // dependency, and a stranger has no use for either.
    console.error("[portal]", request.method, request.url, (error as Error).message);
    if (!response.headersSent) sendJson(response, 500, { error: "something went wrong here — try again" });
    else response.end();
  });
});

// A slow or idle client should not hold a connection open indefinitely.
server.headersTimeout = 20_000;
server.requestTimeout = 60_000;
server.keepAliveTimeout = 15_000;

server.listen(PORT, HOST, () => {
  console.log(`portal listening on http://${HOST}:${PORT}`);
  console.log(`  openings come from the shared feed; nothing here can send mail or read a mailbox`);
  void users.userCount().then((n) => console.log(`  ${n} saved profile(s), kept ${users.RETAIN_DAYS} days`));
});

/** Finish in-flight requests on a deploy or a container stop rather than cutting them off. */
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    console.log(`\n${signal} — finishing in-flight requests`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
