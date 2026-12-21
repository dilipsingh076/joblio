import { jobId } from "./id.js";
import {
  ContactFileError,
  MAX_LEAD_CSV_BYTES,
  MAX_LEAD_ROWS,
  findMatchingLeadIndex,
  mergeLeadFields,
  normalizeLeadEmail,
  normalizeLeadWebsite,
  parseLeadCsv,
  type ParsedLead,
} from "./outreach/contacts.js";
import { ProfileError, assertProfileExists } from "./profiles.js";
import * as store from "./store.js";
import type { JobRecord } from "./types.js";

export { MAX_LEAD_CSV_BYTES, MAX_LEAD_ROWS };

export class LeadError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "LeadError";
    this.status = status;
  }
}

export interface LeadInput {
  company?: unknown;
  contactName?: unknown;
  contact?: unknown;
  email?: unknown;
  contactEmail?: unknown;
  country?: unknown;
  website?: unknown;
  source?: unknown;
  note?: unknown;
  notes?: unknown;
  /** Optional public post text / requirement — stored in `lead.raw` and may be quoted back to them. */
  raw?: unknown;
  postText?: unknown;
  requirement?: unknown;
}

export interface LeadPreviewItem extends ParsedLead {
  action: "new" | "duplicate";
  existingId?: string;
  mergedFields: string[];
}

export interface LeadImportResult {
  dryRun: boolean;
  totalRows: number;
  newCount: number;
  duplicateInFile: number;
  duplicateExisting: number;
  added: number;
  merged: number;
  invalidEmails: Array<{ row: number; value: string }>;
  invalidWebsites: Array<{ row: number; value: string }>;
  skippedEmpty: number;
  items: LeadPreviewItem[];
}

function assertCompanyProfile(profileId: string): void {
  const profile = assertProfileExists(profileId);
  if (profile.type !== "company") {
    throw new LeadError("Lead management is only available for company profiles.", 400);
  }
}

function cleanText(value: unknown, max: number, multiline = false): string {
  if (typeof value !== "string") return "";
  const trimmed = multiline
    ? value.replace(/\r\n?/g, "\n").trim()
    : value.replace(/\s+/g, " ").trim();
  return trimmed.slice(0, max);
}

