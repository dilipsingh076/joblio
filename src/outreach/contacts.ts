import JSZip from "jszip";
import { hasValidShape } from "../emailcheck.js";
import { parseCsvRows } from "../ingest.js";

/**
 * Reads contacts out of an uploaded CSV or Excel file.
 *
 * Every cell is searched for addresses, so a file with no header row, or with
 * "Asha <asha@acme.com>" in one column, still works. Names and companies are only
 * taken from columns whose header says what they are — a guessed name greets a
 * stranger wrongly, which is worse than "Hi there".
 */

export interface ParsedContact {
  email: string;
  name?: string;
  company?: string;
}

export interface ParsedFile {
  contacts: ParsedContact[];
  invalid: string[];
  duplicates: number;
}

export class ContactFileError extends Error {}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const NAME_HEADER = /^(?:(?:full|contact|hr|recruiter|person)[ _-]*)?name$|^(?:contact(?:[ _-]*person)?|hr|recruiter|person)$/i;
const FIRST_NAME_HEADER = /^first[ _-]*name$/i;
const COMPANY_HEADER = /company|organi[sz]ation|employer|^firm$/i;

function decodeXml(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (whole, entity: string) => {
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
    if (entity[0] !== "#") return named[entity.toLowerCase()] ?? whole;
    const code = entity[1]?.toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** The text of every <t> run inside one cell or shared string. */
function textRuns(xml: string): string {
  return decodeXml([...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(""));
}

function columnIndex(reference: string): number {
  let index = 0;
  for (const letter of reference.match(/^[A-Z]+/)?.[0] ?? "") index = index * 26 + letter.charCodeAt(0) - 64;
  return index - 1;
}

/** An .xlsx file is a zip of XML; each sheet comes back as rows of cells. */
async function readXlsx(data: Buffer): Promise<string[][][]> {
  const zip = await JSZip.loadAsync(data).catch(() => {
    throw new ContactFileError("that Excel file could not be opened — is it password protected or damaged?");
  });
  // Some writers prefix every tag (<x:row>), so the prefixes come off first.
  const read = async (name: string) =>
    ((await zip.file(name)?.async("string")) ?? "").replace(/<(\/?)[A-Za-z]+:/g, "<$1");

  const shared = [...(await read("xl/sharedStrings.xml")).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    textRuns(m[1]!),
  );
  const names = Object.keys(zip.files)
    .filter((name) => /^xl\/worksheets\/[^/]+\.xml$/.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (names.length === 0) throw new ContactFileError("no sheets found in that file");

  const sheets: string[][][] = [];
  for (const name of names) {
    const rows: string[][] = [];
    for (const row of (await read(name)).matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const cells: string[] = [];
      for (const cell of (row[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attributes = cell[1]!;
        const inner = cell[2] ?? "";
        const reference = attributes.match(/\br="([A-Z]+\d+)"/)?.[1];
        const type = attributes.match(/\bt="(\w+)"/)?.[1];
        const raw = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? "";
        const value =
          type === "s" ? (shared[Number(raw)] ?? "") : type === "inlineStr" ? textRuns(inner) : decodeXml(raw);
        cells[reference ? columnIndex(reference) : cells.length] = value;
      }
      rows.push(Array.from(cells, (value) => value ?? ""));
    }
    sheets.push(rows);
  }
  return sheets;
}

function countOutsideQuotes(line: string, delimiter: string): number {
  let count = 0;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') i++;
      else inQuotes = !inQuotes;
    } else if (!inQuotes && ch === delimiter) {
      count++;
    }
  }
  return count;
}

function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  return [",", ";", "\t"].sort((a, b) => countOutsideQuotes(firstLine, b) - countOutsideQuotes(firstLine, a))[0]!;
}

function decodeTextBuffer(data: Buffer): string {
  // Excel's "Unicode text" export is UTF-16.
  return (data[0] === 0xff && data[1] === 0xfe ? data.toString("utf16le") : data.toString("utf8")).replace(
    /^\uFEFF/,
    "",
  );
}

function readDelimited(data: Buffer): string[][][] {
  const text = decodeTextBuffer(data);
  return [parseCsvRows(text, detectDelimiter(text))];
}

function tidy(value: string | undefined): string | undefined {
  const text = (value ?? "").replace(/\s+/g, " ").trim().slice(0, 100);
  return text && !text.includes("@") && !/^(?:n\/?a|-+|unknown)$/i.test(text) ? text : undefined;
}

export async function parseContactFile(filename: string, data: Buffer): Promise<ParsedFile> {
  const extension = filename.toLowerCase().split(".").pop() ?? "";
  if (extension === "xls") {
    throw new ContactFileError("old .xls files are not supported — open it and save as .xlsx or CSV");
  }
  if (!["csv", "tsv", "txt", "xlsx", "xlsm"].includes(extension)) {
    throw new ContactFileError("upload a .csv or .xlsx file");
  }
  const sheets = extension === "xlsx" || extension === "xlsm" ? await readXlsx(data) : readDelimited(data);

  const found = new Map<string, ParsedContact>();
  const invalid = new Set<string>();
  let duplicates = 0;

  for (const rows of sheets) {
    const headerAt = rows
      .slice(0, 5)
      .findIndex((row) => row.some((c) => /e-?mail/i.test(c)) && !row.some((c) => c.includes("@")));
    const header = headerAt === -1 ? [] : rows[headerAt]!.map((c) => c.trim());
    const firstName = header.findIndex((h) => FIRST_NAME_HEADER.test(h));
    const nameAt = firstName !== -1 ? firstName : header.findIndex((h) => NAME_HEADER.test(h));
    const companyAt = header.findIndex((h) => COMPANY_HEADER.test(h) && !/mail/i.test(h));

    for (const row of rows.slice(headerAt + 1)) {
      const addresses = row.flatMap((cell) => cell.match(EMAIL_RE) ?? []);
      addresses.forEach((raw, position) => {
        const email = raw.replace(/^\.+|\.+$/g, "").toLowerCase();
        if (!hasValidShape(email)) {
          invalid.add(email);
          return;
        }
        if (found.has(email)) {
          duplicates++;
          return;
        }
        found.set(email, {
          email,
          // A second address on the row belongs to somebody else.
          name: position === 0 ? tidy(row[nameAt]) : undefined,
          company: tidy(row[companyAt]),
        });
      });
    }
  }
  return { contacts: [...found.values()], invalid: [...invalid], duplicates };
}

/* ────────────────────────────── company leads ───────────────────────────── */

export const MAX_LEAD_CSV_BYTES = 512 * 1024;
export const MAX_LEAD_ROWS = 2000;

export interface ParsedLead {
  company: string;
  contactName: string;
  email: string;
  country: string;
  website: string;
  source: string;
  note: string;
  /** Optional public post text / requirement — may be quoted back to the lead. */
  raw: string;
}

export interface ParsedLeadFile {
  leads: ParsedLead[];
  invalidEmails: Array<{ row: number; value: string }>;
  invalidWebsites: Array<{ row: number; value: string }>;
  duplicates: number;
  skippedEmpty: number;
  totalRows: number;
}

const LEAD_HEADER_COMPANY = /^(?:company(?:[ _-]*name)?|organi[sz]ation|account|firm|business|client)$/i;
const LEAD_HEADER_CONTACT = /^(?:contact(?:[ _-]*(?:person|name))?|full[ _-]*name|person|name|founder|lead[ _-]*name)$/i;
const LEAD_HEADER_FIRST = /^first[ _-]*name$/i;
const LEAD_HEADER_LAST = /^last[ _-]*name$/i;
const LEAD_HEADER_EMAIL = /^(?:e-?mail(?:[ _-]*address)?|mail|contact[ _-]*e-?mail)$/i;
const LEAD_HEADER_COUNTRY = /^(?:country|region|location|market|territory)$/i;
const LEAD_HEADER_WEBSITE = /^(?:website|web|site|url|domain|company[ _-]*url|homepage)$/i;
const LEAD_HEADER_SOURCE = /^(?:source|origin|channel|referral|list|from)$/i;
const LEAD_HEADER_NOTE = /^(?:notes?|remarks?|comments?|description|details?|context|reason|summary)$/i;
const LEAD_HEADER_RAW = /^(?:raw|post(?:[ _-]*text)?|requirement(?:s)?|their[ _-]*requirement(?:s)?|job[ _-]*(?:post|text|description)|listing(?:[ _-]*text)?|project[ _-]*brief|brief|jd)$/i;

function isPlaceholder(text: string): boolean {
  return text === "" || /^(?:n\/?a|none|-+|unknown|not\s*(?:given|listed|specified))$/i.test(text);
}

function cleanLeadValue(value: string | undefined, max: number, multiline = false): string {
  if (typeof value !== "string") return "";
  const normalized = multiline
    ? value.replace(/\r\n?/g, "\n").trim()
    : value.replace(/\s+/g, " ").trim();
  const sliced = normalized.slice(0, max);
  return isPlaceholder(sliced) ? "" : sliced;
}

export function normalizeLeadEmail(raw: string): { email: string; invalid?: string } {
  const trimmed = raw.trim();
  if (!trimmed || isPlaceholder(trimmed)) return { email: "" };
  const extracted = trimmed.match(EMAIL_RE)?.[0]?.replace(/^\.+|\.+$/g, "").toLowerCase() ?? "";
  if (extracted && hasValidShape(extracted)) return { email: extracted };
  return { email: "", invalid: trimmed.slice(0, 160) };
}

export function normalizeLeadWebsite(raw: string): { website: string; invalid?: string } {
  const trimmed = raw.trim();
  if (!trimmed || isPlaceholder(trimmed)) return { website: "" };
  if (/^(?:javascript|data|vbscript|file):/i.test(trimmed)) {
    return { website: "", invalid: trimmed.slice(0, 200) };
  }
  const candidate = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/.*)?$/i.test(trimmed)
      ? `https://${trimmed}`
      : "";
  if (!candidate || candidate.length > 500) {
    return { website: "", invalid: trimmed.slice(0, 200) };
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { website: "", invalid: trimmed.slice(0, 200) };
    }
    return { website: parsed.toString() };
  } catch {
    return { website: "", invalid: trimmed.slice(0, 200) };
  }
}

export function websiteHost(url: string): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

/** Merges missing fields and appends distinct notes without overwriting existing non-empty values. */
export function mergeLeadFields(target: ParsedLead, incoming: ParsedLead): string[] {
  const changed: string[] = [];
  for (const field of ["company", "contactName", "email", "country", "website", "source"] as const) {
    if (!target[field] && incoming[field]) {
      target[field] = incoming[field];
      changed.push(field);
    }
  }
  if (incoming.note) {
    if (!target.note) {
      target.note = incoming.note;
      changed.push("note");
    } else if (!target.note.toLowerCase().includes(incoming.note.toLowerCase())) {
      target.note = `${target.note}\n${incoming.note}`.slice(0, 4000);
      changed.push("note");
    }
  }
  if (incoming.raw) {
    if (!target.raw) {
      target.raw = incoming.raw;
      changed.push("raw");
    } else if (!target.raw.toLowerCase().includes(incoming.raw.toLowerCase())) {
      target.raw = `${target.raw}\n${incoming.raw}`.slice(0, 8000);
      changed.push("raw");
    }
  }
  return changed;
}

/** Finds an existing lead matching `incoming` without merging two different emails. */
export function findMatchingLeadIndex(existing: ParsedLead[], incoming: ParsedLead): number {
  const inEmail = incoming.email.trim().toLowerCase();
  const inCompany = incoming.company.trim().toLowerCase();
  const inHost = websiteHost(incoming.website);

  if (inEmail) {
    const byEmail = existing.findIndex((item) => item.email.trim().toLowerCase() === inEmail);
    if (byEmail !== -1) return byEmail;
    // Only fold into an email-less lead if company matches (and website host does not conflict).
    if (inCompany) {
      return existing.findIndex((item) => {
        if (item.email) return false;
        if (item.company.trim().toLowerCase() !== inCompany) return false;
        const exHost = websiteHost(item.website);
        return !inHost || !exHost || inHost === exHost;
      });
    }
    return -1;
  }

  if (inCompany) {
    return existing.findIndex((item) => {
      if (item.company.trim().toLowerCase() !== inCompany) return false;
      const exHost = websiteHost(item.website);
      if (inHost && exHost) return inHost === exHost;
      // Avoid merging an email-less row into a specific named contact with an email unless both lack email.
      return !item.email || (!inHost && !exHost && !item.contactName && !incoming.contactName);
    });
  }

  if (inHost) {
    return existing.findIndex((item) => !item.email && websiteHost(item.website) === inHost);
  }
  return -1;
}

function hasUnclosedQuotes(text: string): boolean {
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '"') continue;
    if (inQuotes && text[i + 1] === '"') {
      i++;
      continue;
    }
    inQuotes = !inQuotes;
  }
  return inQuotes;
}

