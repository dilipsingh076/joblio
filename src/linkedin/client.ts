import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dataDir } from "../paths.js";
import * as guard from "./guard.js";
import { loadSession } from "./session.js";
import { ACCEPT_GRAPHQL, endpoints } from "./vendor/endpoints.js";
import { LinkedInResponseError } from "./vendor/linkedin-errors.js";
import {
  graphqlElements,
  mapConversation,
  mapMemberRelationship,
  mapProfileResponse,
  mapTypeahead,
} from "./vendor/mappers.js";
import { fetchLinkedInWebPage, voyagerRequest, type OwnSession, type SessionHooks } from "./vendor/transport.js";
import { profileUrn, restliEncode, str, text, VoyagerIndex, type VoyagerResponse } from "./vendor/voyager.js";
import { webSearch } from "./vendor/web-search.js";

/**
 * What joblio does on LinkedIn, built on Omentir's client (src/linkedin/vendor, MIT).
 *
 * Every call goes through the account's paced queue in vendor/transport.ts: one request at a time,
 * 1.2–2.8 s between reads and 3–6.5 s between writes. Every send goes through guard.ts first.
 */

export interface Person {
  memberId?: string;
  publicIdentifier?: string;
  profileUrl: string;
  name: string;
  headline?: string;
  location?: string;
  /** DISTANCE_1 means already connected. */
  networkDistance?: string;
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

/** Who to look for at a company. Each is LinkedIn Boolean search, which people search supports. */
export const PRESETS = {
  recruiters: 'recruiter OR "talent acquisition" OR "talent partner" OR "technical recruiter"',
  hiring: '"engineering manager" OR "head of engineering" OR CTO OR "VP engineering" OR "tech lead"',
  founders: "founder OR co-founder OR CEO",
} as const;
export type Preset = keyof typeof PRESETS;

function looksLikeMemberId(value: string) {
  return /^(?:ACo|ACw|AE)[A-Za-z0-9_-]+$/.test(value);
}

function toPerson(raw: Record<string, unknown>): Person {
  return {
    memberId: str(raw.provider_id),
    publicIdentifier: str(raw.public_identifier),
    profileUrl: str(raw.profile_url) ?? "",
    name: str(raw.name) ?? "",
    headline: str(raw.headline),
    location: str(raw.location),
    networkDistance: str(raw.network_distance),
  };
}

/** "https://www.linkedin.com/in/jane-doe/", "jane-doe" or an ACo… member id → the identifier part. */
export function identifierOf(target: string): string {
  const value = target.trim();
  const fromUrl = value.match(/linkedin\.com\/in\/([^/?#]+)/i)?.[1];
  const id = fromUrl ?? value;
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

// ------------------------------------------------------------------ reads

/** Spends one search from the daily budget. Called before the first LinkedIn request of a search. */
async function spendSearch(): Promise<void> {
  await guard.check("search");
  await guard.record({ kind: "search" });
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  return Number.isFinite(value) && value! > 0 ? Math.min(Math.floor(value!), max) : fallback;
}

/** A company's numeric LinkedIn id, from the typeahead LinkedIn's own search box uses. */
export async function companyId(company: string): Promise<{ id: string; name: string } | undefined> {
  const { session, hooks } = await loadSession();
  const hits = mapTypeahead(
    (await voyagerRequest(session, { path: endpoints.typeahead("COMPANY", company) }, hooks)) as VoyagerResponse,
  );
  const wanted = company.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const best =
    hits.find((hit) => hit.title.toLowerCase().replace(/[^a-z0-9]+/g, "") === wanted) ??
    hits.find((hit) => hit.title.toLowerCase().replace(/[^a-z0-9]+/g, "").includes(wanted));
  return best ? { id: best.id, name: best.title } : undefined;
}

async function geoId(session: OwnSession, hooks: SessionHooks, location: string): Promise<string | undefined> {
  const hits = mapTypeahead(
    (await voyagerRequest(session, { path: endpoints.typeahead("GEO", location) }, hooks)) as VoyagerResponse,
  );
  return hits[0]?.id;
}

export async function searchPeople(input: {
  keywords: string;
  company?: string;
  location?: string;
  limit?: number;
}): Promise<{ people: Person[]; company?: string; notes: string[] }> {
  const { session, hooks } = await loadSession();
  await spendSearch();
  const notes: string[] = [];
  const filters: Array<{ key: string; values: string[] }> = [];
  let companyName: string | undefined;

  if (input.company?.trim()) {
    const found = await companyId(input.company.trim());
    if (found) {
      filters.push({ key: "currentCompany", values: [found.id] });
      companyName = found.name;
    } else {
      // Without the id the company is only a keyword, which also matches people who mention it.
      notes.push(`"${input.company}" was not found as a LinkedIn company; searched it as a keyword instead.`);
    }
  }
  if (input.location?.trim()) {
    const geo = await geoId(session, hooks, input.location.trim());
    if (geo) filters.push({ key: "geoUrn", values: [geo] });
    else notes.push(`"${input.location}" was not recognised as a LinkedIn location; ignored.`);
  }

  const keywords =
    filters.some((filter) => filter.key === "currentCompany") || !input.company
      ? input.keywords
      : `${input.keywords} ${input.company}`;

  const result = await webSearch(
    session,
    { resultType: "PEOPLE", keywords, filters, start: 0, limit: clampLimit(input.limit, 10, 25) },
    hooks,
  );
  if (result.limitReached) {
    notes.push("LinkedIn's monthly search limit for free accounts is reached: it shows only a few results until it resets.");
  }
  return { people: result.items.map(toPerson), company: companyName, notes };
}

export function findAtCompany(company: string, preset: Preset = "recruiters", limit = 10) {
  return searchPeople({ keywords: PRESETS[preset], company, limit });
}

/** One profile read. Counts against the daily profile-view budget. */
export async function profile(target: string): Promise<Person> {
  const { session, hooks } = await loadSession();
  await guard.check("profile_view");
  await guard.record({ kind: "profile_view" });
  const identifier = identifierOf(target);
  const response = await voyagerRequest(session, { path: endpoints.profile(identifier) }, hooks).catch((error) => {
    if (error instanceof LinkedInResponseError && error.status === 404) throw new Error("LinkedIn profile not found.");
    throw error;
  });
  const mapped = mapProfileResponse(response as VoyagerResponse, identifier);
  if (!mapped) throw new Error("LinkedIn profile not found.");
  const person: Person = {
    memberId: mapped.provider_id,
    publicIdentifier: mapped.public_identifier,
    profileUrl: mapped.profile_url ?? "",
    name: mapped.name ?? "",
    headline: mapped.headline,
  };
  try {
    const distance = mapMemberRelationship(
      (await voyagerRequest(session, { path: endpoints.memberRelationship(mapped.provider_id) }, hooks)) as VoyagerResponse,
    );
    if (distance) person.networkDistance = distance;
  } catch {
    // Unknown distance stays unknown; message() refuses rather than guesses.
  }
  return person;
}

async function resolve(target: string | Person): Promise<Person> {
  if (typeof target !== "string") {
    if (target.memberId) return target;
    return profile(target.publicIdentifier ?? target.profileUrl);
  }
  const identifier = identifierOf(target);
  if (looksLikeMemberId(identifier)) return { memberId: identifier, profileUrl: "", name: "" };
  return profile(identifier);
}

// ------------------------------------------------------------------ writes

/**
 * Runs a write and writes it down. A LinkedIn rejection means nothing happened; any other failure
 * (timeout, dropped connection) may have delivered it, so it is logged as uncertain and never retried.
 */
let sendQueue: Promise<unknown> = Promise.resolve();

/**
 * Runs sends one after another. Two clicks on "Invite" arrive together; without this both pass
 * guard.check before either is recorded, and the same person gets two invites.
 */
function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const run = sendQueue.then(task, task);
  sendQueue = run.catch(() => undefined);
  return run;
}

async function sendLogged<T>(entry: Omit<guard.LogEntry, "at" | "outcome">, task: () => Promise<T>): Promise<T> {
  try {
    const result = await task();
    await guard.record({ ...entry, outcome: "sent" });
    return result;
  } catch (error) {
    if (!(error instanceof LinkedInResponseError)) {
      await guard.record({ ...entry, outcome: "uncertain" });
      throw new Error(
        `LinkedIn did not confirm this. It may have gone out, so it will not be retried: check LinkedIn. (${(error as Error).message})`,
      );
    }
    if (error.errorType === "errors/cannot_resend_yet") {
      throw new Error("LinkedIn refused: either the weekly invite limit is reached or this person was invited recently.");
    }
    throw error;
  }
}

export function invite(
  target: string | Person,
  note?: string,
  context: { jobId?: string } = {},
): Promise<{ person: Person; invitationId?: string }> {
  return oneAtATime(() => inviteNow(target, note, context));
}

async function inviteNow(
  target: string | Person,
  note: string | undefined,
  context: { jobId?: string },
): Promise<{ person: Person; invitationId?: string }> {
  const max = guard.limits();
  const cleaned = note?.trim();
  if (cleaned && cleaned.length > max.noteMaxChars) {
    throw new Error(`The note is ${cleaned.length} characters; LinkedIn allows ${max.noteMaxChars}. Shorten it.`);
  }
  // Check the cheap rules before spending a profile view on resolving the person.
  await guard.check("invite", typeof target === "string" ? undefined : target.memberId);
  const person = await resolve(target);
  if (!person.memberId) throw new Error("Could not find this person's LinkedIn id.");
  if (person.networkDistance === "DISTANCE_1") throw new Error(`${person.name || "This person"} is already a connection. Send a message instead.`);
  await guard.check("invite", person.memberId);

  const { session, hooks } = await loadSession();
  return sendLogged(
    { kind: "invite", memberId: person.memberId, name: person.name, jobId: context.jobId, text: cleaned },
    async () => {
      const response = await voyagerRequest(
        session,
        {
          method: "POST",
          write: true,
          path: endpoints.createInvitation(),
          body: {
            invitee: { inviteeUnion: { memberProfile: profileUrn(person.memberId!) } },
            ...(cleaned ? { customMessage: cleaned } : {}),
          },
        },
        hooks,
      );
      const invitationId = JSON.stringify(response ?? {}).match(/urn:li:(?:fsd_invitation|fs_relInvitation|invitation):(\d+)/)?.[1];
      return { person, invitationId };
    },
  );
}

/** A message to someone you are already connected with. LinkedIn does not let a free account message strangers. */
export function message(target: string | Person, body: string, context: { jobId?: string } = {}): Promise<{ person: Person }> {
  return oneAtATime(() => messageNow(target, body, context));
}

async function messageNow(target: string | Person, body: string, context: { jobId?: string }): Promise<{ person: Person }> {
  const textBody = body.trim();
  const max = guard.limits();
  if (!textBody) throw new Error("The message is empty.");
  if (textBody.length > max.messageMaxChars) throw new Error(`The message is ${textBody.length} characters; the limit here is ${max.messageMaxChars}.`);
  await guard.check("message", typeof target === "string" ? undefined : target.memberId);

  let person = await resolve(target);
  if (!person.networkDistance) person = await profile(person.publicIdentifier ?? person.memberId ?? person.profileUrl);
  if (!person.memberId) throw new Error("Could not find this person's LinkedIn id.");
  if (person.networkDistance !== "DISTANCE_1") {
    throw new Error(`${person.name || "This person"} is not a connection yet. Send an invite first; message once they accept.`);
  }
  await guard.check("message", person.memberId);

  const { session, hooks } = await loadSession();
  return sendLogged(
    { kind: "message", memberId: person.memberId, name: person.name, jobId: context.jobId, text: textBody },
    async () => {
      await voyagerRequest(
        session,
        {
          method: "POST",
          write: true,
          path: endpoints.createMessage(),
          body: {
            message: { body: { attributes: [], text: textBody }, renderContentUnions: [], originToken: randomUUID() },
            mailboxUrn: profileUrn(session.memberId),
            trackingId: randomBytes(16).toString("latin1"),
            dedupeByClientGeneratedToken: false,
            hostRecipientUrns: [profileUrn(person.memberId!)],
          },
        },
        hooks,
      );
      return { person };
    },
  );
}

// ------------------------------------------------------------------ inbox

export interface Thread {
  with: string;
  withMemberId?: string;
  headline?: string;
  lastMessage: string;
  lastFromThem: boolean;
  at?: string;
  unread: number;
  /** True when you contacted them through joblio, so this is a reply to your outreach. */
  fromOutreach: boolean;
}

export async function inbox(): Promise<Thread[]> {
  const { session, hooks } = await loadSession();
  const response = await voyagerRequest(
    session,
    { path: endpoints.conversations(profileUrn(session.memberId)), accept: ACCEPT_GRAPHQL },
    hooks,
  );
  const contacted = new Set((await guard.history()).map((entry) => entry.memberId).filter(Boolean));
  return graphqlElements(response)
    .map((item) => mapConversation(item, { accountId: session.accountId, selfMemberId: session.memberId }))
    .filter((item): item is NonNullable<typeof item> => Boolean(item))
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    .map((conversation) => {
      const other = conversation.attendees.find((attendee) => !attendee.is_self);
      const last = [...conversation.messages].sort((a, b) => Date.parse(b.timestamp ?? "") - Date.parse(a.timestamp ?? ""))[0];
      return {
        with: other?.name ?? conversation.name ?? "group",
        withMemberId: other?.provider_id,
        headline: other?.headline,
        lastMessage: last?.text ?? "",
        lastFromThem: Boolean(last && !last.is_sender),
        at: conversation.last_message_at,
        unread: conversation.unread_count,
        fromOutreach: Boolean(other?.provider_id && contacted.has(other.provider_id)),
      };
    });
}

// ------------------------------------------------------------------ jobs

/**
 * Job search, as your signed-in account sees it.
 *
 * Unlike people search, Omentir never searched jobs, so this part is joblio's own and has NOT been
 * checked against a live session yet. LinkedIn's public (signed-out) job API now answers scripts with
 * a 429 and a bot challenge, which is why this needs the session at all.
 *
 * It tries the Voyager job-cards endpoint the jobs page uses, then the page's own HTML. If neither
 * yields a job, the raw response is saved under data/linkedin-debug/ so the parser can be fixed from
 * it. LINKEDIN_JOBS_DECORATION overrides the decoration id when LinkedIn rotates it.
 */
const JOBS_DECORATION = () =>
  process.env.LINKEDIN_JOBS_DECORATION?.trim() || "com.linkedin.voyager.dash.deco.jobs.search.JobSearchCardsCollection-220";

function jobsPath(keywords: string, geo: string | undefined, remote: boolean, start: number) {
  const filters = [`sortBy:List(DD)`, ...(remote ? ["workplaceType:List(2)"] : [])].join(",");
  const query =
    `(origin:JOB_SEARCH_PAGE_OTHER_ENTRY,keywords:${restliEncode(keywords)}` +
    `${geo ? `,locationUnion:(geoId:${geo})` : ""},selectedFilters:(${filters}),spellCorrectionEnabled:true)`;
  return `/voyagerJobsDashJobCards?decorationId=${JOBS_DECORATION()}&count=25&q=jobSearch&query=${query}&start=${start}`;
}

function mapJobCards(response: VoyagerResponse): LinkedInJob[] {
  const index = new VoyagerIndex(response);
  const jobs = new Map<string, LinkedInJob>();
  for (const card of index.ofType("JobPostingCard")) {
    const urn = str(card.jobPostingUrn) ?? str(card["*jobPosting"]) ?? str(card.entityUrn) ?? "";
    const jobId = urn.match(/(?:jobPosting|JobPosting)[^:]*:(\d+)/)?.[1] ?? urn.match(/(\d{6,})/)?.[1];
    const title = text(card.jobPostingTitle) ?? text(card.title);
    const company = text(card.primaryDescription);
    if (!jobId || !title || !company || jobs.has(jobId)) continue;
    const companyUrl = JSON.stringify(card.logo ?? {}).match(/https:\/\/www\.linkedin\.com\/company\/[^"/?]+/)?.[0];
    const listedAt = JSON.stringify(card.footerItems ?? []).match(/"timeAt":(\d{12,})/)?.[1];
    jobs.set(jobId, {
      jobId,
      title,
      company,
      location: text(card.secondaryDescription),
      url: `https://www.linkedin.com/jobs/view/${jobId}/`,
      ...(companyUrl ? { companyUrl: `${companyUrl}/` } : {}),
      ...(listedAt ? { postedAt: new Date(Number(listedAt)).toISOString() } : {}),
    });
  }
  return [...jobs.values()];
}

/** Last resort: job ids and titles straight from the search page's markup. */
function mapJobsHtml(html: string): LinkedInJob[] {
  const jobs = new Map<string, LinkedInJob>();
  for (const match of html.matchAll(/<a\b[^>]*href="[^"]*\/jobs\/view\/(\d+)[^"]*"[^>]*>([\s\S]{0,600}?)<\/a>/gi)) {
    const jobId = match[1]!;
    const title = match[2]!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (!title || jobs.has(jobId)) continue;
    jobs.set(jobId, { jobId, title, company: "", url: `https://www.linkedin.com/jobs/view/${jobId}/` });
  }
  return [...jobs.values()].filter((job) => job.title.length < 160);
}

async function saveDebug(name: string, body: string): Promise<string> {
  const dir = join(dataDir(), "linkedin-debug");
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${name}-${Date.now()}.txt`);
  await writeFile(file, body);
  return file;
}

export async function searchJobs(input: {
  keywords: string;
  location?: string;
  remote?: boolean;
  limit?: number;
}): Promise<{ jobs: LinkedInJob[]; notes: string[] }> {
  const { session, hooks } = await loadSession();
  await spendSearch();
  const notes: string[] = [];
  const limit = clampLimit(input.limit, 25, 50);
  const geo = input.location?.trim() ? await geoId(session, hooks, input.location.trim()) : undefined;
  if (input.location?.trim() && !geo) notes.push(`"${input.location}" was not recognised as a LinkedIn location; searched everywhere.`);

  {
    const jobs: LinkedInJob[] = [];
    let raw = "";
    try {
      for (let start = 0; jobs.length < limit && start < limit; start += 25) {
        const response = (await voyagerRequest(
          session,
          { path: jobsPath(input.keywords, geo, Boolean(input.remote), start) },
          hooks,
        )) as VoyagerResponse;
        const page = mapJobCards(response);
        if (!page.length) {
          raw = JSON.stringify(response).slice(0, 400_000);
          break;
        }
        jobs.push(...page);
      }
    } catch (error) {
      if (error instanceof LinkedInResponseError && error.errorType === "errors/disconnected_account") throw error;
      notes.push(`LinkedIn's job-cards endpoint failed (${(error as Error).message}); used the search page instead.`);
    }
    if (jobs.length) return { jobs: jobs.slice(0, limit), notes };

    const url = new URL("https://www.linkedin.com/jobs/search/");
    url.searchParams.set("keywords", input.keywords);
    if (geo) url.searchParams.set("geoId", geo);
    if (input.remote) url.searchParams.set("f_WT", "2");
    const html = await fetchLinkedInWebPage(session, url, hooks);
    const fromHtml = mapJobsHtml(html);
    if (fromHtml.length) {
      notes.push("Companies could not be read from the search page; open each job for details.");
      return { jobs: fromHtml.slice(0, limit), notes };
    }
    const saved = await saveDebug("jobs", `=== job-cards endpoint ===\n${raw || "(failed or not reached)"}\n\n=== search page ===\n${html}`);
    notes.push(`LinkedIn returned no job this parser understands. The responses are saved at ${saved} so the parser can be fixed.`);
    return { jobs: [], notes };
  }
}

// ------------------------------------------------------------------ notes

/** A short invite note within the character limit. Written from facts only: the role and your name. */
export function inviteNote(input: { firstName?: string; role?: string; company?: string; senderName: string }): string {
  const max = guard.limits().noteMaxChars;
  const hi = input.firstName ? `Hi ${input.firstName},` : "Hi,";
  const about =
    input.role && input.company
      ? ` I'm interested in the ${input.role} role at ${input.company} and would like to connect.`
      : input.company
        ? ` I'd like to connect about opportunities at ${input.company}.`
        : " I'd like to connect.";
  const first = input.senderName.trim().split(/\s+/)[0];
  const sign = first ? ` Thanks, ${first}` : "";
  const note = `${hi}${about}${sign}`;
  if (note.length <= max) return note;
  const short = `${hi} I'd like to connect about the ${input.role ?? "open"} role.${first ? ` ${first}` : ""}`;
  if (short.length <= max) return short;
  return short.slice(0, max).replace(/\s+\S*$/, "");
}

