import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { withFileLock, writeFileAtomic } from "./atomic.js";
import { answeredFacts } from "./claims.js";
import { DEFAULT_PROFILE_ID } from "./db.js";
import { profileDirFor } from "./paths.js";

/**
 * The standing answers a recruiter asks for first, as a form rather than a file.
 *
 * These four facts gate more of this app than anything else: with none of them on
 * record the letter writer is forbidden from mentioning a notice period, a visa
 * status, a willingness to relocate or a salary figure, and reply-drafting refuses to
 * answer a question about them. Until now the only way to supply them was to hand-edit
 * profile/answers.md, which is why the file has sat empty since the first send.
 *
 * The labels are load-bearing. claims.ts licenses a topic by matching the label of an
 * answered line against a pattern — `label: /visa|work permit|authoris|.../i` and so on
 * — so renaming "Visa status" to something that misses those patterns would silently
 * stop licensing the topic it answers. Each field below records the pattern it has to
 * satisfy so the coupling is visible from here.
 */

const answersFile = (profileId = DEFAULT_PROFILE_ID) => join(profileDirFor(profileId), "answers.md");

export interface AnswerField {
  /** Stable key for the API and the form. Never written to the file. */
  key: string;
  /** Written verbatim as the line's label — see the note above about coupling. */
  label: string;
  /** What claims.ts matches this label against, to license the topic. */
  licenses: string;
  /** Shown under the input. Plain language, no jargon. */
  help: string;
  placeholder: string;
  /** Longer answers get a textarea. */
  long?: boolean;
}

export const ANSWER_FIELDS: AnswerField[] = [
  {
    key: "notice",
    label: "Notice period",
    licenses: "a start date or notice period",
    help: "How long before you could start. Write it as you would say it to an employer.",
    placeholder: "30 days from acceptance",
  },
  {
    key: "visa",
    label: "Visa status",
    licenses: "visa or work-authorisation status",
    help: "The first thing a recruiter abroad asks. Say where you can work without sponsorship.",
    placeholder: "Indian citizen, no UAE visa yet — would need sponsorship",
  },
  {
    key: "relocate",
    label: "Willing to relocate to Dubai / UAE",
    licenses: "willingness to relocate",
    help: "Your CV shows Thane against a mostly UAE job list, so this comes up immediately.",
    placeholder: "Yes, ready to relocate at my own cost",
  },
  {
    key: "salary",
    label: "Salary expectation (AED/month)",
    licenses: "a salary expectation",
    help: "A range is fine. Leave this blank if you would rather it never be stated.",
    placeholder: "15,000 – 18,000 AED/month, negotiable",
  },
  {
    key: "start",
    label: "Earliest start date",
    licenses: "a start date or notice period",
    help: "Optional. Only useful when it is different from your notice period.",
    placeholder: "1 October 2026",
  },
];

/**
 * The header kept at the top of the file.
 *
 * Preserved on every write because the file stays hand-editable — the form is a
 * convenience, not a replacement, and someone opening it in an editor still needs to
 * know that a blank value is skipped rather than sent as an empty claim.
 */
const HEADER = `<!--
One fact per line, in the form "- Label: value".

Only bulleted lines that have BOTH a label and a value are used in letters —
anything unanswered is skipped, so a half-filled file can never leak into an
email. A blank value is the same as the line not being there.

These go into the availability paragraph, so write them as sentences you would
be happy for an employer to read verbatim.

You can edit this by hand, or fill it in under Settings → About you.
-->`;

export interface AnswerState {
  fields: Array<AnswerField & { value: string }>;
  /** How many carry a real answer — what the profile gap check counts. */
  answered: number;
  /** Lines in the file that are not one of the known fields, kept as-is on write. */
  extra: string[];
  /**
   * Every HTML comment block already in the file, in order.
   *
   * Kept because a write used to rebuild the file from the HEADER constant alone, which deleted the
   * second shipped block — the one saying the values are deliberately blank and that the examples are
   * shapes rather than answers to copy. Losing it the first time somebody used the form removed
   * exactly the warning that stops a person pasting an example in as fact.
   */
  comments: string[];
}

/** Splits "Label: value" into its two halves. */
function splitLine(line: string): { label: string; value: string } | undefined {
  const match = line.match(/^([^:]{1,60}):\s*(.*)$/);
  if (!match) return undefined;
  return { label: match[1]!.trim(), value: match[2]!.trim() };
}

/** Every bullet in the file, answered or not — answeredFacts only returns answered ones. */
function allBullets(text: string): string[] {
  return text
    .replace(/<!--[\s\S]*?-->/g, "")
    .split("\n")
    .filter((line) => /^\s*[-*•]\s+/.test(line))
    .map((line) => line.replace(/^\s*[-*•]\s+/, "").trim())
    .filter(Boolean);
}

export async function readAnswers(profileId = DEFAULT_PROFILE_ID): Promise<AnswerState> {
  let text = "";
  try {
    text = await readFile(answersFile(profileId), "utf8");
  } catch {
    // No file yet is the same as no answers.
  }

  const byLabel = new Map<string, string>();
  const extra: string[] = [];
  for (const bullet of allBullets(text)) {
    const parsed = splitLine(bullet);
    if (!parsed) {
      extra.push(bullet);
      continue;
    }
    const known = ANSWER_FIELDS.some(
      (field) => field.label.toLowerCase() === parsed.label.toLowerCase(),
    );
    // Anything the user added themselves is theirs, and survives a write from the form.
    if (known) byLabel.set(parsed.label.toLowerCase(), parsed.value);
    else extra.push(bullet);
  }

  return {
    fields: ANSWER_FIELDS.map((field) => ({
      ...field,
      value: byLabel.get(field.label.toLowerCase()) ?? "",
    })),
    answered: answeredFacts(text).length,
    extra,
    comments: text.match(/<!--[\s\S]*?-->/g) ?? [],
  };
}

/**
 * Writes the form back, keeping the header and anything hand-added.
 *
 * Under the file lock and through the atomic writer for the same reason the job store
 * is: a half-written answers.md is a file that silently stops licensing the topics it
 * used to, and the failure would only show up as a letter that no longer mentions a
 * notice period.
 */
export async function writeAnswers(
  values: Record<string, string>,
  profileId = DEFAULT_PROFILE_ID,
): Promise<AnswerState> {
  const file = answersFile(profileId);
  return withFileLock(file, async () => {
    const current = await readAnswers(profileId);

    const lines = ANSWER_FIELDS.map((field) => {
      const supplied = values[field.key];
      const value = (
        supplied === undefined
          ? current.fields.find((f) => f.key === field.key)?.value ?? ""
          : supplied
      )
        // A newline would break the one-fact-per-line format and swallow the rest.
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 300);
      return `- ${field.label}: ${value}`.trimEnd();
    });

    const kept = current.extra.length > 0 ? ["", ...current.extra.map((line) => `- ${line}`)] : [];
    /**
     * The file s own comments win over the constant.
     *
     * HEADER is only the starting text for a file that has none; a file that already carries guidance
     * — the shipped blocks, or a note the user added — keeps it verbatim. Rebuilding from the constant
     * silently deleted both.
     */
    const preamble = current.comments.length > 0 ? current.comments.join("\n\n") : HEADER;
    await writeFileAtomic(file, `${[preamble, "", ...lines, ...kept].join("\n")}\n`);
    return readAnswers(profileId);
  });
}
