import { answersForJob, answeredFacts } from "../claims.js";
import { cvProjects, experienceFigure, projectsForRole } from "../cvfacts.js";
import { skillsIn } from "../../shared/match.js";
import type { Profile } from "../profile.js";
import type { Draft, JobRecord } from "../types.js";

/**
 * A letter assembled from the CV and the answers file, with no model in it.
 *
 * The local model invented experience (embedded hardware, ROS, sales campaigns)
 * and the claim check passed most of it. Here every statement about the
 * candidate is copied from a file they wrote, so there is nothing to check for.
 * The job post only decides *which* facts are picked, never adds one.
 */

const sentence = (text: string) => {
  const tidy = text.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
  return /[.!?]$/.test(tidy) ? tidy : `${tidy}.`;
};

/** "Spearheaded the…" reads as "At Acme I spearheaded the…"; anything else is left alone. */
function firstPerson(bullet: string, employer?: string): string {
  const clean = sentence(bullet);
  if (/^I\s/.test(clean)) return clean;
  if (!/^[A-Z][a-z]+ed\b|^(?:Led|Built|Wrote|Ran)\b/.test(clean)) return "";
  const rest = `I ${clean.charAt(0).toLowerCase()}${clean.slice(1)}`;
  return employer ? `At ${employer}, ${rest}` : rest;
}

export function draftFromFacts(job: JobRecord, profile: Profile): Draft {
  const { sender, cv } = profile;
  if (!cv.trim()) throw new Error("upload your CV first — the letter is built from it");
  const post = `${job.role}\n${job.raw ?? job.notes ?? ""}`;

  // Skills the post asks for and the CV has. Never the ones only the post has.
  const wanted = skillsIn(post);
  const shared = [...skillsIn(cv)].filter((skill) => wanted.has(skill)).slice(0, 6);
  const figure = experienceFigure(cv);

  const opening = [
    `I am applying for the ${job.role} position${job.company ? ` at ${job.company}` : ""}.`,
    figure ? `I have ${figure} years of experience.` : "",
    shared.length
      ? `From what your post mentions, my CV covers ${new Intl.ListFormat("en-GB").format(shared)}.`
      : "",
  ].filter(Boolean).join(" ");

  // Projects sharing the most skills with the post come first.
  const overlap = (text: string) => [...skillsIn(text)].filter((s) => wanted.has(s)).length;
  const projects = projectsForRole(cvProjects(cv), job.role)
    .map((p) => ({ p, score: overlap(p.bullets.join(" ")) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 2)
    .map(({ p }) => {
      // Sentence by sentence: a project description can run to a paragraph.
      const lines = p.bullets
        .flatMap((b) => b.split(/(?<=[.!?])\s+(?=[A-Z])/))
        .filter((b) => !/^Built with\b/.test(b))
        .map((b) => ({ text: firstPerson(b), score: overlap(b) }))
        .filter((b) => b.text)
        .sort((a, b) => b.score - a.score)
        .slice(0, 2)
        .map((b) => b.text);
      if (lines.length === 0) return "";
      return `${p.name}${p.employer ? ` (${p.employer})` : ""}: ${lines.join(" ")}`;
    })
    .filter(Boolean);

  const answers = answeredFacts(answersForJob(profile.answers, post));
  const facts = [sender.location ? `Based in: ${sender.location}` : "", ...answers]
    .filter(Boolean)
    .map((line) => `- ${line}`)
    .join("\n");

  const links = Object.entries(sender.links ?? {})
    .filter(([, url]) => url)
    .map(([label, url]) => `${label.charAt(0).toUpperCase()}${label.slice(1)}: ${url}`);

  const emailBody = [
    job.contactName ? `Dear ${job.contactName},` : "Dear Hiring Team,",
    opening,
    ...projects,
    facts,
    "I have attached my CV. Thank you for considering my application.",
    ["Best regards,", sender.name, ...links].join("\n"),
  ].filter(Boolean).join("\n\n");

  return {
    subject: `${job.role} — ${sender.name}`,
    emailBody,
    coverLetter: "",
    generatedBy: "facts",
    generatedAt: new Date().toISOString(),
  };
}
