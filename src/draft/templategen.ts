import { AiQuotaError, providerModel, resolveProvider } from "../ai.js";
import { findUnsupportedClaim } from "../claims.js";
import { DEFAULT_PROFILE_ID } from "../db.js";
import { cvProjects, experienceFigure } from "../cvfacts.js";
import { loadProfile } from "../profile.js";
import type { TemplateKey } from "../templates.js";
import type { JobRecord } from "../types.js";
import { chatJson, DEFAULT_MODEL, OllamaError } from "./ollama.js";
import { polishText } from "./polish.js";
import { renderTemplate, TEMPLATE_VARIABLES } from "./template.js";

/**
 * Writing a *template* with the local model, rather than a per-job letter.
 *
 * This is the cheap path made good. A template is generated once, reviewed, and
 * then renders for every job instantly and for free — where per-job drafting
 * costs 13-25s each and has to be re-run whenever the CV changes. The catch is
 * that a template has to be right, because nobody re-reads the fiftieth letter.
 *
 * So generation is validated harder than a draft is: the candidate template is
 * rendered against a real job and the *rendered output* is checked — unknown
 * variables, leftover bracket placeholders, unsupported claims, and length. A
 * template that would produce a bad letter is rejected before it can be saved.
 */

/** Templates whose shape a model can safely produce. */
const GENERATABLE: Record<string, { words: [number, number]; shape: string; must: string[] }> = {
  email: {
    words: [120, 180],
    shape:
      "The first line must be `Subject: ` followed by a one-line subject. Then a blank line, " +
      "then a greeting using {{greetingName}}, then the body in three or four short paragraphs, " +
      "then a sign-off using {{myName}} and {{myLinks}}.",
    must: ["role", "myName", "greetingName", "projects", "pitch"],
  },
  whatsapp: {
    words: [40, 70],
    shape:
      "No subject line and no formal sign-off — this is a chat message. Two or three short " +
      "paragraphs at most, ending with the candidate's first name.",
    must: ["role", "shortProjects"],
  },
  cover: {
    words: [250, 350],
    shape:
      "A letter: the candidate's contact block from {{myName}}, {{myEmail}}{{phoneSuffix}} and " +
      "{{myLocation}}, then {{today}}, then {{companyHeading}}, a greeting, the body, and a sign-off.",
    must: ["role", "myName", "projects", "pitch"],
  },
};

export function canGenerate(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(GENERATABLE, key);
}

export interface GeneratedTemplate {
  body: string;
  /** Rendered against the sample job, so the caller can show what it produces. */
  preview: string;
  /** Soft problems worth showing but not worth rejecting over. */
  warnings: string[];
  model: string;
}

/**
 * A job with every optional field filled, used to check a template renders when
 * the company, location, contact name and notes are all present. The real list
 * has none of those, so without this the clauses around them go untested.
 */
export const EXAMPLE_JOB: JobRecord = {
  id: "example-job",
  role: "Senior Full Stack Developer",
  company: "Meridian Digital FZ-LLC",
  location: "Dubai Internet City",
  contactName: "Aisha Rahman",
  contactEmail: "careers@example.invalid",
  contactPhone: "+971 4 555 0100",
  notes: "React and Node, 5+ years, immediate joiners preferred",
  source: "example",
  status: "NEW",
  addedAt: "2026-01-01T00:00:00.000Z",
  raw: "Senior Full Stack Developer | Meridian Digital FZ-LLC | careers@example.invalid",
};

/** A bracketed stand-in. Mustache variables are the point here, so not those. */
const BRACKET_PLACEHOLDER = /\[[^\]\n.!?]{2,80}\]/;

