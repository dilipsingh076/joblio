import { extractEmailMatches } from "./email-extract.js";
import { uniqueJobId } from "./id.js";
import { findPhone, findPhoneWithRaw } from "./phone.js";
import type { JobRecord } from "./types.js";

/**
 * Parses a pasted job list into JobRecords.
 *
 * The source is transcribed from a video, so the shape is not known in advance.
 * Three layouts are handled, chosen by inspection:
 *
 *   1. Pipe / markdown tables    | Company | Role | Contact |
 *   2. Labelled blocks           Company: X \n Role: Y \n Email: Z
 *   3. One opening per line      Acme LLC - DevOps Engineer - jobs@acme.ae
 *                               "Data Entry Operator - careers@x.ae"  (no company)
 *
 * Layout detection is deliberately *proportional*: a handful of lines that
 * happen to contain a "|" (multiple emails, or several job titles in one entry)
 * must not make the whole list look like a table — that silently discards every
 * other line.
 *
 * Contact details are pulled out by pattern wherever they appear, together with
 * any label in front of them ("Whatsapp: 050…"), so the label never ends up in
 * a company or role name.
 */

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s,;|]+/i;

/**
 * An optional "Whatsapp:" / "Email -" style label immediately before a contact
 * detail. Only ever applied directly in front of a matched contact, so a role
 * like "Call Center Agent" is untouched.
 */
const CONTACT_LABEL =
  String.raw`(?:\b(?:whats\s*app|whatsapp|wa|e-?mails?|mails?|tel|telephone|phones?|mobile|call|contact|apply(?:\s*(?:to|via))?|send\s*(?:cv|resume)(?:\s*to)?|cv|resume)\b\s*(?:[:\-–—]\s*)?)?`;

/** Words that mark a field as a job title rather than an employer. */
const ROLE_WORDS =
  /\b(engineer|engineering|developer|analyst|manager|administrator|admin|specialist|architect|lead|executive|officer|technician|nurse|accountant|agent|assistant|coordinator|operator|secretary|consultant|designer|artist|tester|scientist|director|cto|ceo|cfo|coo|supervisor|attendant|receptionist|clerk|programmer|devops|sre|intern|trainee|associate|expert|head|representative|advisor|planner|recruiter|technologist|support|sales|positions?|roles?|vacanc(?:y|ies))\b/i;

/**
 * Legal-entity suffixes. These are conclusive: nothing with "LLC" in it is a job
 * title. Kept separate from descriptive words like "Technology" or "Solutions",
 * which appear in plenty of real job titles — "Chief Technology Officer",
 * "Solutions Architect" — and so must never outrank a role word.
 */
const COMPANY_SUFFIX =
  /\b(llc|l\.l\.c|fz-?llc|fze|fzc|ltd|limited|inc|plc|gmbh|dmcc|w\.l\.l|est|pvt|pte|sarl|s\.a|bv|nv)\b/i;

const FIELD_ALIASES: Array<[keyof JobRecord, RegExp]> = [
  ["company", /^(company|employer|organi[sz]ation|firm|business)/i],
  ["role", /^(role|position|job\s*title|title|designation|vacancy|opening|post)/i],
  ["contactEmail", /^(e-?mail|mail|contact\s*e-?mail|apply\s*(to|via)?\s*e-?mail)/i],
  ["contactPhone", /^(phone|mobile|whats\s*app|whatsapp|wa|tel|telephone|contact\s*(no|number)|call)/i],
  ["contactName", /^(contact\s*(person|name)|recruiter|hr\s*(name|contact))/i],
  ["applyUrl", /^(url|link|website|web|apply\s*(link|url|online)?|careers?)/i],
  ["location", /^(location|city|emirate|area|place|based)/i],
  ["notes", /^(notes?|remarks?|requirements?|experience|exp|salary|package|details?|description|skills?)/i],
];

export interface ParseResult {
  records: JobRecord[];
  warnings: string[];
  layout: "table" | "blocks" | "lines" | "csv";
}

/**
 * Splits CSV text into rows, respecting quoted fields (which may contain commas
 * and escaped "" quotes). Written out rather than pulled from a dependency
 * because the whole need is one function.
 */
export function parseCsvRows(text: string, delimiter = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;

    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
    } else if (char === delimiter) {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      // Treat CRLF as one break.
      if (char === "\r" && text[index + 1] === "\n") index++;
      row.push(field);
      field = "";
      if (row.some((cell) => cell.trim() !== "")) rows.push(row);
      row = [];
    } else {
      field += char;
    }
  }

  row.push(field);
  if (row.some((cell) => cell.trim() !== "")) rows.push(row);
  return rows;
}

