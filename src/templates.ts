import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resetSnippetCache } from "./draft/template.js";
import { TEMPLATES_DIR } from "./paths.js";

/**
 * Lets the UI edit the fallback templates. The key is checked against a fixed
 * allowlist, so a request can never name a path of its own — this endpoint
 * writes to disk and the request comes from a browser page.
 */
const EDITABLE = {
  email: { file: "email.md", label: "Email (subject + body)" },
  whatsapp: { file: "whatsapp.md", label: "WhatsApp message" },
  cover: { file: "cover.md", label: "Cover letter" },
  snippets: { file: "snippets.md", label: "Role snippets" },
} as const;

export type TemplateKey = keyof typeof EDITABLE;

export function isTemplateKey(value: string): value is TemplateKey {
  return Object.prototype.hasOwnProperty.call(EDITABLE, value);
}

export interface TemplateFile {
  key: TemplateKey;
  file: string;
  label: string;
  content: string;
}

export async function readTemplates(): Promise<TemplateFile[]> {
  return Promise.all(
    (Object.keys(EDITABLE) as TemplateKey[]).map(async (key) => {
      const { file, label } = EDITABLE[key];
      let content = "";
      try {
        content = await readFile(join(TEMPLATES_DIR, file), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      return { key, file, label, content };
    }),
  );
}

export async function writeTemplate(key: TemplateKey, content: string): Promise<void> {
  if (typeof content !== "string") throw new Error("template content must be a string");
  if (content.length > 200_000) throw new Error("template is unreasonably large");
  await writeFile(join(TEMPLATES_DIR, EDITABLE[key].file), content, "utf8");
  // snippets.md is cached in-process; drop it so the next draft sees the edit.
  if (key === "snippets") resetSnippetCache();
}
