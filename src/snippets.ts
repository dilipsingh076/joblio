import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { TEMPLATES_DIR } from "./paths.js";
import { parseSnippets, type LetterTemplates, type Snippet } from "../shared/letter.js";

/**
 * Reads templates/ from disk for the tracker.
 *
 * Its own module rather than part of draft/template.ts because fit.ts needs the snippets too,
 * and importing the whole letter writer to ask "which domain does this role belong to" made
 * the fit check depend on the drafting code. The web app reads the same four files through
 * Vite's `?raw` import instead, so the *content* is shared even though the reading is not.
 */

let snippetCache: Snippet[] | undefined;
let templateCache: LetterTemplates | undefined;

/** Called after the UI edits a template, so the next draft picks it up. */
export function resetSnippetCache(): void {
  snippetCache = undefined;
  templateCache = undefined;
}

export async function loadSnippets(): Promise<Snippet[]> {
  if (snippetCache) return snippetCache;
  snippetCache = parseSnippets(await readFile(join(TEMPLATES_DIR, "snippets.md"), "utf8"));
  return snippetCache;
}

export async function loadTemplates(): Promise<LetterTemplates> {
  if (templateCache) return templateCache;
  const [email, cover, whatsapp] = await Promise.all([
    readFile(join(TEMPLATES_DIR, "email.md"), "utf8"),
    readFile(join(TEMPLATES_DIR, "cover.md"), "utf8"),
    readFile(join(TEMPLATES_DIR, "whatsapp.md"), "utf8"),
  ]);
  templateCache = { email, cover, whatsapp };
  return templateCache;
}
