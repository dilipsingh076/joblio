import "../env.js";
import { AiError, AiQuotaError, generateJsonWithMeta, type AiProvider } from "../ai.js";
import { answersForJob } from "../claims.js";
import { DEFAULT_PROFILE_ID } from "../db.js";
import {
  answeredFacts,
  findCvClaim,
  findExperienceMismatch,
  findUnsupportedClaim,
  hasAvailabilityFacts,
  unknownTopicsRule,
} from "../claims.js";
import { cvProjects, experienceFigure, projectsForRole } from "../cvfacts.js";
import {
  canonicalSubject,
  polishEmailBody,
  polishText,
  type LetterShape,
} from "./polish.js";
import {
  describesTheJob,
  findWritingFault,
  writingRules,
  type WritingContext,
} from "./writing.js";
import { findPlaceholder } from "../placeholders.js";
import { cvRecord } from "../cvdata.js";
import { loadProfile, type Profile } from "../profile.js";
import type { Draft, JobRecord } from "../types.js";

/**
 * Drafting through a local Ollama model — free, offline, no API key.
 *
 * One field per request, not all of them at once. That is a deliberate
 * performance decision backed by measurement on an M3/16GB with qwen2.5:7b:
 *
 *   - generation runs at ~17.5 tok/s and is the entire cost of a draft;
 *   - asking for four fields in one call produced 1333 tokens (92s) and blew
 *     every length limit — a 389-word email against a 120-180 word spec;
 *   - asking for the email alone produced 161 words, in spec, in 225 tokens;
 *   - warm prompt evaluation is ~0.22s for a 1200-token system prompt, so extra
 *     requests cost almost nothing.
 *
 * Several small focused calls are therefore both faster and more accurate than
 * one big one. Concurrency was also measured and does not help — Ollama
 * serialises requests on this hardware — so throughput comes only from emitting
 * fewer tokens.
 */

export const DEFAULT_HOST = process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434";
/**
 * qwen2.5:3b by default, measured against 7b on the real prompts on an M3:
 *
 *   7b  13.7s per email, 133 words, 5/5 in spec
 *   3b   6.4s per email, 143 words, 5/5 in spec   <-- with the word floor below
 *
 * Both cite the right projects and neither broke a claim rule. 3b undershoots the
 * length on its own, which is what WORD_BOUNDS corrects. Set OLLAMA_MODEL=qwen2.5:7b
 * for slightly better prose at roughly double the wait.
 */
export const DEFAULT_MODEL = process.env.OLLAMA_MODEL ?? "qwen2.5:3b";

/** Keeps the model resident between jobs so a batch pays no reload cost. */
const KEEP_ALIVE = process.env.OLLAMA_KEEP_ALIVE ?? "10m";

/**
 * Measured output throughput, for batch ETAs. Bigger models are slower per token,
 * so the estimate follows the model actually in use rather than a fixed number.
 */
const IS_LARGER_MODEL = /(^|:)(e4b|7b|8b|9b|13b|14b|32b|70b)/i.test(DEFAULT_MODEL);
export const TOKENS_PER_SECOND = IS_LARGER_MODEL ? 17.5 : 34;

/**
 * How many words to ask for, which is not the same as how many to deliver.
 *
 * A 3B model lands 10-20% under whatever it is told, and the tidy-up then removes
 * the empty sentences it padded with — together about 40 words. Asking for the
 * finished length gave 74-word letters. A 7B model tracks the instruction closely,
 * so asking it for 190+ just makes it slow: 52s a draft against 12s.
 */
const LENGTH_ASK = IS_LARGER_MODEL ? { min: 150, max: 190 } : { min: 190, max: 230 };

export type DraftField = "email" | "whatsapp" | "cover";

/** Approximate generated tokens per field, for ETA maths. */
export const FIELD_TOKEN_COST: Record<DraftField, number> = {
  email: 230,
  whatsapp: 90,
  cover: 370,
};

