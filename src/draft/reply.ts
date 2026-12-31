import { AiQuotaError } from "../ai.js";
import { answeredFacts, findUnsupportedClaim } from "../claims.js";
import { DEFAULT_PROFILE_ID } from "../db.js";
import { experienceFigure } from "../cvfacts.js";
import { loadProfile } from "../profile.js";
import type { JobRecord } from "../types.js";
import { chatJson, OllamaError } from "./ollama.js";
import { polishText } from "./polish.js";

/**
 * Answering the questions a recruiter asks back.
 *
 * The reply to an application is nearly always the same handful of questions —
 * notice period, visa status, expected salary, availability for a call. They take
 * minutes each to answer and the answers never change, which is exactly what
 * profile/answers.md was for. Until now that file had no payoff: it only ever
 * stopped the letters from inventing things.
 *
 * The rule is the same as everywhere else: an answer comes from the file or it
 * does not get written. A reply that guesses a notice period is worse than a reply
 * sent an hour later by hand.
 */

const SCHEMA = {
  type: "object",
  properties: { body: { type: "string", maxLength: 1200 } },
  required: ["body"],
} as const;

export interface DraftedReply {
  body: string;
  /** Facts used, so the user can see the answer came from their own file. */
  usedFacts: string[];
  /** Topics the question raised that answers.md cannot answer. */
  missing: string[];
}

/** Topics worth spotting in a question, and the answers.md label that covers each. */
const TOPICS: Array<{ name: string; asked: RegExp; label: RegExp }> = [
  { name: "notice period", asked: /notice period|when can you (?:start|join)|availability to (?:start|join)|joining date|start date/i, label: /notice|start|availab/i },
  { name: "visa status", asked: /visa|work permit|sponsorship|right to work|iqama|residence/i, label: /visa|permit|sponsor|residen/i },
  { name: "relocation", asked: /relocat|willing to move|based in|shift to/i, label: /relocat|move|uae|dubai/i },
  { name: "salary expectation", asked: /salary|package|compensation|expected ctc|remunerat/i, label: /salary|compensation|package|expectation|remunerat/i },
];

export async function draftReply(
  job: JobRecord,
  question: string,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<DraftedReply> {
  const profile = await loadProfile(profileId);
  const facts = answeredFacts(profile.answers);
  const labelOf = (fact: string) => fact.split(":")[0] ?? "";

  const raised = TOPICS.filter((topic) => topic.asked.test(question));
  const usedFacts = facts.filter((fact) => raised.some((topic) => topic.label.test(labelOf(fact))));
  const missing = raised
    .filter((topic) => !facts.some((fact) => topic.label.test(labelOf(fact))))
    .map((topic) => topic.name);

  if (raised.length > 0 && usedFacts.length === 0) {
    throw new OllamaError(
      `this question asks about ${missing.join(", ")}, and profile/answers.md has no value for ` +
        `${missing.length === 1 ? "it" : "those"}. Fill it in and the reply can be written from it — ` +
        `guessing on your behalf is not something this should do.`,
    );
  }

  const figure = experienceFigure(profile.cv);
  const system = [
    "You write a short, direct reply to a recruiter who has answered a job application.",
    "",
    "Hard rules:",
    "- Answer only what was asked, using the facts listed below. Never invent or estimate one.",
    "- 40 to 90 words, or fewer if the question is simple. No restating the application, no " +
      "flattery, no exclamation marks.",
    "- British spelling. Sign off as the candidate.",
    missing.length > 0
      ? `- These were asked but are NOT known: ${missing.join(", ")}. Say plainly that you will ` +
        `confirm ${missing.length === 1 ? "it" : "them"} — do not guess.`
      : "",
    "",
    `Candidate: ${profile.sender.name}${figure ? `, ${figure} years of experience` : ""}`,
    `Applied for: ${job.role}${job.company ? ` at ${job.company}` : ""}`,
    usedFacts.length > 0 ? `\nFacts you may state:\n${usedFacts.map((f) => `- ${f}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const user = [
    `Their message said:`,
    `"""${question.slice(0, 1500)}"""`,
    "",
    `Greeting: use "${job.contactName?.trim() || "Hiring Team"}".`,
    "Write the reply body only. No subject line.",
  ].join("\n");

  let last: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const result = await chatJson(system, user, SCHEMA, { profileId });
      const body = polishText(String(result.body ?? "").trim());
      const words = body.trim().split(/\s+/).length;
      // A wide floor on purpose. "Thursday at 15:00 suits me — I will send an
      // invite" is a complete answer in a dozen words, and a 40-word floor rejected
      // exactly that, three times, then gave up on a question the user could have
      // answered in one line.
      if (words < 15 || words > 170) {
        throw new OllamaError(`the reply was ${words} words (want 40-90)`, { retryable: true });
      }
      // The same guard as the letters: nothing stated that the file does not state.
      const claim = findUnsupportedClaim(profile.answers, body);
      if (claim) {
        throw new OllamaError(`the reply claimed ${claim}, which answers.md does not state`, {
          retryable: true,
        });
      }
      return { body: withSignOff(body, profile.sender.name), usedFacts, missing };
    } catch (error) {
      if (error instanceof AiQuotaError) throw error;
      last = error;
      const retryable = error instanceof OllamaError && error.retryable;
      if (!retryable || attempt === 3) throw error;
      console.warn(`  reply attempt ${attempt}: ${(error as Error).message}; retrying`);
    }
  }
  throw last instanceof Error ? last : new OllamaError(String(last));
}

function withSignOff(body: string, name: string): string {
  if (/(?:Best regards|Kind regards|Regards|Sincerely)\b/i.test(body)) return body;
  return `${body.trimEnd()}\n\nBest regards,\n${name}`;
}
