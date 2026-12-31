import { readdirSync } from "node:fs";
import { AiQuotaError, assertAiQuota, incrementAiUsage } from "../ai.js";
import { answersForJob } from "../claims.js";
import { DEFAULT_PROFILE_ID } from "../db.js";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
// The SDK's zod helper is built against zod v4; import the matching subpath so
// the schema types line up (zod >=3.25 ships v4 under `zod/v4`).
import * as z from "zod/v4";
import { cvRecord } from "../cvdata.js";
import { loadProfile, type Profile } from "../profile.js";
import type { Draft, JobRecord } from "../types.js";
import {
  answeredFacts,
  findCvClaim,
  findExperienceMismatch,
  findUnsupportedClaim,
  unknownTopicsRule,
} from "../claims.js";
import { cvProjects, experienceFigure, projectsForRole } from "../cvfacts.js";
import { canonicalSubject, polishEmailBody, polishText } from "./polish.js";
import {
  describesTheJob,
  findWritingFault,
  writingRules,
  type WritingContext,
} from "./writing.js";

export const MODEL = "claude-opus-5";

const DraftSchema = z.object({
  subject: z.string().describe("Email subject line. Include the role title and the applicant's name."),
  emailBody: z
    .string()
    .describe(
      "The email body as plain text with real line breaks. No markdown, no subject line, no placeholders.",
    ),
  coverLetter: z
    .string()
    .describe(
      "A one-page cover letter in markdown, suitable to attach or paste. No placeholders.",
    ),
  whatsappMessage: z
    .string()
    .describe(
      "A short WhatsApp message to the recruiter: 40-70 words, 3-4 short lines, plain text. " +
        "No subject line, no 'Dear', no formal signature block beyond the sender's first name, " +
        "no markdown. It must read like a person typing in a chat, not a pasted letter.",
    ),
});

const INSTRUCTIONS = `You write job applications on behalf of one candidate. For each job record you are given, produce an application email, a matching cover letter, and a short WhatsApp message.

Hard rules:
- Use ONLY facts present in the candidate profile below. Never invent an employer, job title, date, degree, certification, tool, or metric that does not appear there. If the job asks for something the candidate does not have, do not claim it — either omit it or position the nearest genuine experience honestly.
- Never leave a placeholder, bracket, or "TBD" in the output. If a detail is unknown (for example the hiring manager's name), write around it rather than guessing.
- Address the specific company and role. A letter that would read identically for a different employer has failed. When the record says the company was not given, do not name one and do not use a placeholder — write to "the hiring team" and let the role carry the specificity.
- Where the job record includes requirements, notes, or a skill list, respond to those specifics using the candidate's real matching experience.
- Lead with the candidate's named projects rather than their employers: "on the PDMI project I built X", not "at Acme Ltd I was a developer". The work is the evidence. Name an employer only where it adds credibility, in parentheses after the project name. Each job record comes with the projects most relevant to that role — prefer those.

Style:
- Direct and professional. No flattery about the company, no "I am writing to express my keen interest", no "dynamic team player", no exclamation marks.
- Email body: 120-180 words. Open with the role being applied for, give two or three concrete reasons the candidate fits, close with a single call to action. Mention that the CV is attached. Availability is covered by the rules above: state it only if the profile gives it.
- Cover letter: 250-350 words, tighter and more specific than the email, not a restatement of it.
- WhatsApp message: 40-70 words. This is a chat message, so it is the one place to be a little warmer and less formal. Name the role and company in the first line, give one genuine reason the candidate fits, and offer the CV. Do not paste the email into it and do not use markdown.
- Write in the first person as the candidate. British spelling. The market is the UAE, so visa status and notice period matter when the profile states them.`;

/**
 * The cached prefix. This string MUST be byte-identical across every job in a
 * run — a date, counter, or job detail in here invalidates the prompt cache and
 * every subsequent request pays full price for the whole CV.
 */
function buildSystemPrompt(profile: Profile): string {
  const sections = [INSTRUCTIONS, "# Candidate profile", "## Contact"];
  const sender = profile.sender;
  const contact = [
    `Name: ${sender.name}`,
    `Email: ${sender.email}`,
    sender.phone ? `Phone: ${sender.phone}` : "",
    sender.location ? `Location: ${sender.location}` : "",
    ...Object.entries(sender.links ?? {}).map(([label, url]) => `${label}: ${url}`),
  ].filter(Boolean);
  sections.push(contact.join("\n"));

  if (profile.cv) sections.push("## CV", profile.cv);
  // Only answered facts, for the same reason as the Ollama path: empty labels
  // and the file's instruction comment invited the model to invent a start date.
  const facts = answeredFacts(profile.answers);
  if (facts.length > 0) {
    sections.push("## Standing answers", facts.map((fact) => `- ${fact}`).join("\n"));
  }
  const unknown = unknownTopicsRule(profile.answers);
  if (unknown) sections[0] = `${sections[0]}\n${unknown}`;
  // These do not vary per job for a given listing shape, so they stay in the
  // cached prefix rather than the user turn.
  sections[0] = `${sections[0]}\n${writingRules({ role: "", cv: profile.cv, hasListingDetails: true })}`;

  const figure = experienceFigure(profile.cv);
  if (figure) {
    sections.push(
      "## Experience length",
      `The candidate has ${figure} years of experience. Use this figure if you state one; do not ` +
        `count the dated roles yourself and do not give a different number.`,
    );
  }

  return sections.join("\n\n");
}

