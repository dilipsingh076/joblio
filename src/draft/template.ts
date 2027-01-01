import { DEFAULT_PROFILE_ID } from "../db.js";
import { loadProfile, type Profile } from "../profile.js";
import { loadSnippets, loadTemplates } from "../snippets.js";
import type { Draft, JobRecord } from "../types.js";
import {
  composeDraft,
  renderTemplate as render,
  templateValues as values,
  type ComposeInput,
  type LetterProfile,
  type LetterVoice,
} from "../../shared/letter.js";

/**
 * The tracker's door to the letter writer, which now lives in shared/letter.ts.
 *
 * Zero-cost fallback: fills templates/ with the job's fields and a role-matched snippet.
 * Produces the same Draft shape as the Claude and Ollama paths, so everything downstream is
 * identical either way.
 *
 * What stays here is reading templates/ and profile/ off disk, plus the one decision that
 * cannot be made in shared code: whose voice the letter is written in.
 */

export { resetSnippetCache } from "../snippets.js";
export { TEMPLATE_VARIABLES } from "../../shared/letter.js";

/**
 * Whether this letter may use the hand-written snippets.
 *
 * templates/snippets.md is the owner's prose in the first person — "Micro-frontend
 * architecture taught me most of what I know". Rendering that for anybody else states a claim
 * they never made, and it has happened: the public board put React experience into the letter
 * of a Python engineer.
 *
 * The old rule was `isOwner = override === undefined` computed inside the letter writer, so
 * forgetting to pass a profile silently selected the owner's voice. It is now a named value
 * this file has to supply on purpose, which is why it is spelled out here rather than inferred
 * down there.
 */
function voiceFor(isOwner: boolean): LetterVoice {
  return isOwner ? "snippets" : "own-words";
}

function toLetterProfile(profile: Profile): LetterProfile {
  return {
    cv: profile.cv,
    answers: profile.answers,
    sender: profile.sender,
    // A boolean, not the path: the letter only needs to know whether it may say "my CV is
    // attached", and it must not say so when nothing will be.
    hasCvAttachment: Boolean(profile.cvAttachment),
  };
}

async function inputFor(job: JobRecord, profile: Profile, isOwner: boolean): Promise<ComposeInput> {
  const voice = voiceFor(isOwner);
  return {
    job,
    profile: toLetterProfile(profile),
    templates: await loadTemplates(),
    voice,
    snippets: voice === "snippets" ? await loadSnippets() : undefined,
    now: new Date(),
  };
}

/**
 * Every variable a template may use, with its value for this job.
 *
 * Exported because three callers have to agree on the set: the renderer, the live preview in
 * the Templates screen, and the variable reference shown next to the editor.
 */
export async function templateValues(
  job: JobRecord,
  /**
   * Whose CV to write from. Defaults to the profile on disk, which is the owner's. The public
   * job board passes a visitor's details instead — their letter must be written from their own
   * CV, and nothing of theirs is ever stored, so it arrives per request and leaves with the
   * response.
   */
  override?: Profile,
  profileId = DEFAULT_PROFILE_ID,
): Promise<Record<string, string>> {
  const profile = override ?? (await loadProfile(profileId));
  return values(await inputFor(job, profile, override === undefined));
}

/** Renders one template body against a job, without touching the templates on disk. */
export async function renderTemplate(
  body: string,
  job: JobRecord,
  profileId = DEFAULT_PROFILE_ID,
): Promise<string> {
  const profile = await loadProfile(profileId);
  return render(body, await inputFor(job, profile, true));
}

/**
 * A letter for someone whose profile is supplied, never loaded.
 *
 * The public board uses this rather than draftFromTemplate, because the optional argument
 * there is a footgun: a future route that forgot to pass one would silently write the *owner's*
 * CV into a stranger's letter. Requiring the profile makes that mistake impossible to express.
 */
export async function draftForProfile(profile: Profile, job: JobRecord): Promise<Draft> {
  return build(job, profile, false);
}

export async function draftFromTemplate(
  job: JobRecord,
  override?: Profile,
  profileId = DEFAULT_PROFILE_ID,
): Promise<Draft> {
  const profile = override ?? (await loadProfile(profileId));
  return build(job, profile, override === undefined);
}

async function build(job: JobRecord, profile: Profile, isOwner: boolean): Promise<Draft> {
  const composed = composeDraft(await inputFor(job, profile, isOwner));
  return {
    subject: composed.subject,
    emailBody: composed.emailBody,
    coverLetter: composed.coverLetter,
    whatsappMessage: composed.whatsappMessage,
    generatedBy: "template",
    generatedAt: new Date().toISOString(),
  };
}