function buildSystem(profileCv: string, answers: string): string {
  const figure = experienceFigure(profileCv);
  return [
    "You write reusable templates for job application messages.",
    "",
    "A template is plain text with {{variable}} placeholders that get substituted per job.",
    `The ONLY variables you may use are: ${TEMPLATE_VARIABLES.map((v) => `{{${v}}}`).join(" ")}`,
    "",
    "Hard rules:",
    "- Use a variable wherever the text would otherwise name a specific job, company or person.",
    "- Never write a bracketed stand-in such as [Company Name] or [your name]. Use a variable.",
    "- {{projects}} already contains a project-led paragraph citing the candidate's real work, " +
      "and {{pitch}} contains a role-matched paragraph. Put both in and do not try to write their " +
      "content yourself.",
    "- Never state a fact about the candidate that is not in the profile below.",
    figure
      ? `- The candidate has ${figure} years of experience. Use {{experienceSentence}} to say so ` +
        `rather than writing a number yourself.`
      : "- Do not state how many years of experience the candidate has; it is not known.",
    answers.trim().length > 0
      ? "- {{availability}} carries the candidate's stated availability. Include it on its own line."
      : "- Availability is unknown. Include {{availability}} on its own line, but write nothing " +
        "about start dates, notice periods, relocation or salary yourself.",
    "- Write `{{companyClause}}` for \"at <company>\" — it is empty when the listing gave no " +
      "company. {{companyOrTeam}} is only for \"contribute to {{companyOrTeam}}\"; never write " +
      "\"at {{companyOrTeam}}\", which renders as \"at your team\".",
    "- British spelling. Direct and professional: no flattery, no 'I am writing to express my " +
      "interest', no exclamation marks.",
  ].join("\n");
}

const SCHEMA = {
  type: "object",
  properties: { template: { type: "string", maxLength: 3000 } },
  required: ["template"],
} as const;

/**
 * Generates a candidate template and proves it renders acceptably.
 *
 * `sample` is the job the result is rendered against for validation and preview;
 * a real one from the tracker makes the check meaningful.
 */
export async function generateTemplate(
  key: TemplateKey,
  sample: JobRecord,
  current: string,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<GeneratedTemplate> {
  const spec = GENERATABLE[key];
  if (!spec) {
    throw new OllamaError(
      `"${key}" is edited by hand, not generated — its section headers drive which snippet ` +
        `matches which role, so a rewritten one would silently change the matching`,
    );
  }

  const profile = await loadProfile(profileId);
  const system = buildSystem(profile.cv, profile.answers);
  // The current template goes in as a worked example. Asked from rules alone the
  // model left out the variables it was told to include and failed validation
  // three times running; given the skeleton it keeps them and rewrites the prose,
  // which is what "generate a template" should mean anyway.
  const skeleton = current.replace(/<!--[\s\S]*?-->/g, "").trim();
  const user = [
    `Rewrite the ${key} template.`,
    "",
    "This is the current one. Keep its structure and every {{variable}} in it; replace the prose",
    "around them with better wording.",
    "",
    "```",
    skeleton,
    "```",
    "",
    spec.shape,
    `Rendered for one job it should come to ${spec.words[0]}-${spec.words[1]} words.`,
    `It MUST contain: ${spec.must.map((name) => `{{${name}}}`).join(", ")}.`,
    // Naming the projects in this prompt made the model paste them into the
    // template, where they would be the same two projects in every letter.
    "Do NOT name any project, employer or technology yourself: the variables expand to those,",
    "chosen per job. Write only the connecting prose.",
    "Return the template text only, with real line breaks.",
  ].join("\n");

  const maxAttempts = 3;
  let last: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await chatJson(system, user, SCHEMA, { profileId });
      let body = polishText(String(result.template ?? "").trim());
      const repairs: string[] = [];

      // The Subject: line is structure, not prose. The model drops it about half
      // the time, and putting it back is unambiguous — so repair rather than
      // spend a whole regeneration on it.
      // "at {{companyOrTeam}}" renders as "at your team". The corrected form is
      // unambiguous, so substitute it rather than burning a regeneration — the
      // model reaches for this phrasing on most attempts.
      if (/\bat\s*\{\{companyOrTeam\}\}/i.test(body)) {
        body = body.replace(/\s*\bat\s*\{\{companyOrTeam\}\}/gi, "{{companyClause}}");
        repairs.push('replaced "at {{companyOrTeam}}" with {{companyClause}}');
      }

      if (key === "email" && !/^\s*Subject:\s*\S/i.test(body)) {
        const existing = current.match(/^\s*Subject:\s*(.+)$/im)?.[1]?.trim();
        body = `Subject: ${existing ?? "{{role}} — {{myName}}"}\n\n${body}`;
        repairs.push("added the missing Subject: line back");
      }

      const { preview, warnings } = await validate(key, body, sample, spec.words, spec.must, profileId);
      const activeProvider = resolveProvider();
      return {
        body,
        preview,
        warnings: [...repairs, ...warnings],
        model: activeProvider === "ollama" ? DEFAULT_MODEL : providerModel(activeProvider),
      };
    } catch (error) {
      if (error instanceof AiQuotaError) throw error;
      last = error;
      const retryable = error instanceof OllamaError && error.retryable;
      if (!retryable || attempt === maxAttempts) throw error;
      console.warn(`  template ${key} attempt ${attempt}: ${(error as Error).message}; retrying`);
    }
  }
  throw last instanceof Error ? last : new OllamaError(String(last));
}

