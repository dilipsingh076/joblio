/**
 * The letter itself, composed from templates and a CV. No files, no disk, no defaults.
 *
 * This is the pure core of what src/draft/template.ts used to do on its own. It moved here
 * because the web app has to produce the *same* letter as the tracker — and because moving it
 * forced one thing to become explicit that was previously a footgun.
 *
 * ── The voice ─────────────────────────────────────────────────────────────────
 *
 * templates/snippets.md is hand-written prose in the first person: "Micro-frontend
 * architecture taught me most of what I know about keeping a deployment boundary clean."
 * That is a true sentence about one person. Rendered into somebody else's letter it is a
 * fabricated claim — and it happened: the public board put React experience into the letter
 * of a Python engineer who had never touched it.
 *
 * The old code guarded that with `isOwner = override === undefined`, so *forgetting to pass an
 * argument* silently selected the owner's voice. A new caller would inherit the bug rather
 * than the guard. Here the voice is a required field with two named values, so a caller cannot
 * express the mistake without typing the word "snippets" on purpose.
 *
 * For the product, every user is writing from their own CV, so the answer is always
 * "own-words". The tracker is the only caller entitled to "snippets".
 */

import { answeredFacts } from "./claims.js";
import {
  cvProjects,
  experienceFigure,
  projectParagraph,
  projectsForRole,
  relevantSentences,
} from "./cvfacts.js";

export interface Snippet {
  name: string;
  keywords: string[];
  body: string;
}

export interface LetterSender {
  name: string;
  email: string;
  phone?: string;
  location?: string;
  links?: Record<string, string>;
}

/** Whose letter this is. Supplied, never looked up — see the note above. */
export interface LetterProfile {
  /** Their CV as text. Every specific in the letter is traced back to this. */
  cv: string;
  /** Standing answers: notice period, visa, relocation, salary. */
  answers: string;
  sender: LetterSender;
  /**
   * Whether a CV file will really be attached.
   *
   * Boolean rather than a path, because the letter only needs to know whether it may say
   * "my CV is attached" — and it must not say so when nothing is attached. A browser sending
   * through the user's own mail client attaches nothing, so this is false there.
   */
  hasCvAttachment: boolean;
}

/**
 * The parts of an opening a letter refers to. A JobRecord or an Opening row both satisfy it.
 *
 * Every optional field accepts null as well as undefined, because that is what the data actually
 * looks like: a Postgres column with no value is null, and plenty of sources publish a listing
 * with no location or no description at all. Accepting only `undefined` would mean every caller
 * mapping null to undefined first — and one of them forgetting.
 */
export interface LetterJob {
  role: string;
  company?: string | null;
  location?: string | null;
  contactName?: string | null;
  /** What the listing said, when the source gave a description. */
  notes?: string | null;
}

export interface LetterTemplates {
  email: string;
  cover: string;
  whatsapp: string;
}

/**
 * Which words carry the pitch.
 *
 * - `snippets` — the role-matched paragraph from snippets.md, in the first person. Only
 *   legitimate for the person who wrote those paragraphs.
 * - `own-words` — sentences lifted from this candidate's own CV. Correct for everyone else,
 *   which in the product means everyone.
 */
export type LetterVoice = "snippets" | "own-words";

export interface ComposeInput {
  job: LetterJob;
  profile: LetterProfile;
  templates: LetterTemplates;
  voice: LetterVoice;
  /** Required when voice is "snippets"; ignored otherwise. */
  snippets?: Snippet[];
  /**
   * The date the letter is dated. Passed in rather than read from the clock so the same
   * inputs render the same letter — which is what makes a preview trustworthy and a
   * regression test possible.
   */
  now: Date;
}

export interface ComposedDraft {
  subject: string;
  emailBody: string;
  coverLetter: string;
  whatsappMessage: string;
  /** Which snippet domain matched, or "own-words". Shown so the choice is visible. */
  domain: string;
}

/* ───────────────────────────────── snippets ───────────────────────────────── */

/**
 * Parses templates/snippets.md. Each section header is `## <name>: <comma-separated keywords>`.
 *
 * Both platforms call this on the same file — Node reads it, Vite imports it with `?raw` —
 * so the parse cannot drift between them.
 */