function buildUserPrompt(job: JobRecord, cv: string): string {
  const lines = [
    job.company
      ? `Company: ${job.company}`
      : "Company: NOT GIVEN. The listing named only the role and a contact address. Do not invent or guess an employer name, and do not write a placeholder — address the team generically instead.",
    `Role: ${job.role}`,
    job.location ? `Location: ${job.location}` : "",
    job.contactName ? `Contact person: ${job.contactName}` : "",
    job.contactPhone ? "Applying over WhatsApp as well as email." : "",
  ];
  if (job.notes && job.notes !== job.raw) {
    lines.push(`Listing notes: ${job.notes}`);
  }
  const jd = job.raw?.trim() || job.notes?.trim();
  if (jd) {
    lines.push(`\n## Job Description & Requirements:\n${jd}`);
  }
  const picked = projectsForRole(cvProjects(cv), job.role);
  const projects =
    picked.length > 0
      ? `\n\n## Relevant projects for this role\n${picked
          .map(
            (project) =>
              `- ${project.name}${project.employer ? ` (${project.employer})` : " (personal project)"}: ` +
              project.bullets.slice(0, 2).join(" "),
          )
          .join("\n")}`
      : "";
  return `Write the application for this opening.\n\n${lines.filter(Boolean).join("\n")}${projects}`;
}

