import type { IncomingMessage, ServerResponse } from "node:http";
import { userOwnsProfile } from "./auth.js";
import {
  ProfileError,
  assertProfileExists,
  createCompanyProfile,
  createPersonProfile,
  deleteProfile,
  listProfiles,
  readCompanyData,
  renameProfile,
  slugifyProfileId,
  writeCompanyData,
} from "./profiles.js";

interface Helpers {
  sendJson: (response: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: (request: IncomingMessage) => Promise<Record<string, unknown>>;
  /** Set in hosted mode so every read, create, rename, and delete is scoped to the session user. */
  ownerUserId?: string;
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
  { sendJson, readJsonBody, ownerUserId }: Helpers,
): Promise<boolean> {
  const path = url.pathname;
  if (path !== "/api/profiles" && !path.startsWith("/api/profiles/")) return false;

  try {
    if (path === "/api/profiles" && method === "GET") {
      sendJson(response, 200, { profiles: listProfiles(ownerUserId) });
      return true;
    }

    if (path === "/api/profiles" && method === "POST") {
      const body = await readJsonBody(request);
      const name = typeof body.name === "string" ? body.name : "";
      const id = typeof body.id === "string" ? body.id : undefined;
      if (body.type === "person") {
        const rawId = id && id.trim() ? id.trim() : slugifyProfileId(name);
        const profile = createPersonProfile({ id: rawId, name, ownerUserId });
        sendJson(response, 201, { profile });
        return true;
      }
      const company =
        typeof body.company === "object" && body.company !== null && !Array.isArray(body.company)
          ? (body.company as Record<string, unknown>)
          : undefined;
      const facts = typeof body.facts === "string" ? body.facts : undefined;
      const created = await createCompanyProfile({ id, name, company, facts, ownerUserId });
      sendJson(response, 201, created);
      return true;
    }

    const match = /^\/api\/profiles\/([^/]+)$/.exec(path);
    if (!match) {
      sendJson(response, 404, { error: `no route for ${method} ${path}` });
      return true;
    }

    const id = decodeURIComponent(match[1]!);
    if (ownerUserId !== undefined && !userOwnsProfile(ownerUserId, id)) {
      sendJson(response, 404, { error: "unknown profile" });
      return true;
    }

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
      const existing = assertProfileExists(id);
      if (existing.type === "person") {
        if (Object.hasOwn(body, "company") || Object.hasOwn(body, "facts")) {
          throw new ProfileError(`Profile "${existing.id}" is not a company profile`, 400);
        }
        const name = typeof body.name === "string" ? body.name : undefined;
        const updated = name !== undefined ? renameProfile(id, name) : existing;
        sendJson(response, 200, { profile: updated });
        return true;
      }
      const name = typeof body.name === "string" ? body.name : undefined;
      const company =
        typeof body.company === "object" && body.company !== null && !Array.isArray(body.company)
          ? (body.company as Record<string, unknown>)
          : undefined;
      const facts = typeof body.facts === "string" ? body.facts : undefined;
      const updated = await writeCompanyData(id, { name, company, facts });
      sendJson(response, 200, updated);
      return true;
    }

    if (method === "DELETE" && ownerUserId !== undefined) {
      if (listProfiles(ownerUserId).length <= 1) {
        sendJson(response, 400, { error: "cannot delete your last profile" });
        return true;
      }
      deleteProfile(id);
      sendJson(response, 200, { deleted: true, id });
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