export function estimateSeconds(fields: DraftField[]): number {
  const tokens = fields.reduce((sum, field) => sum + FIELD_TOKEN_COST[field], 0);
  return Math.max(1, Math.round(tokens / TOKENS_PER_SECOND));
}

/**
 * Word bounds per field, enforced after generation.
 *
 * A smaller model undershoots: qwen2.5:3b averaged 103 words against a 120-180
 * spec, with 2 of 5 drafts inside it. Rejecting a short draft and nudging on the
 * retry is what makes a 3B model usable — one retry at 6s still beats 13s on the
 * 7B, and most attempts pass first time.
 *
 * The ceilings are generous: they catch a runaway, not a slightly long letter.
 */
const WORD_BOUNDS: Record<DraftField, { min: number; max: number }> = {
  email: { min: 110, max: 230 },
  whatsapp: { min: 25, max: 110 },
  cover: { min: 200, max: 450 },
};

const BODY_FIELD: Record<DraftField, string> = {
  email: "emailBody",
  whatsapp: "whatsappMessage",
  cover: "coverLetter",
};

function countWords(text: string): number {
  return text.trim() === "" ? 0 : text.trim().split(/\s+/).length;
}

export class OllamaError extends Error {
  readonly retryable: boolean;
  constructor(message: string, options: { retryable?: boolean; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = "OllamaError";
    this.retryable = options.retryable ?? false;
  }
}

// ------------------------------------------------------------------- prompts

const SHARED_RULES = `You write job applications for one candidate, using the candidate profile below.

Hard rules:
- Use ONLY facts from the profile. Never invent an employer, job title, date, degree, certification, tool, or metric that is not there. If the job wants something the candidate lacks, leave it out.
- Never output a placeholder or bracketed stand-in such as [Company Name] or [your name]. If a detail is unknown, write around it.
- If the job record says the company was not given, do not name one — write to "the hiring team".
- British spelling. Direct and professional: no flattery, no "I am writing to express my keen interest", no exclamation marks.
- Lead with the candidate's named projects, not their employers. Write "on the PDMI project I built X" rather than "at Acme Ltd I was a developer" — the work is the evidence. Name an employer only where it adds credibility, in parentheses after the project.
- The projects most relevant to this role are listed under "## Relevant projects" below. Prefer those. Never invent a project, a client or a metric that is not in the profile.`;

/** Identical prefix on every call, so warm prompt cost stays trivial. */
function buildSystemPrompt(profile: Profile, writing: WritingContext): string {
  const sender = profile.sender;
  const contact = [
    `Name: ${sender.name}`,
    `Email: ${sender.email}`,
    sender.phone ? `Phone: ${sender.phone}` : "",
    sender.location ? `Location: ${sender.location}` : "",
    ...Object.entries(sender.links ?? {})
      .filter(([, url]) => url)
      .map(([label, url]) => `${label}: ${url}`),
  ].filter(Boolean);

  // Only *answered* facts go in. Passing answers.md verbatim put its empty
  // labels and its own instruction comment in front of the model, which is what
  // invited it to fill the availability gap itself.
  const facts = answeredFacts(profile.answers);
  const unknown = unknownTopicsRule(profile.answers);
  const rules = [SHARED_RULES, unknown].filter(Boolean).join("\n");
  const sections = [rules, "# Candidate profile", "## Contact", contact.join("\n")];
  if (profile.cv) sections.push("## CV", profile.cv);
  const figure = experienceFigure(profile.cv);
  if (figure) {
    sections.push(
      "## Experience length",
      `The candidate has ${figure} years of experience. Use this figure if you state one; do not ` +
        `count the dated roles yourself and do not give a different number.`,
    );
  }
  if (facts.length > 0) sections.push("## Standing answers", facts.map((f) => `- ${f}`).join("\n"));
  return sections.join("\n\n");
}

/**
 * The two CV projects closest to this role, named for the model.
 *
 * Without this the model picks whatever project it read last, which for a Data
 * Analyst opening meant a paragraph about meeting scheduling.
 */
function projectShortlist(cv: string, job: JobRecord, instructions?: string): string {
  const all = cvProjects(cv);
  const forRole = projectsForRole(all, job.role);

  /**
   * A project the user named is shown to the model even when the role match did not pick it.
   *
   * The shortlist is two projects deep, chosen by how well they match the role. That is right by
   * default and exactly wrong when someone asks for a particular one: "mention All Talk Chat" could
   * not be honoured, because the letter writer had never been shown All Talk Chat. A model cannot
   * write about work it cannot see, so the ask silently produced a letter about something else.
   */
  const asked = instructions?.trim().toLowerCase() ?? "";
  const named = asked ? all.filter((project) => asked.includes(project.name.toLowerCase())) : [];
  const picked = [...named, ...forRole.filter((p) => !named.some((n) => n.name === p.name))];

  if (picked.length === 0) return "";
  const lines = picked.map(
    (project) =>
      `- ${project.name}${project.employer ? ` (${project.employer})` : " (personal project)"}: ` +
      project.bullets.slice(0, 2).join(" "),
  );
  return `\n## Relevant projects\n${lines.join("\n")}`;
}

function jobDescription(job: JobRecord): string {
  const lines = [
    job.company
      ? `Company: ${job.company}`
      : "Company: NOT GIVEN — do not invent one; address the hiring team.",
    `Role: ${job.role}`,
    job.location ? `Location: ${job.location}` : "",
    job.contactName ? `Contact person: ${job.contactName}` : "",
  ];
  if (job.notes && job.notes !== job.raw) {
    lines.push(`Listing notes: ${job.notes}`);
  }
  const jd = job.raw?.trim() || job.notes?.trim();
  if (jd) {
    lines.push(`\n## Job Description & Requirements:\n${jd}`);
  }
  return lines.filter(Boolean).join("\n");
}

/**
 * Per-field requests. The length target sits in the *user* turn rather than
 * buried in a long system prompt — that is what made the model respect it
 * (161 words instead of 389).
 *
 * maxLength is a runaway ceiling, not a style control: the grammar enforces it
 * exactly and truncates mid-word, so each is set well clear of the target.
 */
const REQUESTS: Record<
  DraftField,
  {
    /**
     * Takes whether the profile states availability. "State availability" used to
     * be unconditional here, which is why every draft invented a start date: the
     * model was obeying the instruction, and the claim guard then rejected it and
     * paid for a whole second generation. An instruction that asks only for what
     * is known is worth more than any amount of prohibition after the fact.
     */
    instruction: (knowsAvailability: boolean) => string;
    schema: unknown;
    fields: readonly string[];
  }
> = {
  email: {
    instruction: (knowsAvailability) =>
      `Write a personalized, tailored job application email for this opening based directly on the Job Description & Requirements provided above. ` +
      `Between ${LENGTH_ASK.min} and ${LENGTH_ASK.max} words — do not write fewer than ${LENGTH_ASK.min}. ` +
      "Plain text with real line breaks. " +
      "Open by naming the role, directly reference key requirements or technologies mentioned in the Job Description, and connect them with 2 or 3 concrete reasons and projects drawn from the candidate's CV. " +
      (knowsAvailability ? "State availability using the standing answers. " : "") +
      "Close with a professional call to action, and mention that the CV is attached. " +
      "Do NOT output a subject line, title headers, or placeholders. Do NOT use canned fallback template phrases — write authentically from the JD. " +
      "Write the body only — no subject line.",
    schema: {
      type: "object",
      properties: { emailBody: { type: "string" } },
      required: ["emailBody"],
    },
    fields: ["emailBody"],
  },
  whatsapp: {
    instruction: () =>
      "Write a short WhatsApp message to the recruiter about this opening. 40-70 words, plain text, " +
      "reading like a person typing in a chat. No 'Dear', no markdown, no formal signature beyond the " +
      "first name. Name the role, give one genuine reason from the CV, and offer the CV.",
    schema: {
      type: "object",
      properties: { whatsappMessage: { type: "string" } },
      required: ["whatsappMessage"],
    },
    fields: ["whatsappMessage"],
  },
  cover: {
    instruction: (knowsAvailability) =>
      "Write a cover letter for this opening." +
      (knowsAvailability ? " Close by stating availability from the standing answers." : "") +
      " 250-350 words in markdown, more specific than a short " +
      "email and not a restatement of one. Draw on named projects from the CV.",
    schema: {
      type: "object",
      properties: { coverLetter: { type: "string" } },
      required: ["coverLetter"],
    },
    fields: ["coverLetter"],
  },
};

// -------------------------------------------------------------------- status

export interface OllamaStatus {
  reachable: boolean;
  host: string;
  model: string;
  models: string[];
  modelPresent: boolean;
  error?: string;
}

/**
 * Loads the model into memory without generating anything.
 *
 * The first draft of a session pays the load: 21s against 6s for every draft
 * after it. Doing it when the UI starts — while the user is still reading the
 * dashboard — means the first one they ask for is as quick as the rest. Failure
 * is ignored: this is an optimisation, not a dependency.
 */
export async function warmUp(): Promise<boolean> {
  try {
    const response = await fetch(`${DEFAULT_HOST}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      // An empty prompt loads the weights and returns immediately.
      body: JSON.stringify({ model: DEFAULT_MODEL, keep_alive: KEEP_ALIVE }),
      signal: AbortSignal.timeout(120_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function status(): Promise<OllamaStatus> {
  const base: OllamaStatus = {
    reachable: false,
    host: DEFAULT_HOST,
    model: DEFAULT_MODEL,
    models: [],
    modelPresent: false,
  };
  try {
    const response = await fetch(`${DEFAULT_HOST}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) return { ...base, error: `HTTP ${response.status} from ${DEFAULT_HOST}` };
    const payload = (await response.json()) as { models?: Array<{ name?: string }> };
    const models = (payload.models ?? []).map((m) => m.name ?? "").filter(Boolean);
    return {
      ...base,
      reachable: true,
      models,
      modelPresent: models.some((m) => m === DEFAULT_MODEL || m.split(":")[0] === DEFAULT_MODEL),
    };
  } catch (error) {
    return { ...base, error: (error as Error).message };
  }
}

export async function available(): Promise<boolean> {
  const s = await status();
  return s.reachable && s.modelPresent;
}

// --------------------------------------------------------------------- calls

interface ChatResponse {
  message?: { content?: string };
  error?: string;
  eval_count?: number;
}

const TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS ?? 180_000);