/**
 * Checks the candidate by rendering it. Hard failures throw and are retried;
 * soft ones come back as warnings for the user to judge.
 */
async function validate(
  key: TemplateKey,
  body: string,
  sample: JobRecord,
  [minWords, maxWords]: [number, number],
  must: string[],
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<{ preview: string; warnings: string[] }> {
  const known = new Set<string>(TEMPLATE_VARIABLES);
  const used = [...body.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]!);
  const unknown = [...new Set(used)].filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new OllamaError(
      `the template uses variables that do not exist: ${unknown.map((n) => `{{${n}}}`).join(", ")}`,
      { retryable: true },
    );
  }

  const bracket = body.match(BRACKET_PLACEHOLDER);
  if (bracket) {
    throw new OllamaError(`the template left a placeholder ${JSON.stringify(bracket[0])}`, {
      retryable: true,
    });
  }

  const missing = must.filter((name) => !used.includes(name));
  if (missing.length > 0) {
    throw new OllamaError(
      `the template never uses ${missing.map((n) => `{{${n}}}`).join(", ")}, so every letter ` +
        `would read the same`,
      { retryable: true },
    );
  }

  if (key === "email" && !/^\s*Subject:\s*\S/i.test(body)) {
    throw new OllamaError("the email template has no `Subject:` first line", { retryable: true });
  }

  const profile = await loadProfile(profileId);
  // A hardcoded project name would be in every letter, for every role, forever.
  const hardcoded = cvProjects(profile.cv)
    .map((project) => project.name)
    .filter((name) => name.length > 4 && body.toLowerCase().includes(name.toLowerCase()));
  if (hardcoded.length > 0) {
    throw new OllamaError(
      `the template names ${hardcoded.join(", ")} directly — every letter would cite the same ` +
        `project. Use {{projects}}, which picks per role`,
      { retryable: true },
    );
  }

  const preview = await renderTemplate(body, sample, profileId);
  // Also render against a job with every field filled: none of the real 55 have
  // a company, so the company and location clauses would otherwise go unchecked.
  const complete = await renderTemplate(body, EXAMPLE_JOB, profileId);
  const claim =
    findUnsupportedClaim(profile.answers, preview) ??
    findUnsupportedClaim(profile.answers, complete);
  if (claim) {
    throw new OllamaError(`rendered, the template claims ${claim}`, { retryable: true });
  }
  if (BRACKET_PLACEHOLDER.test(complete)) {
    throw new OllamaError(
      `rendered against a complete job the template leaves ${JSON.stringify(complete.match(BRACKET_PLACEHOLDER)![0])}`,
      { retryable: true },
    );
  }

  const warnings: string[] = [];
  if (/\bat your team\b/i.test(complete) || /\bat your team\b/i.test(preview)) {
    warnings.push('renders "at your team" somewhere — check the company wording');
  }
  const words = preview.trim().split(/\s+/).length;
  if (words < minWords || words > maxWords) {
    warnings.push(`renders to ${words} words, outside the ${minWords}-${maxWords} target`);
  }
  const leftover = preview.match(BRACKET_PLACEHOLDER);
  if (leftover) warnings.push(`rendered output contains ${JSON.stringify(leftover[0])}`);
  // WhatsApp deliberately uses the short forms, so warning about the long ones
  // there was a false alarm on a correct template.
  const evidence = key === "whatsapp" ? ["shortProjects", "shortPitch"] : ["projects", "pitch"];
  for (const name of evidence) {
    if (!used.includes(name)) warnings.push(`does not use {{${name}}}`);
  }

  return { preview, warnings };
}
