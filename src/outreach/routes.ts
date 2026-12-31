import type { IncomingMessage, ServerResponse } from "node:http";
import { DEFAULT_PROFILE_ID } from "../db.js";
import { renderPreview } from "../mail.js";
import { parseContactFile } from "./contacts.js";
import * as outreach from "./index.js";
import { writeMessage } from "./message.js";

interface Helpers {
  sendJson: (response: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: (request: IncomingMessage) => Promise<Record<string, unknown>>;
  profileId?: string;
}

const MAX_BYTES = 8 * 1024 * 1024;

async function readFileBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BYTES) throw new outreach.OutreachError("that file is too large — the limit is 8 MB");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

const emailsOf = (body: Record<string, unknown>): string[] =>
  Array.isArray(body.emails) ? body.emails.filter((v): v is string => typeof v === "string") : [];

export async function handleOutreach(
  url: URL,
  method: string,
  request: IncomingMessage,
  response: ServerResponse,
  { sendJson, readJsonBody, profileId = DEFAULT_PROFILE_ID }: Helpers,
): Promise<boolean> {
  if (url.pathname !== "/api/outreach" && !url.pathname.startsWith("/api/outreach/")) return false;
  const route = `${method} ${url.pathname.slice("/api/outreach".length)}`;
  try {
    if (route === "GET ") {
      sendJson(response, 200, await outreach.state(profileId));
    } else if (route === "POST /upload") {
      const parsed = await parseContactFile(url.searchParams.get("filename") ?? "", await readFileBody(request));
      const result = await outreach.add(parsed, profileId);
      sendJson(response, 200, { ...result, invalid: parsed.invalid, duplicates: parsed.duplicates });
    } else if (route === "PUT /message") {
      const body = await readJsonBody(request);
      await outreach.saveMessage(
        { subject: String(body.subject ?? ""), body: String(body.body ?? "") },
        body.attachCv !== false,
        profileId,
      );
      sendJson(response, 200, { saved: true });
    } else if (route === "POST /write") {
      const body = await readJsonBody(request);
      sendJson(response, 200, await writeMessage(String(body.instructions ?? ""), profileId));
    } else if (route === "POST /preview") {
      const body = await readJsonBody(request);
      const contact = (await outreach.state(profileId)).contacts.find((c) => c.email === body.email);
      if (!contact) throw new outreach.OutreachError("that contact is not on the list");
      const account = typeof body.account === "string" && body.account.trim() ? body.account.trim() : undefined;
      sendJson(response, 200, { preview: renderPreview(await outreach.prepareFor(contact, account, profileId)) });
    } else if (route === "POST /test") {
      const body = await readJsonBody(request);
      const account = typeof body.account === "string" && body.account.trim() ? body.account.trim() : undefined;
      sendJson(response, 200, { sentTo: await outreach.sendTest(String(body.email ?? ""), account, profileId) });
    } else if (route === "POST /send") {
      const body = await readJsonBody(request);
      const account = typeof body.account === "string" && body.account.trim() ? body.account.trim() : undefined;
      await outreach.start(emailsOf(body), account, profileId);
      sendJson(response, 200, { started: true });
    } else if (route === "POST /stop") {
      outreach.stop(profileId);
      sendJson(response, 200, { stopping: true });
    } else if (route === "POST /delete") {
      await outreach.remove(emailsOf(await readJsonBody(request)), profileId);
      sendJson(response, 200, { removed: true });
    } else {
      sendJson(response, 404, { error: "unknown outreach route" });
    }
  } catch (error) {
    sendJson(response, 400, { error: (error as Error).message });
  }
  return true;
}