/** Tokens generated by the most recent draft — surfaced for verification. */
let lastEvalCount = 0;
export function lastGeneratedTokens(): number {
  return lastEvalCount;
}

async function chat(
  system: string,
  user: string,
  schema: unknown,
  timeoutMs = TIMEOUT_MS,
  model = DEFAULT_MODEL,
): Promise<ChatResponse> {
  let response: Response;
  try {
    response = await fetch(`${DEFAULT_HOST}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        stream: false,
        format: schema,
        keep_alive: KEEP_ALIVE,
        // Low temperature: these letters want accuracy and length compliance,
        // not variety. It is not a fix for rule-breaking — lowering it from 0.6
        // to 0.2 barely moved the retry rate (5/8 to 4/8), because the cause was
        // a contradictory instruction rather than sampling.
        options: { temperature: 0.3, top_p: 0.9, num_ctx: 8192 },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const message = (error as Error).message;
    throw new OllamaError(
      /abort|timeout/i.test(message)
        ? `Ollama timed out after ${timeoutMs / 1000}s — try a smaller model (OLLAMA_MODEL=llama3.2:3b)`
        : `cannot reach Ollama at ${DEFAULT_HOST} — start it with "ollama serve" and try again`,
      { cause: error },
    );
  }

  const payload = (await response.json().catch(() => ({}))) as ChatResponse;
  if (!response.ok) {
    const detail = payload.error ?? `HTTP ${response.status}`;
    throw new OllamaError(
      /not found|no such model|pull/i.test(detail)
        ? `model "${DEFAULT_MODEL}" is not pulled — run: ollama pull ${DEFAULT_MODEL}`
        : `Ollama refused the request: ${detail}`,
      { retryable: response.status >= 500 },
    );
  }
  return payload;
}

export interface ChatJsonOptions {
  /** Overrides the default request timeout (in milliseconds) for this call. */
  timeoutMs?: number;
  /** Overrides OLLAMA_MODEL for this call. */
  model?: string;
  /** Profile whose AI usage quota is checked/counted for hosted providers. */
  profileId?: string;
}

/**
 * One schema-constrained call, for callers outside the per-field draft loop.
 *
 * Exported so template generation and post extraction reuse the provider-neutral
 * AI layer (`src/ai.ts`) with timeout handling, fallback, quota tracking, and
 * error mapping instead of growing a second fetch of their own.
 */
export async function chatJson(
  system: string,
  user: string,
  schema: unknown,
  options?: ChatJsonOptions,
): Promise<Record<string, unknown>> {
  try {
    const result = await generateJsonWithMeta({
      system,
      prompt: user,
      schema,
      timeoutMs: options?.timeoutMs ?? TIMEOUT_MS,
      profileId: options?.profileId ?? DEFAULT_PROFILE_ID,
      ollamaModel: options?.model,
      temperature: 0.3,
    });
    return result.data;
  } catch (error) {
    if (error instanceof AiQuotaError || error instanceof OllamaError) throw error;
    if (error instanceof AiError) {
      throw new OllamaError(error.message, { retryable: error.retryable, cause: error });
    }
    throw error;
  }
}

/** Reads the model's JSON, recovering from a stray code fence. */
function parseJson(
  content: string,
  required: readonly string[],
  answers: string,
  cv: string,
  writing: WritingContext,
): Record<string, string> {
  const candidates = [content];
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced?.[1]) candidates.push(fenced[1]);
  const braced = content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1);
  if (braced.startsWith("{")) candidates.push(braced);

  for (const candidate of candidates) {
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(candidate) as Record<string, unknown>;
    } catch {
      continue;
    }
    const missing = required.filter(
      (key) => typeof value[key] !== "string" || (value[key] as string).trim() === "",
    );
    if (missing.length > 0) {
      throw new OllamaError(`the model left these fields empty: ${missing.join(", ")}`, {
        retryable: true,
      });
    }
    const texts = required.map((key) => value[key] as string);
    const placeholder = findPlaceholder(...texts);
    if (placeholder) {
      throw new OllamaError(`the model left a placeholder ${JSON.stringify(placeholder)}`, {
        retryable: true,
      });
    }
    const mismatch = findExperienceMismatch(cv, ...texts);
    if (mismatch) {
      throw new OllamaError(`the model wrote ${mismatch}`, { retryable: true });
    }
    const claim = findUnsupportedClaim(answers, ...texts);
    if (claim) {
      throw new OllamaError(`the model claimed ${claim} — profile/answers.md does not state it`, {
        retryable: true,
      });
    }
    /**
     * The same check the send path runs, run here so the model gets to try again.
     *
     * `findWritingFault` below already looks for invented technologies, but it needs a trigger phrase
     * — "my experience with X" — and measured against the five real failures on disk it caught two.
     * The three it missed were the worst of them, because a claim does not need a trigger phrase to be
     * a claim:
     *
     *   "the opportunity to work with C++ as I have extensive experience in front-end development"
     *   "My background in Go, as evidenced by my experience with micro frontends"
     *   "I am comfortable with SQL and with the interface layer that sits on top of it"
     *
     * The CV check caught all five. Running it here turns a letter that would be refused at
     * send time into a retry, which is the difference between a clean draft and a blocked one — and
     * for `draft --all`, between 202 usable letters and 202 with nine landmines in them.
     *
     * Both are kept. They fail differently: this one knows a list of technologies (and employers, degrees,
     * certificates and figures) and finds them anywhere; the other spots a claim about a tool nobody has heard of.
     */
    const invented = findCvClaim(texts.join("\n\n"), { text: cv, years: writing.years, answers }, writing);
    if (invented) throw new OllamaError(`the model claimed ${invented}`, { retryable: true });

    const fault = findWritingFault(writing, ...texts);
    if (fault) throw new OllamaError(`the draft was rejected because ${fault}`, { retryable: true });
    return Object.fromEntries(required.map((key) => [key, (value[key] as string).trim()]));
  }
  throw new OllamaError("could not read JSON out of the model's reply", { retryable: true });
}

/** One field, with retries — a local model is inconsistent run to run. */
async function generateField(
  field: DraftField,
  system: string,
  job: JobRecord,
  answers: string,
  relevantProjects: string,
  cv: string,
  writing: WritingContext,
  shape: LetterShape,
  instructions?: string,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<{ values: Record<string, string>; changes: string[]; provider: AiProvider; model: string }> {
  const request = REQUESTS[field];
  // The shortlist rides in the user turn, next to the job it was picked for.
  const user = [
    request.instruction(hasAvailabilityFacts(answers)),
    // In the user turn, not the system prompt. With these in the system prompt the
    // model broke them on nearly every draft and every draft paid two retries —
    // 19.1s each against a 6.4s floor.
    writingRules(writing),
    "",
    jobDescription(job),
    relevantProjects,
    /**
     * Last, and in the user turn.
     *
     * The same reason the writing rules sit here rather than in the system prompt: an instruction
     * buried in a long cached prefix gets ignored, and this one is the whole point of the retry the
     * user just asked for.
     */
    instructions?.trim() ? `The person applying has asked for this specifically: ${instructions.trim()}` : "",
  ]
    .filter((part) => part !== "")
    .join("\n");
  const maxAttempts = 3;
  const bounds = WORD_BOUNDS[field];
  let last: unknown;
  let nudge = "";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      let generated: Awaited<ReturnType<typeof generateJsonWithMeta>>;
      try {
        generated = await generateJsonWithMeta({
          system,
          prompt: nudge ? `${user}\n\n${nudge}` : user,
          schema: request.schema,
          timeoutMs: TIMEOUT_MS,
          profileId,
          ollamaModel: DEFAULT_MODEL,
          temperature: 0.3,
        });
      } catch (error) {
        if (error instanceof AiQuotaError) throw error;
        if (error instanceof AiError) {
          throw new OllamaError(error.message, { retryable: error.retryable, cause: error });
        }
        throw error;
      }
      const content = generated.rawText.trim();
      if (!content) throw new OllamaError("Ollama returned an empty response", { retryable: true });
      const parsed = parseJson(content, request.fields, answers, cv, writing);

      // Tidy first, then measure. Measuring the raw reply let 74-word letters
      // through: the floor passed on the model's text, and polish then dropped the
      // filler sentences that had been making up the difference. What matters is
      // the length of what actually gets sent.
      const key = BODY_FIELD[field];
      const raw = parsed[key] ?? "";
      const polished = field === "email"
        ? polishEmailBody(raw, shape)
        : { body: polishText(raw), changes: [] as string[], straySubject: undefined };
      const body = polished.body;
      parsed[key] = body;
      const words = countWords(body);
      if (words < bounds.min) {
        nudge =
          `Your previous attempt came to ${words} words once the empty phrases were removed, ` +
          `which is too short. Write a fuller version of at least ${bounds.min + 30} words, and ` +
          `spend the extra words on a second concrete example from the projects above — not on ` +
          `saying you are confident or a good fit.`;
        throw new OllamaError(`the draft was only ${words} words (minimum ${bounds.min})`, {
          retryable: true,
        });
      }
      if (words > bounds.max) {
        nudge = `Your previous attempt was ${words} words, far too long. Cut it to about ${
          Math.round((bounds.min + bounds.max) / 2)
        } words.`;
        throw new OllamaError(`the draft ran to ${words} words (maximum ${bounds.max})`, {
          retryable: true,
        });
      }

      lastEvalCount += generated.evalCount ?? 0;
      return {
        values: parsed,
        changes: polished.changes,
        provider: generated.provider,
        model: generated.model,
      };
    } catch (error) {
      if (error instanceof AiQuotaError) throw error;
      last = error;
      const retryable = error instanceof OllamaError && error.retryable;
      if (!retryable || attempt === maxAttempts) throw error;
      console.warn(`  ollama ${field} attempt ${attempt}: ${(error as Error).message}; retrying`);
    }
  }
  throw last instanceof Error ? last : new OllamaError(String(last));
}

export interface OllamaDraftOptions {
  /** Which fields to generate. Defaults to the email only. */
  fields?: DraftField[];
  /** Merge onto an existing draft, e.g. adding a cover letter later. */
  base?: Draft;
  /** Extra guidance for this one letter, from the user. */
  instructions?: string;
  /** Profile whose AI usage quota is checked/counted for hosted providers. */
  profileId?: string;
}

export async function draftWithOllama(
  job: JobRecord,
  options: OllamaDraftOptions = {},
): Promise<Draft> {
  const fields = options.fields ?? ["email"];
  const profileId = options.profileId ?? DEFAULT_PROFILE_ID;
  const loaded = await loadProfile(profileId);
  const answers = answersForJob(loaded.answers, `${job.location ?? ""} ${job.role} ${job.raw ?? ""}`);
  // The CV with the person's corrections, for the prompt and for every check on what comes back.
  const record = await cvRecord(profileId);
  const profile = { ...loaded, answers, cv: record.text };
  const system = buildSystemPrompt(profile, {
    role: job.role,
    cv: profile.cv,
    hasListingDetails: describesTheJob(job.raw || job.notes),
  });
  const shortlist = projectShortlist(profile.cv, job, options.instructions);
  const writing: WritingContext = {
    role: job.role,
    cv: profile.cv,
    hasListingDetails: describesTheJob(job.raw || job.notes),
    company: job.company?.trim() || undefined,
    years: record.years,
  };
  lastEvalCount = 0;

  const shape: LetterShape = {
    greetingName: job.contactName?.trim() || "Hiring Team",
    senderName: profile.sender.name,
    hasCompany: Boolean(job.company?.trim()),
    hasListingDetails: writing.hasListingDetails,
  };

  const out: Record<string, string> = {};
  const tidied: string[] = [];
  let usedProvider: AiProvider = "ollama";
  let usedModel = DEFAULT_MODEL;
  for (const field of fields) {
    const result = await generateField(
      field, system, job, profile.answers, shortlist, profile.cv, writing, shape,
      options.instructions, profileId,
    );
    Object.assign(out, result.values);
    tidied.push(...result.changes);
    usedProvider = result.provider;
    usedModel = result.model;
  }
  if (tidied.length > 0) {
    console.warn(`  tidied the draft: ${[...new Set(tidied)].join("; ")}`);
  }

  const base = options.base;
  return {
    subject: canonicalSubject(job.role, profile.sender.name),
    emailBody: out.emailBody ?? base?.emailBody ?? "",
    coverLetter: out.coverLetter ?? base?.coverLetter ?? "",
    whatsappMessage: out.whatsappMessage ?? base?.whatsappMessage,
    generatedBy: usedProvider,
    generatedAt: new Date().toISOString(),
    model: usedModel,
  };
}
