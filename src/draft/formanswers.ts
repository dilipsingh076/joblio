import { AiQuotaError, aiAvailable } from "../ai.js";
import { cvProjects, experienceFigure, projectsForRole } from "../cvfacts.js";
import { DEFAULT_PROFILE_ID } from "../db.js";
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

/**
 * Generate tailored ATS form answers for link-based applications (Greenhouse, Lever, Ashby, etc.)
 * Provides instant 1-click clipboard answers for the most common application questions.
 */
export async function generateFormAnswers(
  job: JobRecord,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<FormAnswers> {
  const profile = await loadProfile(profileId);
  const answersState = await readAnswers(profileId);
  const answerMap: Record<string, string> = {};
  for (const f of answersState.fields) {
    if (f.value) answerMap[f.key] = f.value;
  }

  const candidateName = profile.sender.name || "Candidate";
  const candidateEmail = profile.sender.email || "";
  const candidatePhone = profile.sender.phone || "";
  const candidateExp = experienceFigure(profile.cv);
  const allProjects = cvProjects(profile.cv);
  const matchedProjects = projectsForRole(allProjects, job.role, 2).map((p) => p.name);

  const noticePeriod = answerMap["notice"] || answerMap["earliest"] || "Immediately / 15 days";
  const visaStatus = answerMap["visa"] || "Authorized to work / Open to sponsorship";
  const salaryExpectation = answerMap["salary"] || "Negotiable / Competitive market rate";
  const linkedinUrl = answerMap["linkedin"] || profile.sender.links?.["LinkedIn"] || "";
  const githubUrl = answerMap["github"] || profile.sender.links?.["GitHub"] || "";
  const portfolioUrl = answerMap["portfolio"] || profile.sender.links?.["Portfolio"] || "";

  // Attempt generation via the configured AI provider if available
  if (await aiAvailable()) {
    try {
      const system = `You help job candidates fill out web application forms (Greenhouse, Lever, etc.).
Candidate: ${candidateName}
Role: ${job.role} at ${job.company}
Candidate CV excerpt:
${profile.cv.slice(0, 1200)}

Hard rules:
- Ground all statements in the candidate's actual CV. Do not invent metrics or technologies.
- Return authentic, concise answers. No buzzword fluff.
- British spelling, professional tone.`;

      const user = `Generate 3 answers for applying to ${job.role} at ${job.company}:
1. whyJoin: Why do you want to work at ${job.company} as a ${job.role}? (2-3 sentences)
2. relevantExperience: Relevant experience and technical accomplishments matching this role (3-4 concise sentences)
3. coverNote: Short cover note to the hiring manager (3 sentences)`;

      const schema = {
        type: "object",
        properties: {
          whyJoin: { type: "string" },
          relevantExperience: { type: "string" },
          coverNote: { type: "string" },
        },
        required: ["whyJoin", "relevantExperience", "coverNote"],
      };

      const res = await chatJson(system, user, schema, { profileId });

      const whyJoin = typeof res.whyJoin === "string" ? res.whyJoin.trim() : "";
      const relevantExperience = typeof res.relevantExperience === "string" ? res.relevantExperience.trim() : "";
      const coverNote = typeof res.coverNote === "string" ? res.coverNote.trim() : "";

      if (whyJoin && relevantExperience && coverNote) {
        return {
          jobId: job.id,
          company: job.company,
          role: job.role,
          whyJoin,
          relevantExperience,
          coverNote,
          quickFacts: {
            name: candidateName,
            email: candidateEmail,
            phone: candidatePhone,
            noticePeriod,
            visaStatus,
            salaryExpectation,
            linkedinUrl,
            githubUrl,
            portfolioUrl,
          },
        };
      }
    } catch (error) {
      if (error instanceof AiQuotaError) throw error;
      // Fallback to deterministic template below
    }
  }

  // Deterministic, tailored fallback based on extracted CV facts
  const expClause = candidateExp ? `With ${candidateExp} of experience, ` : "";
  const projectClause = matchedProjects.length > 0 
    ? `I have delivered production systems including ${matchedProjects.join(" and ")}.`
    : "I have extensive experience developing scalable web and distributed applications.";

  const whyJoin = `I am eager to join ${job.company} as a ${job.role} because your focus on high-impact engineering aligns directly with my background. ${projectClause} I am particularly drawn to the technical scale and problem domain at ${job.company}.`;

  const relevantExperience = `${expClause}my core expertise spans modern frontend architectures, resilient backend services, and automated developer workflows. In recent initiatives, I have focused on system performance, API design, and reliability, closely matching the requirements of the ${job.role} position.`;

  const coverNote = `Hi ${job.company} hiring team, I am writing to apply for the ${job.role} position. ${expClause}I build dependable, high-performance software and believe my experience makes me an immediate contributor to your team. I look forward to the opportunity to connect.`;

  return {
    jobId: job.id,
    company: job.company,
    role: job.role,
    whyJoin,
    relevantExperience,
    coverNote,
    quickFacts: {
      name: candidateName,
      email: candidateEmail,
      phone: candidatePhone,
      noticePeriod,
      visaStatus,
      salaryExpectation,
      linkedinUrl,
      githubUrl,
      portfolioUrl,
    },
  };
}