function parseCsv(text: string, warnings: string[]): Partial<JobRecord>[] {
  const rows = parseCsvRows(text).map((cells) => cells.map(cleanCell));
  if (rows.length === 0) return [];

  const columns = rows[0]!.map(matchField);
  const mapped = columns.filter(Boolean).length;

  if (mapped >= 2) {
    return rows.slice(1).map((cells) => rowToRecord(cells, columns));
  }

  warnings.push(
    "CSV headers were not recognizable; assuming column order company, role, email, phone, location, notes. " +
      "Add a header row (Company, Role, Email, Phone) for a reliable read.",
  );
  const guessed: Array<keyof JobRecord | undefined> = [
    "company",
    "role",
    "contactEmail",
    "contactPhone",
    "location",
    "notes",
  ];
  return rows.map((cells) => rowToRecord(cells, guessed));
}

function matchField(header: string): keyof JobRecord | undefined {
  const cleaned = header.replace(/[*_`#]/g, "").trim();
  for (const [field, pattern] of FIELD_ALIASES) {
    if (pattern.test(cleaned)) return field;
  }
  return undefined;
}

function cleanCell(value: string): string {
  return value
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    // Separator runs at either end are leftovers from removing a contact detail
    // out of the middle of the line.
    .replace(/^(?:[-–—•·|,;:]\s*)+/, "")
    .replace(/(?:\s*[-–—•·|,;:])+$/, "")
    .trim();
}

function isEmptyish(value: string): boolean {
  return value === "" || /^(n\/?a|none|-+|unknown|not\s*(given|listed|specified))$/i.test(value);
}

function stripBullet(line: string): string {
  return (
    line
      // Bullets, and numbering with punctuation: "1." / "1)" / "-" / "•"
      .replace(/^\s*(?:[-*•·]|\d{1,3}[.)])\s+?/, "")
      // Bare row numbers with no punctuation, as produced by copying a numbered
      // list out of a web page or a spreadsheet column: "1<TAB>Role<TAB>email".
      // Requires a tab or two spaces after the digits so a real title starting
      // with a number ("3D Artist", "24/7 Support Engineer") survives.
      .replace(/^\s*\d{1,3}(?:\t+|\s{2,})/, "")
      .trim()
  );
}

function isSeparatorRow(cells: string[]): boolean {
  return cells.every((cell) => /^:?-{2,}:?$/.test(cell.trim()) || cell.trim() === "");
}

function splitPipeRow(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(cleanCell);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Removes a contact detail together with any label directly in front of it. */
function removeWithLabel(text: string, value: string): string {
  return text.replace(new RegExp(CONTACT_LABEL + escapeRegExp(value), "i"), " ");
}

interface Contacts {
  rest: string;
  emails: string[];
  url?: string;
  phone?: string;
  phoneWarning?: string;
}

/**
 * Pulls every email, the first URL, and the first phone number out of free text.
 * Emails and URLs are removed before the phone search so their digits cannot be
 * mistaken for a number.
 */
function extractContacts(text: string): Contacts {
  let rest = text;

  const emailMatches = extractEmailMatches(text);
  const plainEmails = [...text.matchAll(EMAIL_RE)].map((match) => match[0]);
  const emails = emailMatches.length > 0 ? emailMatches.map((m) => m.email) : plainEmails;
  for (const match of emailMatches) rest = removeWithLabel(rest, match.raw);
  for (const email of plainEmails) rest = removeWithLabel(rest, email);

  const url = rest.match(URL_RE)?.[0]?.replace(/[.,;)]+$/, "");
  if (url) rest = removeWithLabel(rest, url);

  const found = findPhoneWithRaw(rest);
  if (found) rest = removeWithLabel(rest, found.raw);

  return {
    rest: rest
      .replace(/\s+/g, " ")
      .replace(/(?:\s*[-–—|,;:]\s*){2,}/g, " - ")
      .replace(/(?:\s*[-–—|,;:])+\s*$/, "")
      .trim(),
    emails,
    url,
    phone: found?.phone.e164,
    phoneWarning: found?.phone.suspicious,
  };
}

function assign(target: Partial<JobRecord>, field: keyof JobRecord, value: string): void {
  if (isEmptyish(value)) return;
  const existing = target[field];
  if (field === "notes" && typeof existing === "string" && existing) {
    target.notes = `${existing}; ${value}`;
    return;
  }
  if (existing === undefined || existing === "") {
    (target as Record<string, unknown>)[field] = value;
  }
}

/**
 * A field is a job title if it contains a role word and is not an incorporated
 * entity. Role words deliberately beat descriptive company words, so
 * "Chief Technology Officer" reads as a role while "Acme Technologies LLC"
 * does not.
 */
export function looksLikeRole(field: string): boolean {
  if (field.length > 120 || field.split(/\s+/).length > 15) return false;
  if (COMPANY_SUFFIX.test(field)) return false;
  return ROLE_WORDS.test(field);
}

/**
 * A role title as a person would write it.
 *
 * Not defensive coding for its own sake — an employer on the Hacker News thread
 * advertised their opening as:
 *
 *   /^Full-?stack Engineer$/i
 *
 * which is a joke among engineers and completely unusable in a letter: the draft read
 * "I am applying for the /^Full-?stack Engineer$/i position". The posting is real and
 * worth applying to, so the title is repaired rather than the row discarded.
 *
 * Only runs when the whole field is a regex literal, which is why stripping
 * metacharacters is safe here — "C++ Developer" and "7+ years" are untouched because
 * they never enter this branch.
 */
export function readableRole(role: string): string {
  const trimmed = role.trim();
  const literal = trimmed.match(/^\/(.+)\/[gimsuy]*$/);
  if (!literal) return trimmed;

  /**
   * An escaped character is a literal the author wanted kept, so every strip below
   * skips one that is escaped and the unescaping happens last. Without that ordering
   * "C\+\+ Engineer" unescapes to "C++ Engineer" and then loses both pluses to the
   * quantifier strip, leaving "C Engineer".
   */
  const cleaned = literal[1]!
    // A group offering choices — "(Frontend|Backend)" — keeps the first. Resolved
    // before the brackets go, or splitting on "|" later swallows everything after the
    // group and "Senior (Frontend|Backend) Engineer" loses its "Engineer".
    .replace(/(?<!\\)\(([^)]*)\)/g, (_all, inner: string) => inner.split(/(?<!\\)\|/)[0]!)
    // Class shorthands are not characters, so they come out whole. Dropping only the
    // backslash would turn "\bStaff Engineer\b" into "bStaff Engineerb".
    .replace(/\\[bBdDsSwWnrtvf0]/g, " ")
    .replace(/(?<!\\)[$^]/g, "")
    .replace(/(?<!\\)[[\]{}]/g, "")
    // "Full-?stack" means the hyphen is optional; a reader wants it present.
    .replace(/([^\s\\])\?/g, "$1")
    .replace(/(?<!\\)[*+]/g, "")
    // A top-level alternation, once the groups are gone.
    .split(/(?<!\\)\|/)[0]!
    // Now the escapes have served their purpose.
    .replace(/\\(.)/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();

  // If stripping left nothing recognisable, the original is still the better record.
  return cleaned.length >= 3 ? cleaned : trimmed;
}

/** Exported so other sources classify fields the same way this parser does. */
export function looksLikeCompany(field: string): boolean {
  return COMPANY_SUFFIX.test(field);
}

/** Records every email past the first, so nothing from the paste is lost. */
function noteExtraEmails(record: Partial<JobRecord>, emails: string[]): void {
  if (emails.length > 1) {
    assign(record, "notes", `also: ${emails.slice(1).join(", ")}`);
  }
}

// ------------------------------------------------------------------ layouts

function parseTable(lines: string[], warnings: string[]): Partial<JobRecord>[] {
  const rows = lines.filter((line) => line.includes("|")).map(splitPipeRow);
  if (rows.length === 0) return [];

  const columns = rows[0]!.map(matchField);
  const mapped = columns.filter(Boolean).length;

  if (mapped < 2) {
    warnings.push(
      "Table headers were not recognizable; assuming column order role, company, then contact.",
    );
    // Role first: pasted lists lead with the job title ("Full Stack Developer |
    // Acme | jobs@acme.com"), and the other parsers already assume the same.
    const guessed: Array<keyof JobRecord | undefined> = [
      "role",
      "company",
      "contactEmail",
      "location",
      "notes",
    ];
    return rows.filter((cells) => !isSeparatorRow(cells)).map((cells) => rowToRecord(cells, guessed));
  }

  return rows
    .slice(1)
    .filter((cells) => !isSeparatorRow(cells))
    .map((cells) => rowToRecord(cells, columns));
}

function rowToRecord(
  cells: string[],
  columns: Array<keyof JobRecord | undefined>,
): Partial<JobRecord> {
  const record: Partial<JobRecord> = {};
  const unmapped: string[] = [];

  cells.forEach((cell, index) => {
    const field = columns[index];
    if (!field) {
      if (!isEmptyish(cell)) unmapped.push(cell);
      return;
    }
    // "apply to jobs@acme.com" in a contact column is not an address. Take the
    // address out of the cell; if there is none, the cell is not contact data.
    if (field === "contactEmail" || field === "contactPhone" || field === "applyUrl") {
      const found = extractContacts(cell);
      const value =
        field === "contactEmail" ? found.emails[0] : field === "contactPhone" ? found.phone : found.url;
      if (value) assign(record, field, value);
      else if (!isEmptyish(cell)) unmapped.push(cell);
      return;
    }
    assign(record, field, cell);
  });

  const contacts = extractContacts([...cells, ...unmapped].join(" "));
  if (contacts.emails[0]) assign(record, "contactEmail", contacts.emails[0]);
  if (contacts.url) assign(record, "applyUrl", contacts.url);
  if (contacts.phone) assign(record, "contactPhone", contacts.phone);
  noteExtraEmails(record, contacts.emails);

  for (const leftover of unmapped) {
    if (!contacts.emails.includes(leftover) && leftover !== contacts.url) {
      assign(record, "notes", leftover);
    }
  }

  normalizeRecordPhone(record);
  record.raw = cells.join(" | ");
  return record;
}

function parseBlocks(text: string): Partial<JobRecord>[] {
  const chunks = text
    .split(/\n\s*\n/)
    .map((chunk) => chunk.trim())
    .filter(Boolean);

  const records: Partial<JobRecord>[] = [];
  for (const chunk of chunks) {
    const record: Partial<JobRecord> = {};
    for (const rawLine of chunk.split("\n")) {
      const line = stripBullet(rawLine);
      if (!line) continue;
      const separator = line.indexOf(":");
      if (separator === -1) {
        assign(record, "notes", cleanCell(line));
        continue;
      }
      const field = matchField(line.slice(0, separator));
      const value = cleanCell(line.slice(separator + 1));
      if (field) assign(record, field, value);
      else if (!isEmptyish(value)) assign(record, "notes", `${cleanCell(line.slice(0, separator))}: ${value}`);
    }

    const contacts = extractContacts(chunk);
    if (contacts.emails[0]) assign(record, "contactEmail", contacts.emails[0]);
    if (contacts.url) assign(record, "applyUrl", contacts.url);
    if (contacts.phone) assign(record, "contactPhone", contacts.phone);
    noteExtraEmails(record, contacts.emails);

    normalizeRecordPhone(record);
    record.raw = chunk;
    if (record.company || record.role) records.push(record);
  }
  return records;
}

function parseLines(lines: string[], warnings: string[]): Partial<JobRecord>[] {
  const records: Partial<JobRecord>[] = [];

  for (const rawLine of lines) {
    const line = stripBullet(rawLine);
    if (!line) continue;
    if (/^#{1,6}\s/.test(rawLine) || /^[A-Z][A-Za-z ]{0,30}:$/.test(line)) continue;

    const contacts = extractContacts(line);
    const fields = contacts.rest
      .split(/\s+[-–—|]\s+|\t+|\s{3,}/)
      .map(cleanCell)
      .filter((field) => !isEmptyish(field));

    const hasContact = contacts.emails.length > 0 || Boolean(contacts.url) || Boolean(contacts.phone);
    if (fields.length === 0) continue;

    // A line with no contact detail and nothing to split is a title or section
    // heading. Report it rather than dropping it silently.
    if (fields.length === 1 && !hasContact) {
      warnings.push(`Treated as a heading, not an opening: "${line}"`);
      continue;
    }

    const record: Partial<JobRecord> = { raw: line };
    const roleIndex = fields.findIndex(looksLikeRole);

    if (roleIndex === 0) {
      // The line starts with a job title, so there is no company name in it —
      // common in lists that are just "<role> — <contact>". Keep the remainder
      // whole so titles containing dashes or slashes survive intact.
      record.role = contacts.rest;
    } else if (roleIndex > 0) {
      record.company = fields.slice(0, roleIndex).join(" - ");
      record.role = fields[roleIndex];
      for (const extra of fields.slice(roleIndex + 1)) assign(record, "notes", extra);
    } else {
      // No field looks like a job title; fall back to positional reading.
      record.company = fields[0];
      if (fields.length > 1) record.role = fields[1];
      for (const extra of fields.slice(2)) assign(record, "notes", extra);
    }

    if (contacts.emails[0]) record.contactEmail = contacts.emails[0];
    if (contacts.url) record.applyUrl = contacts.url;
    if (contacts.phone) record.contactPhone = contacts.phone;
    noteExtraEmails(record, contacts.emails);
    if (contacts.phoneWarning) {
      warnings.push(`${contacts.phone} (${record.role ?? record.company}): ${contacts.phoneWarning}`);
    }

    records.push(record);
  }

  return records;
}

/** A phone column may hold a local form; normalise whatever landed there. */
function normalizeRecordPhone(record: Partial<JobRecord>): void {
  if (!record.contactPhone) return;
  const normalized = findPhone(record.contactPhone);
  if (normalized) record.contactPhone = normalized.e164;
  else delete record.contactPhone;
}

/**
 * Picks a layout. Both table and block detection are proportional — a few
 * incidental pipes or one "Whatsapp:" label must not reclassify the whole list.
 */
function detectLayout(text: string, lines: string[]): ParseResult["layout"] {
  const pipeLines = lines.filter((line) => line.includes("|"));

  // A markdown separator row (|---|---|) is conclusive.
  const hasSeparatorRow = lines.some((line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line));
  if (hasSeparatorRow) return "table";

  // A single row is still a table when it is clearly delimited — three or more
  // columns. The >= 2 line rule below is there to ignore a stray pipe in prose,
  // but it also swallowed one-job pastes, putting the company inside the role.
  if (lines.length === 1 && (lines[0]!.match(/\|/g) ?? []).length >= 2) return "table";

  // Otherwise a table needs pipes on nearly every line, with a consistent
  // column count.
  if (pipeLines.length >= 2 && pipeLines.length >= lines.length * 0.8) {
    const counts = new Set(pipeLines.map((line) => (line.match(/\|/g) ?? []).length));
    if (counts.size <= 2) return "table";
  }

  // Blocks need most lines to be "Label: value", not just a couple.
  const labelled = lines.filter((line) => {
    const head = stripBullet(line).split(":")[0];
    return head !== undefined && line.includes(":") && matchField(head) !== undefined;
  });
  if (labelled.length >= 2 && labelled.length >= lines.length * 0.6) return "blocks";

  return "lines";
}

export interface ParseOptions {
  /** "csv" when the input came from a file upload; otherwise detected. */
  format?: "auto" | "csv";
}

export function parseJobList(
  text: string,
  source = "pasted-list",
  options: ParseOptions = {},
): ParseResult {
  const warnings: string[] = [];
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length === 0) {
    return { records: [], warnings: ["Input was empty."], layout: "lines" };
  }

  const layout: ParseResult["layout"] =
    options.format === "csv" ? "csv" : detectLayout(text, lines);
  const partials =
    layout === "csv"
      ? parseCsv(text, warnings)
      : layout === "table"
        ? parseTable(lines, warnings)
        : layout === "blocks"
          ? parseBlocks(text)
          : parseLines(lines, warnings);

  const addedAt = new Date().toISOString();
  const taken = new Set<string>();
  const records: JobRecord[] = [];
  let missingCompany = 0;

  for (const partial of partials) {
    const company = partial.company?.trim() ?? "";
    const role = partial.role?.trim() ?? "";

    if (!company && !role) {
      warnings.push(`Skipped a record with no company or role: ${partial.raw ?? "(no raw text)"}`);
      continue;
    }
    // A list of "<role> — <contact>" lines has no employer names at all. That is
    // usable — the letter just addresses the team — so keep the record and count
    // it rather than dropping it.
    if (!company) missingCompany++;

    if (!role) {
      warnings.push(`No role found for "${company}" — set it by hand before drafting.`);
    }
    if (!partial.contactEmail && !partial.applyUrl && !partial.contactPhone) {
      warnings.push(`No email, phone, or apply URL for "${role || company}" — no way to apply yet.`);
    }

    const id = uniqueJobId(company, role || "role", taken);
    taken.add(id);

    records.push({
      ...partial,
      id,
      company,
      role: role || "Unspecified Role",
      source,
      status: "NEW",
      addedAt,
    });
  }

  if (missingCompany > 0) {
    warnings.push(
      `${missingCompany} of ${records.length} entries have no company name — the listing only gave a role and a contact. ` +
        `Drafts will address the team generically; add a company on any you want named.`,
    );
  }

  return { records, warnings, layout };
}