export class ClaudeDraftError extends Error {
  readonly retryable: boolean;
  /** True when Claude is unusable for the whole run, not just this job. */
  readonly fatal: boolean;
  constructor(
    message: string,
    options: { retryable?: boolean; fatal?: boolean; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "ClaudeDraftError";
    this.retryable = options.retryable ?? false;
    this.fatal = options.fatal ?? false;
  }
}

const NO_CREDENTIAL =
  "no Anthropic credential found — set ANTHROPIC_API_KEY in .env for tailored drafts (templates used instead)";

/**
 * Mirrors the SDK's credential resolution order well enough to tell, without a
 * network call, whether a credential exists at all. The SDK's own failure for
 * this case surfaces as an untyped error at request time, so checking here is
 * what lets us report something actionable instead of relaying that text.
 */
export function hasResolvableCredential(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return true;
  // Workload identity federation.
  if (env.ANTHROPIC_FEDERATION_RULE_ID && env.ANTHROPIC_SERVICE_ACCOUNT_ID) return true;

  // A profile stored by `ant auth login`.
  const configDir =
    env.ANTHROPIC_CONFIG_DIR ??
    (process.platform === "win32"
      ? env.APPDATA
        ? join(env.APPDATA, "Anthropic")
        : undefined
      : env.HOME
        ? join(env.HOME, ".config", "anthropic")
        : undefined);
  if (!configDir) return false;
  try {
    return readdirSync(join(configDir, "credentials")).some((name) => name.endsWith(".json"));
  } catch {
    return false;
  }
}

let client: Anthropic | undefined;
function getClient(): Anthropic {
  if (!hasResolvableCredential()) {
    throw new ClaudeDraftError(NO_CREDENTIAL, { fatal: true });
  }
  // Zero-arg constructor resolves ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, or
  // an `ant auth login` profile — so we don't pass a key ourselves.
  client ??= new Anthropic();
  return client;
}

/**
 * Set once when Claude turns out to be unusable for structural reasons (no
 * credential, no access). Every later job in the run then goes straight to the
 * template instead of re-failing an API call per job.
 */
let disabledReason: string | undefined;

export function claudeDisabledReason(): string | undefined {
  return disabledReason;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function callOnce(
  system: string,
  job: JobRecord,
  answers: string,
  cv: string,
  senderName: string,
  years: number | undefined,
  profileId: string,
): Promise<Draft> {
  assertAiQuota(profileId);
  const response = await getClient().messages.parse({
    model: MODEL,
    // Thinking is on by default on Opus 5 and max_tokens caps thinking plus
    // text together, so leave real headroom or letters truncate mid-sentence.
    max_tokens: 8000,
    system: [
      {
        type: "text",
        text: system,
        cache_control: { type: "ephemeral" },
      },
    ],
    output_config: {
      effort: "medium",
      format: zodOutputFormat(DraftSchema),
    },
    messages: [{ role: "user", content: buildUserPrompt(job, cv) }],
  });
  incrementAiUsage(profileId);

  if (response.stop_reason === "refusal") {
    throw new ClaudeDraftError(
      `Claude declined this request (${response.stop_details?.category ?? "no category"})`,
    );
  }
  if (response.stop_reason === "max_tokens") {
    throw new ClaudeDraftError("Hit max_tokens before finishing — raise max_tokens or lower effort", {
      retryable: true,
    });
  }

  const parsed = response.parsed_output;
  if (!parsed) {
    throw new ClaudeDraftError("Response did not parse against the draft schema");
  }

  const writing: WritingContext = {
    role: job.role,
    cv,
    hasListingDetails: describesTheJob(job.raw || job.notes),
  };
  const fault = findWritingFault(writing, parsed.emailBody, parsed.coverLetter);
  if (fault) throw new ClaudeDraftError(`Draft rejected because ${fault}`, { retryable: true });

  const mismatch = findExperienceMismatch(cv, parsed.emailBody, parsed.coverLetter);
  if (mismatch) {
    throw new ClaudeDraftError(`Wrote ${mismatch}`, { retryable: true });
  }
  const claim = findUnsupportedClaim(
    answers,
    parsed.emailBody,
    parsed.coverLetter,
    parsed.whatsappMessage,
  );
  if (claim) {
    throw new ClaudeDraftError(
      `Claimed ${claim} — profile/answers.md does not state it`,
      { retryable: true },
    );
  }

  const invented = findCvClaim(`${parsed.emailBody}\n\n${parsed.coverLetter}`, { text: cv, years, answers }, job);
  if (invented) throw new ClaudeDraftError(`Claimed ${invented}`, { retryable: true });

  const usage = response.usage;
  const polished = polishEmailBody(parsed.emailBody, {
    greetingName: job.contactName?.trim() || "Hiring Team",
    senderName,
    hasCompany: Boolean(job.company?.trim()),
    hasListingDetails: writing.hasListingDetails,
  });
  return {
    subject: canonicalSubject(job.role, senderName),
    emailBody: polished.body,
    coverLetter: polishText(parsed.coverLetter),
    whatsappMessage: parsed.whatsappMessage.trim(),
    generatedBy: "claude",
    generatedAt: new Date().toISOString(),
    usage: {
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
      cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
    },
  };
}

export async function draftWithClaude(
  job: JobRecord,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<Draft> {
  if (disabledReason) throw new ClaudeDraftError(disabledReason);

  const loaded = await loadProfile(profileId);
  const record = await cvRecord(profileId);
  const answers = answersForJob(loaded.answers, `${job.location ?? ""} ${job.role} ${job.raw ?? ""}`);
  const profile = { ...loaded, answers, cv: record.text };
  const system = buildSystemPrompt(profile);

  const maxAttempts = 3;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await callOnce(system, job, profile.answers, profile.cv, profile.sender.name, record.years, profileId);
    } catch (error) {
      if (error instanceof AiQuotaError) throw error;
      lastError = error;

      // Unusable for the whole run — record it so later jobs skip the attempt.
      if (error instanceof ClaudeDraftError && error.fatal) {
        disabledReason = error.message;
        throw error;
      }

      // Typed chain, most specific first. Never string-match messages.
      if (error instanceof Anthropic.AuthenticationError) {
        disabledReason = "no usable Anthropic credential (set ANTHROPIC_API_KEY or run `ant auth login`)";
        throw new ClaudeDraftError(disabledReason, { cause: error });
      }
      if (error instanceof Anthropic.PermissionDeniedError) {
        disabledReason = `this API key cannot use ${MODEL}`;
        throw new ClaudeDraftError(disabledReason, { cause: error });
      }
      if (error instanceof Anthropic.NotFoundError) {
        disabledReason = `model ${MODEL} was not found for this account`;
        throw new ClaudeDraftError(disabledReason, { cause: error });
      }
      if (error instanceof Anthropic.RateLimitError) {
        if (attempt === maxAttempts) break;
        const waitMs = 2000 * 2 ** (attempt - 1);
        console.warn(`  rate limited, retrying in ${waitMs / 1000}s`);
        await sleep(waitMs);
        continue;
      }
      if (error instanceof Anthropic.APIConnectionError) {
        if (attempt === maxAttempts) break;
        console.warn("  connection failed, retrying");
        await sleep(1000);
        continue;
      }
      if (error instanceof Anthropic.APIError) {
        // 5xx is worth one retry; other statuses are not.
        if (typeof error.status === "number" && error.status >= 500 && attempt < maxAttempts) {
          await sleep(1500);
          continue;
        }
        throw new ClaudeDraftError(`API error ${error.status ?? "?"}: ${error.message}`, {
          cause: error,
        });
      }
      if (error instanceof ClaudeDraftError) {
        if (error.retryable && attempt < maxAttempts) continue;
        throw error;
      }

      // Not an APIError and not ours: a client-side or configuration failure
      // rather than something about this job. Retrying per job would repeat the
      // same failure 40 times, so mark it fatal for the run.
      disabledReason = `Claude unavailable: ${error instanceof Error ? error.message : String(error)}`;
      throw new ClaudeDraftError(disabledReason, { fatal: true, cause: error });
    }
  }

  throw new ClaudeDraftError(`Gave up after ${maxAttempts} attempts: ${String(lastError)}`, {
    cause: lastError,
  });
}
