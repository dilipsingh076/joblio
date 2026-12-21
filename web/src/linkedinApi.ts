import { ApiError } from "./api";

/**
 * The LinkedIn routes (src/linkedin/routes.ts). Kept apart from api.ts so the LinkedIn screen can
 * change without touching the rest of the app's client.
 */

export interface LinkedInSession {
  connected: boolean;
  expired: boolean;
  name?: string;
  headline?: string;
  profileUrl?: string;
  connectedAt?: string;
  expiredReason?: string;
  problem?: string;
}

export interface LinkedInUsage {
  invitesToday: number;
  invitesThisWeek: number;
  messagesToday: number;
  searchesToday: number;
  profileViewsToday: number;
  sendingAllowed: boolean;
  limits: {
    invitesPerDay: number;
    invitesPerWeek: number;
    messagesPerDay: number;
    searchesPerDay: number;
    profileViewsPerDay: number;
    noteMaxChars: number;
    messageMaxChars: number;
    messageCooldownDays: number;
  };
}

export interface LinkedInPerson {
  memberId?: string;
  publicIdentifier?: string;
  profileUrl: string;
  name: string;
  headline?: string;
  location?: string;
  networkDistance?: string;
  suggestedNote?: string;
}

export interface LinkedInJob {
  jobId: string;
  title: string;
  company: string;
  location?: string;
  url: string;
  companyUrl?: string;
  postedAt?: string;
}

export interface LinkedInThread {
  with: string;
  withMemberId?: string;
  headline?: string;
  lastMessage: string;
  lastFromThem: boolean;
  at?: string;
  unread: number;
  fromOutreach: boolean;
}

export interface LinkedInLogEntry {
  at: string;
  kind: "invite" | "message";
  memberId?: string;
  name?: string;
  jobId?: string;
  text?: string;
  outcome?: "sent" | "uncertain";
}

export type Preset = "recruiters" | "hiring" | "founders";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  } catch {
    throw new ApiError("The solo server is not answering. Start it with: npm start");
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(body.error ?? `That did not work (HTTP ${response.status}).`);
  }
  return (await response.json()) as T;
}

const post = <T>(path: string, body: unknown) => request<T>(path, { method: "POST", body: JSON.stringify(body) });

type PeopleResult = { people: LinkedInPerson[]; company?: string; notes: string[] };

export const linkedin = {
  status: () => request<{ session: LinkedInSession; usage: LinkedInUsage }>("/api/linkedin/status"),
  connect: (input: { liAt: string; jsessionId: string; userAgent?: string }) =>
    post<{ session: LinkedInSession }>("/api/linkedin/connect", input),
  disconnect: () => post<{ session: LinkedInSession }>("/api/linkedin/disconnect", {}),
  people: (input: { company?: string; keywords?: string; preset?: Preset; location?: string; limit?: number }) =>
    post<PeopleResult>("/api/linkedin/people", input),
  forJob: (jobId: string, preset: Preset = "recruiters") => post<PeopleResult>("/api/linkedin/for-job", { jobId, preset }),
  jobs: (input: { keywords: string; location?: string; remote?: boolean; limit?: number }) =>
    post<{ jobs: LinkedInJob[]; notes: string[] }>("/api/linkedin/jobs", input),
  /** `confirm: true` is the server's proof that the person saw the text; only call it after a review step. */
  invite: (input: { to: string; note?: string; jobId?: string }) =>
    post<{ ok: true; usage: LinkedInUsage }>("/api/linkedin/invite", { ...input, confirm: true }),
  message: (input: { to: string; text: string; jobId?: string }) =>
    post<{ ok: true; usage: LinkedInUsage }>("/api/linkedin/message", { ...input, confirm: true }),
  inbox: () => request<{ threads: LinkedInThread[] }>("/api/linkedin/inbox"),
  log: () => request<{ entries: LinkedInLogEntry[] }>("/api/linkedin/log"),
  /** Adds a LinkedIn job to the tracker through the ordinary add-a-job route. */
  track: (job: LinkedInJob) =>
    post<{ job: { id: string } }>("/api/jobs", {
      company: job.company,
      role: job.title,
      applyUrl: job.url,
      location: job.location,
      notes: "Found on LinkedIn",
    }),
};
