import { AiQuotaError, aiAvailable } from "../ai.js";
import { answersForJob, findProfileClaim } from "../claims.js";
import { cvRecord } from "../cvdata.js";
import { relevantSentences } from "../cvfacts.js";
import { DEFAULT_PROFILE_ID } from "../db.js";
import { cvForJob } from "./factual.js";
import { chatJson } from "./ollama.js";
import { loadProfile } from "../profile.js";
import { readAnswers } from "../answers.js";
import type { JobRecord } from "../types.js";

export interface FormAnswers {
  jobId: string;
  company: string;
  role: string;
  whyJoin: string;
  relevantExperience: string;
  coverNote: string;
  /** Straight from the profile. Empty when the person has not answered: a form is no place for a guess. */
  quickFacts: {
    name: string;
    email: string;
    phone: string;
    noticePeriod: string;
    visaStatus: string;
    salaryExpectation: string;
    portfolioUrl?: string;
    linkedinUrl?: string;
    githubUrl?: string;
  };
}

type Written = Pick<FormAnswers, "whyJoin" | "relevantExperience" | "coverNote">;

const SCHEMA = {
  type: "object",
  properties: {
    whyJoin: { type: "string" },
    relevantExperience: { type: "string" },
    coverNote: { type: "string" },
  },
  required: ["whyJoin", "relevantExperience", "coverNote"],
};

const AI_ATTEMPTS = 2;

/**
 * Answers for the questions application forms ask (Greenhouse, Lever, Ashby).
 *
 * The AI's text passes the same claim check as a letter. When it fails twice, or no AI is running, the
 * answers are the CV's own lines.
 */
export async function generateFormAnswers(
  job: JobRecord,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<FormAnswers> {
  const profile = await loadProfile(profileId);
  const record = await cvRecord(profileId);
  const answer = Object.fromEntries((await readAnswers(profileId)).fields.map((field) => [field.key, field.value.trim()]));
  const links = profile.sender.links ?? {};
  const checked = { cv: profile.cv, answers: answersForJob(profile.answers, `${job.location ?? ""} ${job.role} ${job.raw ?? ""}`) };

  const written = (await fromAi(job, record.text, profile.sender.name, profileId, (text) => findProfileClaim(text, checked, record, job))) ?? fromCv();

  function fromCv(): Written {
    const { skills, projects } = cvForJob(job, profile, record);
    // A CV without named projects still has sentences about the work.
    const quoted = relevantSentences(profile.cv, job.role, 3, job.raw ?? "").filter((line) => record.text.includes(line.replace(/\.$/, "")));
    const opening = `I am applying for the ${job.role} role${job.company ? ` at ${job.company}` : ""}.`;
    return {
      whyJoin: [opening, skills].filter(Boolean).join(" "),
      relevantExperience: projects.join("\n\n") || quoted.join(" ") || skills,
      coverNote: [`Hi ${job.company || "hiring"} team,`, [opening, skills].filter(Boolean).join(" "), projects[0] ?? ""]
        .filter(Boolean)
        .join("\n\n"),
    };
  }

  return {
    jobId: job.id,
    company: job.company,
    role: job.role,
    ...written,
    quickFacts: {
      name: profile.sender.name,
      email: profile.sender.email,
      phone: profile.sender.phone ?? "",
      noticePeriod: answer.notice || answer.start || "",
      visaStatus: answer.visa || "",
      salaryExpectation: answer.salary || "",
      linkedinUrl: links.LinkedIn ?? "",
      githubUrl: links.GitHub ?? "",
      portfolioUrl: links.Portfolio ?? "",
    },
  };
}

/** The AI's answers, or undefined when there is no AI or it kept claiming what the profile does not show. */
async function fromAi(
  job: JobRecord,
  cv: string,
  name: string,
  profileId: string,
  claimIn: (text: string) => string | undefined,
): Promise<Written | undefined> {
  if (!(await aiAvailable())) return undefined;
  const system = `You help job candidates fill out web application forms (Greenhouse, Lever, etc.).
Candidate: ${name || "Candidate"}
Role: ${job.role} at ${job.company}
Candidate CV:
${cv.slice(0, 6000)}

Hard rules:
- State only what the CV says. Never add a skill, employer, degree, certificate or number that is not in it.
- Concise answers. No buzzwords.
- British spelling, professional tone.`;
  const user = `Generate 3 answers for applying to ${job.role} at ${job.company}:
1. whyJoin: Why do you want to work at ${job.company} as a ${job.role}? (2-3 sentences)
2. relevantExperience: Relevant experience and technical accomplishments matching this role (3-4 concise sentences)
3. coverNote: Short cover note to the hiring manager (3 sentences)`;

  let correction = "";
  for (let attempt = 1; attempt <= AI_ATTEMPTS; attempt++) {
    try {
      const result = await chatJson(system, user + correction, SCHEMA, { profileId });
      const text = (key: keyof Written) => (typeof result[key] === "string" ? (result[key] as string).trim() : "");
      const written: Written = { whyJoin: text("whyJoin"), relevantExperience: text("relevantExperience"), coverNote: text("coverNote") };
      if (!written.whyJoin || !written.relevantExperience || !written.coverNote) continue;
      const claim = claimIn(Object.values(written).join("\n"));
      if (!claim) return written;
      console.warn(`  form answers attempt ${attempt}: claimed ${claim}`);
      correction = `\n\nYour last answer claimed ${claim}. Leave it out.`;
    } catch (error) {
      if (error instanceof AiQuotaError) throw error;
      return undefined;
    }
  }
  return undefined;
}
