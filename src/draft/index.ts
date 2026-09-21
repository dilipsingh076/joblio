import "../env.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { loadProfile } from "../profile.js";
import { join } from "node:path";
import { jobOutDir } from "../paths.js";
import type { Draft, JobRecord } from "../types.js";
import { claudeDisabledReason, draftWithClaude, hasResolvableCredential } from "./claude.js";
import { available as ollamaAvailable, draftWithOllama, type DraftField } from "./ollama.js";
import { draftFromTemplate } from "./template.js";

const DRAFT_FILE = "draft.json";
const COVER_FILE = "cover.md";
const EMAIL_FILE = "email.txt";
const WHATSAPP_FILE = "whatsapp.txt";

export type Provider = "claude" | "ollama" | "template";

export interface DraftOptions {
  /** Regenerate even if a draft is already on disk. */
  force?: boolean;
  /** Force one provider instead of walking the chain. */
  provider?: Provider;
  /** Legacy shorthand for provider: "template". */
  templateOnly?: boolean;
  /**
   * Which parts to generate. Defaults to the email alone — the cover letter is
   * never emailed and costs more than half the generation time, so it is opt-in.
   */
  fields?: DraftField[];
  /** Keep fields already present on the existing draft (used to add a cover letter). */
  merge?: boolean;
  /**
   * Extra guidance for this one letter, in the user's words.
   *
   * "Mention the Cal.com integration", "keep it to three sentences", "say I can start immediately".
   * Per-job rather than a template change, because the reason to say something particular is usually
   * particular to the job being applied to.
   */
  instructions?: string;
}

/** Email plus WhatsApp unless email-only mode is on. */
export function defaultFields(): DraftField[] {
  return emailOnly() ? ["email"] : ["email", "whatsapp"];
}

/** Email-only mode: skips WhatsApp generation and hides it in the UI. */
export function emailOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.EMAIL_ONLY ?? "1").trim() !== "0";
}

export async function readDraft(id: string): Promise<Draft | undefined> {
  try {
    const text = await readFile(join(jobOutDir(id), DRAFT_FILE), "utf8");
    return JSON.parse(text) as Draft;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function writeDraft(job: JobRecord, draft: Draft): Promise<void> {
  const dir = jobOutDir(job.id);
  await mkdir(dir, { recursive: true });
  await Promise.all([
    writeFile(join(dir, DRAFT_FILE), `${JSON.stringify(draft, null, 2)}\n`, "utf8"),
    writeFile(join(dir, COVER_FILE), `${draft.coverLetter}\n`, "utf8"),
    writeFile(
      join(dir, EMAIL_FILE),
      `To: ${job.contactEmail ?? "(no address)"}\nSubject: ${draft.subject}\n\n${draft.emailBody}\n`,
      "utf8",
    ),
    writeFile(
      join(dir, WHATSAPP_FILE),
      `To: ${job.contactPhone ?? "(no number)"}\n\n${draft.whatsappMessage ?? "(none)"}\n`,
      "utf8",
    ),
  ]);
}

/**
 * Which providers to try, in order. Claude first when a credential exists (best
 * quality), then a local Ollama model (free, offline), then templates (always
 * works). Set DRAFT_PROVIDER to pin one.
 */
export async function resolveChain(options: DraftOptions = {}): Promise<Provider[]> {
  if (options.templateOnly) {
    return ["template"];
  }

  const forced = options.provider ?? envProvider();
  if (forced) {
    return [forced];
  }

  const chain: Provider[] = [];
  if (hasResolvableCredential() && !claudeDisabledReason()) chain.push("claude");
  if (await ollamaAvailable()) chain.push("ollama");

  // Fallback to static template is strictly disabled: emails must be dynamically
  // generated based on the actual job description.
  return chain;
}

function envProvider(): Provider | undefined {
  const value = process.env.DRAFT_PROVIDER?.trim().toLowerCase();
  return value === "claude" || value === "ollama" || value === "template" ? value : undefined;
}

export interface DraftResult {
  draft: Draft;
  cached: boolean;
  /** Providers that were tried and failed, with why — so nothing fails silently. */
  attempts: Array<{ provider: Provider; error: string }>;
}

async function runProvider(
  provider: Provider,
  job: JobRecord,
  options: DraftOptions,
  existing: Draft | undefined,
): Promise<Draft> {
  if (provider === "claude") return draftWithClaude(job);
  if (provider === "ollama") {
    return draftWithOllama(job, {
      fields: options.fields ?? defaultFields(),
      base: options.merge ? existing : undefined,
      instructions: options.instructions,
    });
  }
  return draftFromTemplate(job);
}

/**
 * Produce a draft for one job, walking the AI provider chain.
 * Silently falling back to static boilerplate template data is prevented.
 */
export async function draftJob(job: JobRecord, options: DraftOptions = {}): Promise<DraftResult> {
  const existing = await readDraft(job.id);
  if (!options.force && existing) {
    return { draft: existing, cached: true, attempts: [] };
  }

  const chain = await resolveChain(options);
  if (chain.length === 0) {
    throw new Error(
      "No AI drafting provider available (Ollama is not running and Claude is unconfigured). Fallback template data is disabled — please start Ollama or configure Claude to generate dynamic emails based on the job description.",
    );
  }

  const attempts: DraftResult["attempts"] = [];

  for (const provider of chain) {
    try {
      const generated = await runProvider(provider, job, options, existing);
      // Stamped here rather than inside each provider: they all quote the same profile, and one
      // of them forgetting would leave a letter whose source could not be identified later.
      const profile = await loadProfile();
      const draft = { ...generated, resumeId: profile.resumeId, resumeLabel: profile.resumeLabel };
      await writeDraft(job, draft);
      return { draft, cached: false, attempts };
    } catch (error) {
      attempts.push({
        provider,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  throw new Error(
    `Failed to generate draft from job description: ${attempts.map((a) => `${a.provider} (${a.error})`).join("; ")}`,
  );
}
