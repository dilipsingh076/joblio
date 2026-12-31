import type { IncomingMessage, ServerResponse } from "node:http";
import { isHosted } from "../auth.js";
import { loadProfile } from "../profile.js";
import * as store from "../store.js";
import * as client from "./client.js";
import * as guard from "./guard.js";
import { LinkedInLimitError } from "./guard.js";
import * as session from "./session.js";
import { LinkedInSetupError } from "./session.js";
import { LinkedInResponseError } from "./vendor/linkedin-errors.js";

/**
 * /api/linkedin/* for the local UI.
 *
 * These routes can send invites and messages as you, so they refuse any request a web page could
 * forge: a POST must be JSON (a cross-site page cannot send that without a CORS preflight, which
 * this server never answers) and must not carry a foreign Origin.
 */

type Helpers = {
  sendJson: (response: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: (request: IncomingMessage) => Promise<Record<string, unknown>>;
};

function crossSite(request: IncomingMessage): boolean {
  const site = request.headers["sec-fetch-site"];
  return site === "cross-site" || site === "same-site";
}

function foreignRequest(request: IncomingMessage): string | undefined {
  const origin = request.headers.origin;
  if (typeof origin === "string" && origin !== "null") {
    try {
      const host = new URL(origin).hostname;
      if (host !== "127.0.0.1" && host !== "localhost") return "cross-site request refused";
    } catch {
      return "cross-site request refused";
    }
  }
  const type = request.headers["content-type"] ?? "";
  if (!type.toLowerCase().startsWith("application/json")) return "send JSON (content-type: application/json)";
  return undefined;
}

const string = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function statusFor(error: unknown): number {
  if (error instanceof LinkedInSetupError) return 409;
  if (error instanceof LinkedInLimitError) return 429;
  if (error instanceof LinkedInResponseError) return error.status === 401 ? 409 : 502;
  return 400;
}

/** Returns true when the request was a LinkedIn route and has been answered. */
export async function handleLinkedIn(
  path: string,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
  { sendJson, readJsonBody }: Helpers,
): Promise<boolean> {
  if (!path.startsWith("/api/linkedin/")) return false;
  if (isHosted()) {
    sendJson(response, 403, { error: "LinkedIn integration is disabled in hosted mode." });
    return true;
  }
  const route = path.slice("/api/linkedin/".length);

  // Even a read here makes a request to LinkedIn as you, so no other site may trigger one.
  if (crossSite(request)) {
    sendJson(response, 403, { error: "cross-site request refused" });
    return true;
  }
  if (method === "POST") {
    const refused = foreignRequest(request);
    if (refused) {
      sendJson(response, 403, { error: refused });
      return true;
    }
  }

  try {
    if (route === "status" && method === "GET") {
      sendJson(response, 200, { session: await session.status(), usage: await guard.usage() });
      return true;
    }
    if (route === "log" && method === "GET") {
      sendJson(response, 200, { entries: (await guard.history()).filter((e) => e.kind === "invite" || e.kind === "message") });
      return true;
    }
    if (route === "inbox" && method === "GET") {
      sendJson(response, 200, { threads: await client.inbox() });
      return true;
    }
    if (method !== "POST") return false;
    const body = await readJsonBody(request);

    if (route === "connect") {
      const liAt = string(body.liAt);
      const jsessionId = string(body.jsessionId);
      if (!liAt || !jsessionId) {
        sendJson(response, 400, { error: "liAt and jsessionId are required" });
        return true;
      }
      sendJson(response, 200, { session: await session.connect({ liAt, jsessionId, userAgent: string(body.userAgent) }) });
      return true;
    }
    if (route === "disconnect") {
      await session.disconnect();
      sendJson(response, 200, { session: await session.status() });
      return true;
    }
    if (route === "jobs") {
      const keywords = string(body.keywords) ?? process.env.LINKEDIN_JOB_KEYWORDS;
      if (!keywords) {
        sendJson(response, 400, { error: "keywords is required" });
        return true;
      }
      sendJson(
        response,
        200,
        await client.searchJobs({
          keywords,
          location: string(body.location) ?? process.env.LINKEDIN_JOB_LOCATION,
          remote: body.remote === true,
          limit: number(body.limit),
        }),
      );
      return true;
    }
    if (route === "people") {
      const preset = (string(body.preset) ?? "recruiters") as client.Preset;
      const keywords = string(body.keywords) ?? client.PRESETS[preset];
      if (!keywords || (!string(body.company) && !string(body.keywords))) {
        sendJson(response, 400, { error: "give company, keywords, or both" });
        return true;
      }
      sendJson(
        response,
        200,
        await client.searchPeople({ keywords, company: string(body.company), location: string(body.location), limit: number(body.limit) }),
      );
      return true;
    }
    if (route === "for-job") {
      const job = await store.get(string(body.jobId) ?? "");
      if (!job) {
        sendJson(response, 404, { error: "no such job" });
        return true;
      }
      const profile = await loadProfile();
      const found = await client.findAtCompany(job.company, (string(body.preset) ?? "recruiters") as client.Preset, number(body.limit) ?? 8);
      const people = found.people.map((person) => ({
        ...person,
        suggestedNote: client.inviteNote({
          firstName: person.name.split(/\s+/)[0],
          role: job.role,
          company: job.company,
          senderName: profile.sender.name || "",
        }),
      }));
      sendJson(response, 200, { ...found, people });
      return true;
    }
    if (route === "invite" || route === "message") {
      // The UI has to say the person saw what is being sent. Nothing goes out as a side effect.
      if (body.confirm !== true) {
        sendJson(response, 400, { error: "confirm: true is required — show the person what will be sent first" });
        return true;
      }
      const to = string(body.to);
      if (!to) {
        sendJson(response, 400, { error: "to is required" });
        return true;
      }
      const context = { jobId: string(body.jobId) };
      const result =
        route === "invite"
          ? await client.invite(to, string(body.note), context)
          : await client.message(to, string(body.text) ?? "", context);
      sendJson(response, 200, { ok: true, ...result, usage: await guard.usage() });
      return true;
    }
    return false;
  } catch (error) {
    sendJson(response, statusFor(error), { error: (error as Error).message });
    return true;
  }
}
