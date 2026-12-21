import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ProfileError,
  assertProfileExists,
  createCompanyProfile,
  listProfiles,
  readCompanyData,
  writeCompanyData,
} from "./profiles.js";

interface Helpers {
  sendJson: (response: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: (request: IncomingMessage) => Promise<Record<string, unknown>>;
}

/**
 * Handles `/api/profiles` and `/api/profiles/:id`.
 * Returns `true` when the request matched a profiles route and was answered.
 */
export async function handleProfiles(
  url: URL,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
  { sendJson, readJsonBody }: Helpers,
): Promise<boolean> {
  const path = url.pathname;
  if (path !== "/api/profiles" && !path.startsWith("/api/profiles/")) return false;

  try {
    if (path === "/api/profiles" && method === "GET") {
      sendJson(response, 200, { profiles: listProfiles() });
      return true;
    }

    if (path === "/api/profiles" && method === "POST") {
      const body = await readJsonBody(request);
      const name = typeof body.name === "string" ? body.name : "";
      const id = typeof body.id === "string" ? body.id : undefined;
      const company =
        typeof body.company === "object" && body.company !== null && !Array.isArray(body.company)
          ? (body.company as Record<string, unknown>)
          : undefined;
      const facts = typeof body.facts === "string" ? body.facts : undefined;
      const created = await createCompanyProfile({ id, name, company, facts });
      sendJson(response, 201, created);
      return true;
    }

    const match = /^\/api\/profiles\/([^/]+)$/.exec(path);
    if (!match) {
      sendJson(response, 404, { error: `no route for ${method} ${path}` });
      return true;
    }

    const id = decodeURIComponent(match[1]!);
    if (method === "GET") {
      const profile = assertProfileExists(id);
      if (profile.type === "company") {
        const data = await readCompanyData(profile.id);
        sendJson(response, 200, { profile, ...data });
      } else {
        sendJson(response, 200, { profile });
      }
      return true;
    }

    if (method === "PUT" || method === "PATCH") {
      const body = await readJsonBody(request);
      const company =
        typeof body.company === "object" && body.company !== null && !Array.isArray(body.company)
          ? (body.company as Record<string, unknown>)
          : undefined;
      const name = typeof body.name === "string" ? body.name : undefined;
      const facts = typeof body.facts === "string" ? body.facts : undefined;
      const updated = await writeCompanyData(id, { name, company, facts });
      sendJson(response, 200, updated);
      return true;
    }

    sendJson(response, 405, { error: `method ${method} not allowed for ${path}` });
    return true;
  } catch (error) {
    if (error instanceof ProfileError) {
      sendJson(response, error.status, { error: error.message });
      return true;
    }
    sendJson(response, 400, { error: (error as Error).message });
    return true;
  }
}
