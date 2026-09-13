import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import dotenv from "dotenv";
import { draftForProfile } from "./draft/template.js";
import * as feed from "./feed.js";
import { ENV_FILE, ROOT } from "./paths.js";
import type { Profile } from "./profile.js";
import type { JobRecord } from "./types.js";

/**
 * The public job board.
 *
 * A deliberately separate program from src/server.ts, and the separation is the
 * security model rather than a tidiness preference. The personal tool can send
 * email, read a mailbox and rewrite a tracker; this one imports **none** of those
 * modules, so no route here — however carelessly written later — can reach
 * anyone's credentials, inbox or applications. The only data it can read is the
 * shared feed of openings.
 *
 * What a visitor gets: the list of current openings, and a letter written from a
 * CV they paste. What they do with it is theirs — the app opens their own mail
 * client with the letter prefilled, or opens the listing. Nothing is sent from
 * here, so there is no credential to store and no way for this to become a bulk
 * mailer.
 *
 * What is stored about a visitor: nothing. The CV arrives in the request that
 * needs it and is gone when the response is written. It is never logged, never
 * written to disk, and there are no accounts.
 */

dotenv.config({ path: ENV_FILE, quiet: true });

const PORT = Number(process.env.PUBLIC_PORT ?? 4400);
// 0.0.0.0 on purpose: this one is meant to be reachable. The personal server
// stays on 127.0.0.1.
const HOST = process.env.PUBLIC_HOST ?? "0.0.0.0";
const UI_FILE = join(ROOT, "ui", "public.html");

/**
 * A limit to stop abuse, not to ration a scarce resource.
 *
 * Set at 6/minute when this was going to call the model. It writes from templates
 * instead — instant, no model, no outbound request — so the cost of a letter is a
 * few string substitutions. Six was low enough that a visitor clicking through half
 * a dozen roles hit the wall, and behind NAT a shared address would lock out
 * everyone on it.
 */
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_LETTERS = 40;
const MAX_CV_CHARS = 20_000;

const buckets = new Map<string, number[]>();

function clientKey(request: IncomingMessage): string {
  // Behind a proxy the socket address is the proxy, so prefer the forwarded one.
  const forwarded = request.headers["x-forwarded-for"];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(",")[0];
  return (first ?? request.socket.remoteAddress ?? "unknown").trim();
}

function withinRate(key: string): boolean {
  const now = Date.now();
  const hits = (buckets.get(key) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
  if (hits.length >= RATE_MAX_LETTERS) {
    buckets.set(key, hits);
    return false;
  }
  hits.push(now);
  buckets.set(key, hits);
  return true;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  response.end(text);
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    // A CV is text. Anything much larger is not a CV.
    if (size > 200_000) throw new Error("that request is too large");
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new Error("the request body was not valid JSON");
  }
}

const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/**
 * Builds a profile from what the visitor typed.
 *
 * Nothing here is read from disk. answers.md is deliberately empty for a visitor:
 * the claim guards then keep their letter from stating a notice period, visa
 * status, relocation or salary — none of which this app could possibly know about
 * a stranger.
 */
function visitorProfile(body: Record<string, unknown>): Profile | undefined {
  const name = str(body.name);
  const email = str(body.email);
  const cv = str(body.cv).slice(0, MAX_CV_CHARS);
  if (!name || !cv) return undefined;
  return {
    cv,
    answers: "",
    sender: { name, email, phone: str(body.phone) || undefined },
    cvAttachment: undefined,
  };
}

/** A feed listing, shaped as the letter writer expects a job to look. */
function asJob(listing: feed.FeedJob): JobRecord {
  return {
    id: listing.id,
    company: listing.company,
    role: listing.role,
    contactEmail: listing.contactEmail,
    location: listing.location,
    notes: listing.excerpt.slice(0, 600),
    applyUrl: listing.applyUrl,
    status: "NEW",
    addedAt: listing.firstSeen,
    source: "public-feed",
  };
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const path = url.pathname;
  const method = request.method ?? "GET";

  if (path === "/" && method === "GET") {
    const html = await readFile(UI_FILE, "utf8");
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      // No inline sources beyond this file, no remote anything.
      "content-security-policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
        "img-src data:; connect-src 'self'; form-action 'none'; base-uri 'none'",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    response.end(html);
    return;
  }

  if (path === "/api/jobs" && method === "GET") {
    const current = await feed.getFeed();
    const jobs = feed.search(current, {
      q: url.searchParams.get("q") ?? undefined,
      remoteOnly: url.searchParams.get("remote") === "1",
      emailOnly: url.searchParams.get("email") === "1",
      limit: Number(url.searchParams.get("limit") ?? 200),
    });
    sendJson(response, 200, {
      jobs,
      total: current.jobs.length,
      fetchedAt: current.fetchedAt,
      source: current.source,
      withEmail: current.jobs.filter((j) => j.contactEmail).length,
      remote: current.jobs.filter((j) => j.remote).length,
    });
    return;
  }

  // A letter, written from the visitor's own CV. Not stored, not logged.
  if (path === "/api/letter" && method === "POST") {
    if (!withinRate(clientKey(request))) {
      sendJson(response, 429, {
        error: `that is more than ${RATE_MAX_LETTERS} letters a minute — give it a moment`,
      });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      sendJson(response, 400, { error: (error as Error).message });
      return;
    }

    const profile = visitorProfile(body);
    if (!profile) {
      sendJson(response, 400, { error: "a name and a CV are needed to write a letter" });
      return;
    }
    const current = await feed.getFeed();
    const listing = feed.find(current, str(body.jobId));
    if (!listing) {
      sendJson(response, 404, { error: "that opening is no longer in the list" });
      return;
    }

    try {
      // The template path, not the model: instant, unlimited and free, where a
      // shared model manages 9.4 letters a minute for everyone put together.
      const draft = await draftForProfile(profile, asJob(listing));
      sendJson(response, 200, {
        subject: draft.subject,
        body: draft.emailBody,
        job: {
          id: listing.id,
          company: listing.company,
          role: listing.role,
          contactEmail: listing.contactEmail,
          applyUrl: listing.applyUrl,
          sourceUrl: listing.sourceUrl,
        },
      });
    } catch (error) {
      sendJson(response, 500, { error: (error as Error).message });
    }
    return;
  }

  sendJson(response, 404, { error: `no route for ${method} ${path}` });
}

const server = createServer((request, response) => {
  handle(request, response).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`${request.method} ${request.url} failed: ${message}`);
    if (!response.headersSent) sendJson(response, 500, { error: "something went wrong" });
    else response.end();
  });
});

server.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use. Start on another with PUBLIC_PORT=4401.`);
    process.exit(1);
  }
  console.error(`Server error: ${error.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`jopapplier board  →  http://${HOST}:${PORT}`);
  console.log("public: serves the shared job feed and writes letters. It cannot send mail,");
  console.log("read a mailbox, or reach anyone's tracker — those modules are not imported here.");
  void feed.getFeed().then(
    (f) => console.log(`feed: ${f.jobs.length} openings from ${f.source}`),
    (e) => console.warn(`feed unavailable at start: ${(e as Error).message}`),
  );
});