export function parseSnippets(markdown: string): Snippet[] {
  const withoutComments = markdown.replace(/<!--[\s\S]*?-->/g, "");
  const snippets: Snippet[] = [];

  for (const section of withoutComments.split(/^##\s+/m).slice(1)) {
    const newline = section.indexOf("\n");
    const header = (newline === -1 ? section : section.slice(0, newline)).trim();
    const body = (newline === -1 ? "" : section.slice(newline + 1)).trim();
    const colon = header.indexOf(":");
    const name = (colon === -1 ? header : header.slice(0, colon)).trim();
    const keywords =
      colon === -1
        ? []
        : header
            .slice(colon + 1)
            .split(",")
            .map((keyword) => keyword.trim().toLowerCase())
            .filter(Boolean);
    if (name && body) snippets.push({ name, keywords, body });
  }

  return snippets;
}

function keywordHit(haystack: string, keyword: string): boolean {
  // Whole words only. Substring matching made short keywords fire inside unrelated words —
  // "ai" matched "Retail", "bi" matched "Mobile" — which both mis-picked the pitch paragraph
  // and wrongly cleared the fit check.
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "i").test(haystack);
}

/**
 * The snippet whose keywords best match the role, or the `default` one.
 *
 * Returns undefined when there is no `## default:` section, rather than throwing: the fit
 * check calls this to learn *whether* a domain matched, and a missing default is a template
 * problem, not a reason to fail assessing a job.
 */
export function pickSnippet(job: LetterJob, snippets: Snippet[]): Snippet | undefined {
  const haystack = `${job.role} ${job.notes ?? ""}`.toLowerCase();

  let best: Snippet | undefined;
  let bestScore = 0;
  for (const snippet of snippets) {
    if (snippet.name === "default") continue;
    const score = snippet.keywords.filter((keyword) => keywordHit(haystack, keyword)).length;
    if (score > bestScore) {
      best = snippet;
      bestScore = score;
    }
  }

  return best ?? snippets.find((snippet) => snippet.name === "default");
}

/* ────────────────────────────── the variables ────────────────────────────── */

/** The variable names a template may use, for the editor's reference panel. */
export const TEMPLATE_VARIABLES = [
  "role", "company", "companyClause", "companyOrTeam", "companyHeading",
  "greetingName", "myName", "myEmail", "myLocation", "myLinks",
  "phoneClause", "phoneSuffix", "locationClause",
  "projects", "pitch", "experience", "experienceSentence", "cvClause",
  "opening", "availability", "today",
  "shortPitch", "shortProjects", "noticeLine",
] as const;

/**
 * Every variable a template may use, with its value for this job.
 *
 * Exported because three callers have to agree on the set: the renderer, the live preview in
 * the Templates screen, and the variable reference shown next to the editor. When they were
 * separate, the reference listed variables the renderer did not actually substitute.
 */
/**
 * Drops sentences the projects paragraph already covers.
 *
 * Compared on letters and digits only, because the two selectors format the same fact differently —
 * one puts the employer in parentheses, the other does not, so a literal comparison finds nothing. A
 * forty-character run is long enough that a shared opening ("Led the upgrade and modernization of…")
 * means the same fact rather than a coincidence of phrasing.
 */
function withoutRepeats(sentences: string[], already: string): string[] {
  const key = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");
  const covered = key(already);
  if (covered === "") return sentences;

  return sentences.filter((sentence) => {
    const flat = key(sentence);
    if (flat.length < 40) return true;
    return !covered.includes(flat.slice(0, 40));
  });
}

