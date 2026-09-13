/**
 * A resume file turned into text, on Node.
 *
 * This is the one thing the portal cannot work without and the one thing this codebase had no
 * way to do: profile.ts finds a CV file to attach but never read a word of it. Everything
 * downstream — which jobs suit someone, what their letter may claim — comes from here.
 *
 * Only the bytes-to-text step is in this file. What the text *means* is in shared/resume.ts,
 * re-exported at the bottom, because the browser must reach the same answer from the same code.
 *
 * pdfjs and mammoth are imported on demand rather than at module scope: both are large, and
 * the tracker shares this codebase but only reads a resume when one is uploaded.
 */

import type { CountryCode } from "libphonenumber-js";
import { rebuildLines, tidyExtractedText } from "../shared/resume.js";

/**
 * The country to assume for a number written without a code, from the environment.
 *
 * Someone writing "07665135229" means their own country. A number carrying a "+" ignores this.
 * shared/resume.ts takes the region as an argument — it has no environment to read — so this
 * is where the env var is turned into that argument for every Node caller.
 */
export const PHONE_REGION = (process.env.DEFAULT_PHONE_REGION ?? "IN") as CountryCode;

export type ResumeFormat = "pdf" | "docx" | "text";

export interface ExtractedText {
  text: string;
  format: ResumeFormat;
  /**
   * URLs from the file's link annotations.
   *
   * A resume's LinkedIn and GitHub links are hyperlinks whose visible text is usually just
   * the username, so the text layer keeps "dilipsingh076" and loses the address entirely.
   * The URL is still in the PDF as an annotation, which is where the real link comes from.
   */
  links: string[];
  /** Pages for a PDF, paragraphs for a DOCX. Used to explain a poor extraction. */
  blocks: number;
  /**
   * True when the file parsed but yielded almost nothing — the signature of a scanned
   * or image-only resume. The caller must tell the user rather than proceeding.
   */
  looksEmpty: boolean;
}

/** Nothing bigger than this is worth parsing, and it caps what an upload can cost. */
export const MAX_RESUME_BYTES = 8 * 1024 * 1024;

/** Below this many characters a resume has effectively not been read. */
const MIN_USEFUL_CHARS = 220;

export class ResumeError extends Error {}