/**
 * Parses lead rows from a CSV/XLSX table using explicit header names:
 * company, contact, email, country, website, source, note.
 * Missing fields stay empty; nothing is invented.
 */
export function parseLeadRows(
  rows: string[][],
  options: { defaultSource?: string; maxRows?: number } = {},
): ParsedLeadFile {
  const maxRows = options.maxRows ?? MAX_LEAD_ROWS;
  const defaultSource = cleanLeadValue(options.defaultSource, 80);

  if (rows.length === 0) {
    return { leads: [], invalidEmails: [], invalidWebsites: [], duplicates: 0, skippedEmpty: 0, totalRows: 0 };
  }

  const header = rows[0]!.map((c) => c.replace(/^\uFEFF/, "").trim());
  const companyAt = header.findIndex((h) => LEAD_HEADER_COMPANY.test(h));
  const contactAt = header.findIndex((h) => LEAD_HEADER_CONTACT.test(h));
  const firstAt = header.findIndex((h) => LEAD_HEADER_FIRST.test(h));
  const lastAt = header.findIndex((h) => LEAD_HEADER_LAST.test(h));
  const emailAt = header.findIndex((h) => LEAD_HEADER_EMAIL.test(h));
  const countryAt = header.findIndex((h) => LEAD_HEADER_COUNTRY.test(h));
  const websiteAt = header.findIndex((h) => LEAD_HEADER_WEBSITE.test(h));
  const sourceAt = header.findIndex((h) => LEAD_HEADER_SOURCE.test(h));
  const noteAt = header.findIndex((h) => LEAD_HEADER_NOTE.test(h));
  const rawAt = header.findIndex((h) => LEAD_HEADER_RAW.test(h));

  const recognized = [companyAt, contactAt, firstAt, lastAt, emailAt, countryAt, websiteAt, sourceAt, noteAt, rawAt].filter(
    (idx) => idx !== -1,
  ).length;
  if (recognized === 0) {
    throw new ContactFileError(
      "Could not recognize CSV headers. Include a header row using: company, contact, email, country, website, source, note, requirement (optional post text).",
    );
  }

  const dataRows = rows.slice(1);
  if (dataRows.length > maxRows) {
    throw new ContactFileError(`Too many rows (${dataRows.length}). Maximum is ${maxRows} leads per import.`);
  }

  const leads: ParsedLead[] = [];
  const invalidEmails: Array<{ row: number; value: string }> = [];
  const invalidWebsites: Array<{ row: number; value: string }> = [];
  let duplicates = 0;
  let skippedEmpty = 0;

  const cell = (row: string[], index: number) => (index >= 0 ? (row[index] ?? "") : "");

  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i]!;
    const rowNumber = i + 2; // 1-indexed including header row.

    const company = cleanLeadValue(cell(row, companyAt), 160);
    const contactFromFirstLast = [cleanLeadValue(cell(row, firstAt), 80), cleanLeadValue(cell(row, lastAt), 80)]
      .filter(Boolean)
      .join(" ");
    const contactName = cleanLeadValue(cell(row, contactAt), 160) || contactFromFirstLast;
    const rawEmail = cell(row, emailAt);
    const emailResult = normalizeLeadEmail(rawEmail);
    if (emailResult.invalid) invalidEmails.push({ row: rowNumber, value: emailResult.invalid });

    const country = cleanLeadValue(cell(row, countryAt), 120);
    const rawWebsite = cell(row, websiteAt);
    const webResult = normalizeLeadWebsite(rawWebsite);
    if (webResult.invalid) invalidWebsites.push({ row: rowNumber, value: webResult.invalid });

    const source = cleanLeadValue(cell(row, sourceAt), 80) || defaultSource;
    const note = cleanLeadValue(cell(row, noteAt), 4000, true);
    const raw = cleanLeadValue(cell(row, rawAt), 8000, true);

    if (!company && !contactName && !emailResult.email && !webResult.website) {
      skippedEmpty++;
      continue;
    }

    const parsed: ParsedLead = {
      company,
      contactName,
      email: emailResult.email,
      country,
      website: webResult.website,
      source,
      note,
      raw,
    };

    const matchIndex = findMatchingLeadIndex(leads, parsed);
    if (matchIndex !== -1) {
      mergeLeadFields(leads[matchIndex]!, parsed);
      duplicates++;
      continue;
    }
    leads.push(parsed);
  }

  return {
    leads,
    invalidEmails,
    invalidWebsites,
    duplicates,
    skippedEmpty,
    totalRows: dataRows.length,
  };
}