/** Deterministic, profile-scoped id so a company lead can never collide with `me` or another profile. */
export function companyLeadId(profileId: string, lead: Pick<ParsedLead, "company" | "contactName" | "email">, taken: Set<string>): string {
  const primary = lead.company || lead.contactName || lead.email.split("@")[0] || "lead";
  const secondary = lead.company && lead.contactName ? lead.contactName : lead.company && lead.email ? lead.email.split("@")[0]! : "";
  const slug = jobId(primary, secondary);
  const base = `lead-${profileId}-${slug}`.slice(0, 110).replace(/-+$/g, "");
  if (!taken.has(base)) return base;
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

function jobToParsedLead(job: JobRecord): ParsedLead {
  return {
    company: job.company ?? "",
    contactName: job.contactName ?? "",
    email: job.contactEmail ?? "",
    country: job.location ?? "",
    website: job.applyUrl ?? "",
    source: job.source ?? "",
    note: job.notes ?? "",
    raw: job.raw ?? "",
  };
}

function leadToJobRecord(id: string, profileId: string, lead: ParsedLead, defaultSource = "manual"): JobRecord {
  return {
    id,
    kind: "lead",
    ownerProfileId: profileId,
    company: lead.company,
    role: "",
    contactName: lead.contactName || undefined,
    contactEmail: lead.email || undefined,
    location: lead.country || undefined,
    applyUrl: lead.website || undefined,
    source: lead.source || defaultSource,
    notes: lead.note || undefined,
    raw: lead.raw || undefined,
    status: "NEW",
    addedAt: new Date().toISOString(),
  };
}

/**
 * Adds a single lead manually for a company profile, or merges missing fields into
 * an existing matching lead owned by the same profile. Never invents missing fields.
 */
export async function addCompanyLead(
  profileId: string,
  input: LeadInput,
): Promise<{ job: JobRecord; merged: boolean }> {
  assertCompanyProfile(profileId);

  const company = cleanText(input.company, 160);
  const contactName = cleanText(input.contactName ?? input.contact, 160);
  const rawEmail = cleanText(input.contactEmail ?? input.email, 200);
  const country = cleanText(input.country, 120);
  const rawWebsite = cleanText(input.website, 500);
  const source = cleanText(input.source, 80) || "manual";
  const note = cleanText(input.note ?? input.notes, 4000, true);
  const raw = cleanText(input.raw ?? input.postText ?? input.requirement, 8000, true);

  const emailResult = normalizeLeadEmail(rawEmail);
  if (emailResult.invalid) {
    throw new LeadError(`Invalid email address: ${emailResult.invalid}`, 400);
  }
  const webResult = normalizeLeadWebsite(rawWebsite);
  if (webResult.invalid) {
    throw new LeadError(`Invalid website URL: ${webResult.invalid}`, 400);
  }

  if (!company && !contactName && !emailResult.email && !webResult.website) {
    throw new LeadError("Enter at least a company name, contact name, email, or website.", 400);
  }

  const incoming: ParsedLead = {
    company,
    contactName,
    email: emailResult.email,
    country,
    website: webResult.website,
    source,
    note,
    raw,
  };

  const existingJobs = (await store.load(profileId)).filter(
    (job) => (job.kind ?? "job") === "lead" && job.ownerProfileId === profileId,
  );
  const existingParsed = existingJobs.map(jobToParsedLead);
  const matchIdx = findMatchingLeadIndex(existingParsed, incoming);

  if (matchIdx !== -1) {
    const existingJob = existingJobs[matchIdx]!;
    const mergedLead: ParsedLead = { ...existingParsed[matchIdx]! };
    mergeLeadFields(mergedLead, incoming);
    const updated = await store.update(
      existingJob.id,
      {
        company: mergedLead.company,
        contactName: mergedLead.contactName || undefined,
        contactEmail: mergedLead.email || undefined,
        location: mergedLead.country || undefined,
        applyUrl: mergedLead.website || undefined,
        source: mergedLead.source || existingJob.source,
        notes: mergedLead.note || undefined,
        raw: mergedLead.raw || undefined,
      },
      profileId,
    );
    return { job: updated, merged: true };
  }

  const taken = new Set(existingJobs.map((job) => job.id));
  const id = companyLeadId(profileId, incoming, taken);
  const record = leadToJobRecord(id, profileId, incoming, "manual");
  await store.upsertMany([record], { evenIfDeleted: true }, profileId);
  return { job: record, merged: false };
}

/**
 * Previews or imports leads from CSV for a company profile.
 * Defaults to preview (`save !== true`). Duplicates within the CSV and against
 * existing leads owned by this profile are merged without inventing fields.
 */
export async function importCompanyLeadsCsv(
  profileId: string,
  options: { csv: string; defaultSource?: string; save?: boolean },
): Promise<LeadImportResult> {
  assertCompanyProfile(profileId);
  const save = options.save === true;

  let parsed;
  try {
    parsed = parseLeadCsv(options.csv, {
      maxBytes: MAX_LEAD_CSV_BYTES,
      maxRows: MAX_LEAD_ROWS,
      defaultSource: options.defaultSource,
    });
  } catch (error) {
    if (error instanceof ContactFileError) {
      const status = /too large/i.test(error.message) ? 413 : 400;
      throw new LeadError(error.message, status);
    }
    throw error;
  }

  const existingJobs = (await store.load(profileId)).filter(
    (job) => (job.kind ?? "job") === "lead" && job.ownerProfileId === profileId,
  );
  const existingParsed = existingJobs.map(jobToParsedLead);
  const takenIds = new Set(existingJobs.map((job) => job.id));

  const items: LeadPreviewItem[] = [];
  const toInsert: JobRecord[] = [];
  const toUpdate = new Map<string, ParsedLead>();
  let newCount = 0;
  let duplicateExisting = 0;

  for (const lead of parsed.leads) {
    const matchIdx = findMatchingLeadIndex(existingParsed, lead);
    if (matchIdx !== -1) {
      const existingJob = existingJobs[matchIdx]!;
      const mergedLead: ParsedLead = { ...existingParsed[matchIdx]! };
      const mergedFields = mergeLeadFields(mergedLead, lead);
      existingParsed[matchIdx] = mergedLead;
      if (mergedFields.length > 0) toUpdate.set(existingJob.id, mergedLead);
      duplicateExisting++;
      items.push({
        ...mergedLead,
        action: "duplicate",
        existingId: existingJob.id,
        mergedFields,
      });
    } else {
      const id = companyLeadId(profileId, lead, takenIds);
      takenIds.add(id);
      const record = leadToJobRecord(id, profileId, lead, "csv");
      toInsert.push(record);
      // Track newly added leads in `existingParsed` so nothing can collide later in the loop.
      existingJobs.push(record);
      existingParsed.push({ ...lead });
      newCount++;
      items.push({
        ...lead,
        action: "new",
        mergedFields: [],
      });
    }
  }

  let added = 0;
  let merged = 0;
  if (save) {
    if (toInsert.length > 0) {
      const result = await store.upsertMany(toInsert, { evenIfDeleted: true }, profileId);
      added = result.added;
    }
    for (const [id, mergedLead] of toUpdate) {
      await store.update(
        id,
        {
          company: mergedLead.company,
          contactName: mergedLead.contactName || undefined,
          contactEmail: mergedLead.email || undefined,
          location: mergedLead.country || undefined,
          applyUrl: mergedLead.website || undefined,
          source: mergedLead.source || undefined,
          notes: mergedLead.note || undefined,
          raw: mergedLead.raw || undefined,
        },
        profileId,
      );
      merged++;
    }
  }

  return {
    dryRun: !save,
    totalRows: parsed.totalRows,
    newCount,
    duplicateInFile: parsed.duplicates,
    duplicateExisting,
    added,
    merged,
    invalidEmails: parsed.invalidEmails,
    invalidWebsites: parsed.invalidWebsites,
    skippedEmpty: parsed.skippedEmpty,
    items,
  };
}

export function isLeadOrProfileError(error: unknown): error is LeadError | ProfileError {
  return error instanceof LeadError || error instanceof ProfileError;
}