export function formatOf(filename: string, bytes: Buffer): ResumeFormat | undefined {
  // The magic bytes, not the extension: a .pdf that is really a Word file should be
  // handled as what it is rather than failing confusingly.
  if (bytes.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
  // DOCX is a zip; so is anything else zipped, which the DOCX reader then rejects.
  if (bytes.subarray(0, 2).toString("latin1") === "PK") return "docx";
  if (/\.(txt|md|markdown)$/i.test(filename)) return "text";
  // A file with no signature that is mostly printable is text worth trying.
  const head = bytes.subarray(0, 512).toString("utf8");
  // eslint-disable-next-line no-control-regex
  if (!/[\u0000-\u0008\u000e-\u001f]/.test(head)) return "text";
  return undefined;
}

/* ────────────────────────────────────────────────────────────── DOCX */

/**
 * DOCX text, via mammoth.
 *
 * This was sixty lines of hand-written zip handling: find the end-of-central-directory,
 * walk the entries, inflate word/document.xml, strip the tags. On a well-formed file it
 * produced *identical* output to mammoth — table cells on their own lines included, which
 * is how most two-column Word resumes are built. That was measured before replacing it, not
 * assumed.
 *
 * It is replaced anyway, and the reason is the files this will actually meet. A portal takes
 * uploads from strangers, whose documents come out of Word, Pages, Google Docs, LibreOffice
 * and a dozen web builders — with zip64 archives, streaming data descriptors, text boxes,
 * footnotes and headers among them. Mammoth is maintained against that reality; sixty lines
 * of my own archive parsing are maintained by nobody.
 */
async function docxText(bytes: Buffer): Promise<{ text: string; blocks: number }> {
  // Imported on demand, like pdfjs: the tracker shares this codebase and never reads a
  // resume, so it should not pay to load either parser.
  const mammoth = await import("mammoth");
  let text: string;
  try {
    text = (await mammoth.extractRawText({ buffer: bytes })).value ?? "";
  } catch (error) {
    throw new ResumeError(
      `that Word file could not be read (${(error as Error).message}). ` +
        `Try saving it as a PDF, or paste the text instead.`,
    );
  }
  if (!text.trim()) {
    throw new ResumeError(
      "that Word file has no readable text in it — if its content is an image, export a PDF instead",
    );
  }
  return { text, blocks: text.split("\n").filter((line) => line.trim()).length };
}

/* ────────────────────────────────────────────────────────────── PDF */

/**
 * PDF text via pdfjs.
 *
 * Loaded on demand rather than at module scope: pdfjs is large, and the tracker — which
 * shares this codebase — never uploads a resume and should not pay to import it.
 */
async function pdfText(bytes: Buffer): Promise<{ text: string; blocks: number; links: string[] }> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");

  /**
   * The version matters here, not just the flags.
   *
   * pdfjs 5.6.x carries GHSA-hq66-cqwq-w95j: a hostile PDF can execute arbitrary JavaScript
   * when it is opened. This app invites strangers to upload PDFs, and in the web app that
   * parse happens in the browser — where the running page holds the user's session. So the
   * worst case is not a bad parse, it is somebody else's file taking over an account.
   *
   * pdfjs 6 removes the eval path entirely, which is why `isEvalSupported: false` no longer
   * exists as an option: there is nothing left to switch off. Do not downgrade this dependency
   * to satisfy a type error.
   *
   * The two flags below still earn their place. A resume needs neither, and each is work a
   * hostile file could otherwise ask the machine to do.
   */
  const loading = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    disableFontFace: true,
    useSystemFonts: false,
  });
  const doc = await loading.promise;

  const pages: string[] = [];
  const links = new Set<string>();
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();

    // The geometry is in shared/resume.ts — see rebuildLines, and the note there on why a gap
    // between two glyph runs is not always a space.
    const ordered = rebuildLines(
      (content.items as Array<{ str?: string; width?: number; height?: number; transform?: number[] }>).map(
        (item) => ({
          x: item.transform?.[4] ?? 0,
          y: item.transform?.[5] ?? 0,
          width: item.width ?? 0,
          height: item.height ?? 0,
          text: item.str ?? "",
        }),
      ),
    );

    // Link annotations, which is where a hyperlink's address actually lives.
    try {
      for (const annotation of await page.getAnnotations()) {
        const url = (annotation as { url?: string }).url;
        if (typeof url === "string" && /^https?:\/\//i.test(url)) links.add(url);
      }
    } catch {
      // Annotations are optional; their absence costs links, not the resume.
    }

    pages.push(ordered.join("\n"));
    page.cleanup();
  }
  const blocks = doc.numPages;
  // In pdfjs 6 teardown moved to the loading task — it is what owns the worker. Read numPages
  // first: the proxy is gone once this resolves.
  await loading.destroy();
  return { text: pages.join("\n\n"), blocks, links: [...links] };
}

/* ────────────────────────────────────────────────────────────── entry */

export async function extractText(filename: string, bytes: Buffer): Promise<ExtractedText> {
  if (bytes.length === 0) throw new ResumeError("that file is empty");
  if (bytes.length > MAX_RESUME_BYTES) {
    throw new ResumeError(
      `that file is ${(bytes.length / 1_048_576).toFixed(1)} MB — the limit is ${
        MAX_RESUME_BYTES / 1_048_576
      } MB. A text-based PDF is usually well under 1 MB.`,
    );
  }

  const format = formatOf(filename, bytes);
  if (!format) {
    throw new ResumeError("that file type cannot be read — upload a PDF, a .docx, or paste the text");
  }

  let result: { text: string; blocks: number; links?: string[] };
  try {
    if (format === "pdf") result = await pdfText(bytes);
    else if (format === "docx") result = await docxText(bytes);
    else result = { text: bytes.toString("utf8"), blocks: 1 };
  } catch (error) {
    if (error instanceof ResumeError) throw error;
    throw new ResumeError(
      `that ${format.toUpperCase()} could not be read (${(error as Error).message}). ` +
        `Try saving it again from your editor, or paste the text instead.`,
    );
  }

  const text = tidyExtractedText(result.text);
  return {
    text,
    format,
    blocks: result.blocks,
    // Text formats carry their URLs inline, so parseLinks finds them without help.
    links: result.links ?? [],
    looksEmpty: text.length < MIN_USEFUL_CHARS,
  };
}


/* ──────────────────────────────────────────────── text → facts, shared */

/**
 * Everything from here on used to live in this file and now lives in shared/resume.ts.
 *
 * The seam is deliberate. Turning a file into text is platform work — Node has a Buffer and
 * pdfjs's legacy build; a browser has a File and pdfjs's worker build. Turning that text into
 * a name, a phone number, a work history is judgement, and judgement that differs between the
 * tracker and the web app is a bug nobody would see: the same resume would produce two
 * different profiles depending on where it was uploaded.
 *
 * So the parsing moved and this re-export stays, which keeps every existing importer of
 * "./resume.js" working unchanged.
 */
export * from "../shared/resume.js";
