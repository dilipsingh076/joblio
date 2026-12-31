import {
  extractProfile,
  extractText,
  formatOf,
  MAX_RESUME_BYTES,
  PHONE_REGION,
  ResumeError,
} from "./resume.js";

/**
 * Putting a CV into the tracker from the UI.
 *
 * This closes a gap that made the app quietly dishonest. It told you the CV was the one
 * thing that mattered — letters quote it verbatim, and without it every draft is generic —
 * and then offered no way whatsoever to supply one. The only file input in the whole
 * tracker was for CSV. "Edit the files directly" meant: find the folder, write markdown by
 * hand. So the rule that the CV comes first was unenforceable, and got broken by default.
 *
 * Two files are written, because they do different jobs:
 *
 *   profile/cv.md   the text every letter quotes from
 *   profile/cv.pdf  the document actually attached to the mail
 *
 * The original upload becomes the attachment, so what a recruiter opens is the file the
 * candidate chose — not something regenerated from extracted text, which would lose their
 * layout and every design decision in it.
 */

export class CvError extends Error {}

/** What the parser recognised in a resume, so the UI can show it back rather than claim success blindly. */
export interface CvFacts {
  name: string;
  email: string;
  phone: string;
  location: string;
  years: string;
  skills: number;
  experience: number;
  education: number;
  projects: number;
  links: number;
}

/**
 * Turns the parsed resume into the markdown shape cvfacts.ts reads best.
 *
 * Not a verbatim dump of the extracted text: `cvProjects()` looks for `##` sections, `###` role
 * headings and `**bold**` project headings, and a PDF has none of them. Writing the structure back
 * out means the letter writer gets the same quality of source from an uploaded PDF as it did from a
 * hand-written cv.md — which is the whole point of extracting structure in the first place.
 *
 * The person's own sentences are preserved word for word. Only the scaffolding is ours.
 */
export function toMarkdown(parsed: ReturnType<typeof extractProfile>, rawText: string): string {
  const out: string[] = [];

  // ── Header: name, what they call themselves, then how to reach them.
  if (parsed.name) out.push(`# ${parsed.name}`);
  if (parsed.headline) out.push(parsed.headline);
  const contact = [parsed.email, parsed.phone, parsed.location].filter(Boolean).join(" · ");
  if (contact) out.push(contact);
  for (const link of parsed.links) out.push(`${link.label}: ${link.value}`);

  /**
   * Nothing was recognised, so the text is kept whole rather than thrown away.
   *
   * A letter grounded on an unstructured CV is worse than one grounded on a structured one, but it
   * is far better than a letter with nothing to quote — which is where a model starts inventing.
   */
  if (parsed.sectionsFound.length === 0) {
    out.push("", rawText.trim());
    return out.join("\n");
  }

  if (parsed.summary) out.push("", "## Summary", "", parsed.summary);

  if (parsed.skillGroups.length > 0) {
    out.push("", "## Skills", "");
    for (const group of parsed.skillGroups) {
      out.push(`- **${group.label}**: ${group.items.join(", ")}`);
    }
  } else if (parsed.skills.length > 0) {
    // Ungrouped is still worth writing: the matcher reads the flat list either way.
    out.push("", "## Skills", "", `- ${parsed.skills.join(", ")}`);
  }

  if (parsed.experience.length > 0) {
    out.push("", "## Experience");
    for (const job of parsed.experience) {
      const when = [job.start, job.current ? "Present" : job.end].filter(Boolean).join(" – ");
      const title = [job.role, job.company].filter(Boolean).join(" — ");
      out.push("", `### ${title}${when ? ` (${when})` : ""}`, "");
      for (const bullet of job.bullets) {
        /**
         * A project title inside a role becomes a bold heading, not a bullet.
         *
         * cvProjects() treats a lone `**bold**` line as the name of a piece of work and attributes
         * the bullets under it to that project — which is what lets a letter say "on the PDMI
         * project" rather than quoting a bullet with no subject.
         */
        const heading = projectHeading(bullet);
        if (heading) out.push(`**${heading}**`, "");
        else out.push(`- ${bullet}`);
      }
    }
  }

  if (parsed.projects.length > 0) {
    out.push("", "## Projects", "");
    for (const project of parsed.projects) {
      const description = project.description ? ` — ${project.description}` : "";
      out.push(`- **${project.name}**${description}`);
    }
  }

  if (parsed.education.length > 0) {
    out.push("", "## Education", "");
    for (const entry of parsed.education) {
      const when = [entry.start, entry.end].filter(Boolean).join(" – ");
      const what = [entry.qualification, entry.institution].filter(Boolean).join(", ");
      out.push(`- ${what}${when ? ` (${when})` : ""}`);
    }
  }

  if (parsed.certifications.length > 0) {
    out.push("", "## Certifications", "");
    for (const entry of parsed.certifications) out.push(`- ${entry}`);
  }

  if (parsed.languages.length > 0) {
    out.push("", "## Languages", "", `- ${parsed.languages.join(", ")}`);
  }

  return out.join("\n");
}