export function templateValues(input: ComposeInput): Record<string, string> {
  const { job, profile, voice, now } = input;

  const snippet =
    voice === "snippets" ? pickSnippet(job, input.snippets ?? []) : undefined;
  // Their own sentences, chosen for this role. This is what carries an own-words letter.
  // The listing's own words go in too — see the note on relevantSentences. Without them a letter
  // for "Airflow and dbt on Snowflake" left out the one CV sentence that mentions both.
  const fromTheirCv =
    voice === "own-words" ? relevantSentences(profile.cv, job.role, 3, job.notes ?? "") : [];

  /**
   * The projects paragraph, computed first so the pitch can avoid repeating it.
   *
   * These two placeholders used to be chosen independently, and `projectParagraph` (structured project
   * extraction) and `relevantSentences` (raw sentence selection) reach into the same CV. The result was
   * a letter that said the same thing twice, once with the employer in parentheses and once without:
   *
   *   "Led the upgrade and modernization of the Infiniti Possibilities project (Declone Labs P.V.T
   *    L.T.D), which is an AI-based application allowing users to search queries across multiple LLM…"
   *   "Led the upgrade and modernization of the Infiniti Possibilities project, which is an AI-based
   *    application allowing users to search queries across multiple LLM…"
   *
   * Found by rendering the screen, not by reading the code — neither selector is wrong on its own.
   */
  const projectsText =
    projectParagraph(projectsForRole(cvProjects(profile.cv), job.role)) ||
    (voice === "snippets"
      ? relevantSentences(profile.cv, job.role, 2, job.notes ?? "").join(" ")
      : fromTheirCv.slice(0, 1).join(" "));

  const sender = profile.sender;
  // Many listings give only a role and a contact, so company is often empty. Everything
  // company-shaped has to degrade to something readable rather than leaving a hole.
  const hasCompany = Boolean(job.company?.trim());
  const years = experienceFigure(profile.cv);

  return {
    company: job.company ?? "",
    companyClause: hasCompany ? ` at ${job.company}` : "",
    companyOrTeam: hasCompany ? job.company! : "your team",
    companyHeading: hasCompany ? `**${job.company}**` : "",
    role: job.role,
    greetingName: job.contactName || "Hiring Team",
    myName: sender.name,
    myEmail: sender.email,
    myLocation: sender.location ?? "",
    myLinks: linkLine(sender),
    phoneClause: sender.phone ? ` or ${sender.phone}` : "",
    phoneSuffix: sender.phone ? ` | ${sender.phone}` : "",
    locationClause: placeClause(job.location),

    pitch: snippet ? snippet.body : withoutRepeats(fromTheirCv.slice(1), projectsText).join(" "),

    // Project-led evidence, straight from the CV and picked for this role. The employer
    // appears only in parentheses after the project name.
    //
    // A structured CV gives named projects. A CV pasted as plain text gives none, so fall
    // back to the sentences in it that speak to this role — still the candidate's own words,
    // just chosen rather than generic.
    projects: projectsText,

    // Only claim an attachment when there is one. A letter sent from a browser through the
    // user's own mail client carries no attachment, and the template said "my CV is attached".
    cvClause: profile.hasCvAttachment ? "My CV is attached, and I am" : "I am",

    experience: years ?? "",

    // A whole sentence rather than a clause: a clause that vanishes when the CV states no
    // figure leaves the sentence after it starting in lower case.
    //
    // The owner's version describes their own full-stack work. Nobody else's may: a backend
    // engineer's letter claiming work "through to the interface" is a claim they did not make.
    // An own-words letter states the figure and stops — a pasted CV almost always opens by
    // stating the years anyway, in the candidate's own sentences.
    experienceSentence:
      voice === "snippets"
        ? years
          ? `With ${years} years of experience, my work has spanned the stack — ` +
            `database and API through to the interface people actually use.`
          : "My work has spanned the stack — database and API through to the interface people actually use."
        : "",

    opening: job.notes ? `I saw the opening listed with the following details: ${job.notes}.` : "",
    availability: availabilityLines(profile.answers),
    today: now.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }),

    // WhatsApp-only: the email pitch and citation are far too long for a chat message, so the
    // short forms live alongside rather than replacing them.
    shortPitch: firstSentences(snippet?.body ?? fromTheirCv[0] ?? "", 1),
    shortProjects: shortenToClause(
      projectParagraph(projectsForRole(cvProjects(profile.cv), job.role, 1)),
      130,
    ),
    noticeLine: noticeLine(profile.answers),
  };
}

/* ───────────────────────────────── compose ───────────────────────────────── */

/** Renders one template body against a job. Used by the live preview. */
export function renderTemplate(body: string, input: ComposeInput): string {
  return tidy(substitute(body.replace(/<!--[\s\S]*?-->/g, ""), templateValues(input)));
}

export function composeDraft(input: ComposeInput): ComposedDraft {
  const values = templateValues(input);
  const { subject, body } = splitSubject(substitute(input.templates.email, values));

  return {
    subject: subject || `Application for ${input.job.role} — ${values.myName}`,
    emailBody: tidy(body),
    coverLetter: tidy(substitute(input.templates.cover, values)),
    whatsappMessage: tidy(
      substitute(input.templates.whatsapp.replace(/<!--[\s\S]*?-->/g, ""), values),
    ),
    domain:
      input.voice === "own-words"
        ? "own-words"
        : (pickSnippet(input.job, input.snippets ?? [])?.name ?? "default"),
  };
}