export function parseLeadCsv(
  csvText: string,
  options: { maxBytes?: number; maxRows?: number; defaultSource?: string } = {},
): ParsedLeadFile {
  const maxBytes = options.maxBytes ?? MAX_LEAD_CSV_BYTES;
  const byteLength = Buffer.byteLength(csvText, "utf8");
  if (byteLength > maxBytes) {
    throw new ContactFileError(
      `CSV is too large (${Math.ceil(byteLength / 1024)} KB). Maximum is ${Math.floor(maxBytes / 1024)} KB.`,
    );
  }
  const clean = csvText.replace(/^\uFEFF/, "");
  if (!clean.trim()) {
    throw new ContactFileError("CSV is empty.");
  }
  if (hasUnclosedQuotes(clean)) {
    throw new ContactFileError("CSV has an unclosed quoted field.");
  }
  const rows = parseCsvRows(clean, detectDelimiter(clean));
  return parseLeadRows(rows, options);
}

export async function parseLeadFile(
  filename: string,
  data: Buffer,
  options: { maxBytes?: number; maxRows?: number; defaultSource?: string } = {},
): Promise<ParsedLeadFile> {
  const maxBytes = options.maxBytes ?? MAX_LEAD_CSV_BYTES;
  if (data.length > maxBytes) {
    throw new ContactFileError(
      `File is too large (${Math.ceil(data.length / 1024)} KB). Maximum is ${Math.floor(maxBytes / 1024)} KB.`,
    );
  }
  const extension = filename.toLowerCase().split(".").pop() ?? "";
  if (extension === "xls") {
    throw new ContactFileError("old .xls files are not supported — open it and save as .xlsx or CSV");
  }
  if (!["csv", "tsv", "txt", "xlsx", "xlsm"].includes(extension)) {
    throw new ContactFileError("upload a .csv or .xlsx file");
  }
  if (extension === "xlsx" || extension === "xlsm") {
    const sheets = await readXlsx(data);
    return parseLeadRows(sheets[0] ?? [], options);
  }
  return parseLeadCsv(decodeTextBuffer(data), options);
}