/**
 * The project title a bullet really is, or undefined if it is a sentence about one.
 *
 * Resumes set these as short, shouted lines — "PDMI PROJECT:", "WALTZ AI:" — and the extractor
 * cannot tell them from the bullets beneath them. The trailing colon is part of how they are
 * written and no part of the name, so it is required to be optional and dropped when found.
 *
 * All three signals are required together: short, unpunctuated apart from that colon, and almost
 * entirely capitals. Any one alone would swallow a genuine bullet that opens with an acronym.
 */
function projectHeading(line: string): string | undefined {
  const text = line.trim().replace(/:$/, "").trim();
  if (text.length === 0 || text.length > 60) return undefined;
  if (/[.;:]$/.test(text)) return undefined;
  const letters = text.replace(/[^A-Za-z]/g, "");
  if (letters.length < 2) return undefined;
  const upper = text.replace(/[^A-Z]/g, "").length;
  return upper / letters.length > 0.8 ? text : undefined;
}

/** Who the resume says you are — the details a signature and a From header need. */
export interface ResumeContact {
  name: string;
  email: string;
  phone: string;
  location: string;
  links: Record<string, string>;
}

/** A read resume, before anything decides where to keep it. */
export interface ParsedResume {
  /** The markdown every letter quotes from. */
  markdown: string;
  /** The extension the bytes really are, so a mail client labels the attachment correctly. */
  extension: "pdf" | "docx" | "txt";
  facts: CvFacts;
  /**
   * The contact details as read.
   *
   * `facts` counts what was found, which is right for telling the user how the parse went and
   * useless for anything else. These are the values themselves, so a profile can be filled from the
   * document rather than typed out again from the same page the parser just read.
   */
  contact: ResumeContact;
  /** "Full Stack Web Developer" — the line under the name, and the most useful way to tell two resumes apart. */
  headline: string;
  sections: string[];
  notes: string[];
}

/**
 * Reads a resume file without deciding where it lives.
 *
 * Split out of `saveCvUpload` when one CV became many: the parsing is identical for every
 * resume, but the destination is not — the library keeps each one in its own directory, and
 * a function that writes to a fixed `profile/cv.md` cannot be reused for that.
 */
export async function parseResume(filename: string, bytes: Buffer): Promise<ParsedResume> {
  if (bytes.length === 0) throw new CvError("that file is empty");
  if (bytes.length > MAX_RESUME_BYTES) {
    throw new CvError(
      `that file is ${(bytes.length / 1_048_576).toFixed(1)} MB — the limit is ${MAX_RESUME_BYTES / 1_048_576} MB`,
    );
  }

  const format = formatOf(filename, bytes);
  if (!format) throw new CvError("that file type cannot be read — upload a PDF, a .docx, or paste the text");

  const extracted = await extractText(filename, bytes).catch((error) => {
    throw error instanceof ResumeError ? new CvError(error.message) : error;
  });
  if (extracted.looksEmpty) {
    throw new CvError(
      "that file has almost no readable text in it — it is probably a scan or an image. " +
        "Export a text-based PDF from your editor, or paste your CV as text.",
    );
  }

  const parsed = extractProfile(extracted.text, extracted.links, PHONE_REGION);
  const markdown = toMarkdown(parsed, extracted.text);

  const notes: string[] = [];
  if (parsed.experience.length === 0) {
    notes.push("no work history was recognised — check the text below, and add it by hand if it is missing");
  }
  if (!parsed.name) notes.push("could not find your name at the top of the file");
  if (parsed.sectionsFound.length === 0) {
    notes.push("no section headings were found, so the whole text is kept as one block");
  }

  return {
    markdown,
    extension: format === "docx" ? "docx" : format === "pdf" ? "pdf" : "txt",
    sections: parsed.sectionsFound,
    notes,
    headline: parsed.headline,
    contact: {
      name: parsed.name,
      email: parsed.email,
      phone: parsed.phone,
      location: parsed.location,
      links: Object.fromEntries(parsed.links.map((link) => [link.label, link.value])),
    },
    facts: {
      name: parsed.name,
      email: parsed.email,
      phone: parsed.phone,
      location: parsed.location,
      years: parsed.years,
      skills: parsed.skills.length,
      experience: parsed.experience.length,
      education: parsed.education.length,
      projects: parsed.projects.length,
      links: parsed.links.length,
    },
  };
}