/* ───────────────────────────────── helpers ───────────────────────────────── */

/**
 * " in Berlin" — but not " in Remote".
 *
 * The location column holds whatever the source published, and plenty of sources publish a
 * working arrangement there rather than a place: "Remote", "Hybrid", "Anywhere", "WFH". Prefixing
 * "in" turns those into sentences no person would write, and it went out in a letter:
 *
 *     "I am applying for the Senior Data Engineer position at Kestrel Analytics in Remote."
 *
 * These read fine as a suffix ("… position at Kestrel Analytics, remote") but this variable is
 * used mid-sentence in the templates, so the honest answer is to say nothing. A location that is
 * only an arrangement adds nothing the employer does not already know about their own listing.
 */
const ARRANGEMENT_NOT_A_PLACE =
  /^(?:remote|fully[\s-]?remote|remote[\s-]?first|anywhere|worldwide|global|hybrid|on[\s-]?site|onsite|in[\s-]?office|flexible|wfh|work from home|distributed|various|multiple locations|n\/a|tbd|unspecified)\b/i;

function placeClause(location: string | null | undefined): string {
  const place = location?.trim();
  if (!place || ARRANGEMENT_NOT_A_PLACE.test(place)) return "";
  return ` in ${place}`;
}

function linkLine(sender: LetterSender): string {
  const entries = Object.entries(sender.links ?? {}).filter(([, url]) => url);
  return entries.map(([label, url]) => `${label}: ${url}`).join(" | ");
}

function substitute(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => values[key] ?? "");
}

/** Splits a rendered email into its Subject: line and the body below it. */
function splitSubject(rendered: string): { subject: string; body: string } {
  const match = rendered.match(/^\s*Subject:\s*(.+?)\s*\n([\s\S]*)$/);
  if (!match) return { subject: "", body: rendered.trim() };
  return { subject: match[1]!.trim(), body: match[2]!.trim() };
}

/**
 * Turns the standing answers into the availability block.
 *
 * Only bulleted "- Label: value" lines with a real value count. An earlier version accepted
 * any non-heading line, which pushed the file's own instructions ("Keep each to one line —
 * these get woven into...") into a letter that was actually sent. Unanswered entries have no
 * value and are skipped, so a half-filled file degrades to silence rather than nonsense.
 */
function availabilityLines(answers: string): string {
  // Empty rather than a stand-in: the email's closing paragraph already offers a
  // conversation, and the two together read as the same sentence twice.
  return answeredFacts(answers).slice(0, 3).join("\n");
}

/**
 * First N sentences of a paragraph, for the chat-length pitch.
 *
 * The terminator has to be followed by whitespace or the end of the text, or "React.js" ends
 * a sentence — which cut a WhatsApp message down to "Spearheaded the PDMI project in React."
 */
function firstSentences(text: string, count: number): string {
  const sentences = text.replace(/\s+/g, " ").match(/.*?[.!?](?=\s|$)/g);
  if (!sentences) return text.trim();
  return sentences.slice(0, count).join(" ").trim();
}

/**
 * A chat-length project mention: one sentence, cut at a clause boundary.
 *
 * A WhatsApp message is 40–70 words in total, so it cannot carry the full 190-character
 * citation the email uses.
 */
function shortenToClause(text: string, maxChars: number): string {
  const sentence = firstSentences(text, 1);
  if (sentence.length <= maxChars) return sentence;
  const cut = sentence.slice(0, maxChars).lastIndexOf(", ");
  const trimmed = cut > 40 ? sentence.slice(0, cut) : sentence.slice(0, maxChars);
  return `${trimmed.replace(/[,;:]\s*$/, "")}.`;
}

/** Pulls just the notice/availability fact out of the standing answers. */
function noticeLine(answers: string): string {
  const line = answers
    .replace(/<!--[\s\S]*?-->/g, "")
    .split("\n")
    .filter((l) => /^\s*[-*•]\s+/.test(l))
    .map((l) => l.replace(/^\s*[-*•]\s+/, "").trim())
    .filter((l) => /^[^:]{1,60}:\s*\S/.test(l))
    .find((l) => /notice|availab|immediate|start/i.test(l));
  return line ? `${line} ` : "";
}

/** Collapses the blank-line runs left behind by empty placeholders. */
export function tidy(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
