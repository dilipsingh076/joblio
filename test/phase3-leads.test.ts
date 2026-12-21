import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { matchCompanyLead } from "../shared/company-match.js";
import { database } from "../src/db.js";
import { draftJob } from "../src/draft/index.js";
import { PitchError } from "../src/draft/pitch.js";
import { insights } from "../src/insights.js";
import {
  LeadError,
  MAX_LEAD_CSV_BYTES,
  addCompanyLead,
  importCompanyLeadsCsv,
} from "../src/leads.js";
import { ContactFileError, parseLeadCsv } from "../src/outreach/contacts.js";
import { ProfileError, companyRouteRefusal, createCompanyProfile } from "../src/profiles.js";
import * as store from "../src/store.js";
import { inferJobKind, jobLabel, type JobRecord } from "../src/types.js";

async function withIsolatedEnv(fn: () => Promise<void>) {
  const prev = {
    data: process.env.SOLO_DATA_DIR,
    profile: process.env.SOLO_PROFILE_DIR,
    out: process.env.SOLO_OUT_DIR,
  };
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-p3-data-"));
  process.env.SOLO_PROFILE_DIR = await mkdtemp(join(tmpdir(), "joblio-p3-profile-"));
  process.env.SOLO_OUT_DIR = await mkdtemp(join(tmpdir(), "joblio-p3-out-"));
  database();
  try {
    await fn();
  } finally {
    if (prev.data === undefined) delete process.env.SOLO_DATA_DIR;
    else process.env.SOLO_DATA_DIR = prev.data;
    if (prev.profile === undefined) delete process.env.SOLO_PROFILE_DIR;
    else process.env.SOLO_PROFILE_DIR = prev.profile;
    if (prev.out === undefined) delete process.env.SOLO_OUT_DIR;
    else process.env.SOLO_OUT_DIR = prev.out;
  }
}

const sampleJob = (over: Partial<JobRecord> = {}): JobRecord => ({
  id: "acme-eng",
  company: "Acme",
  role: "Full Stack Engineer",
  contactEmail: "jobs@acme.com",
  source: "hn",
  status: "NEW",
  addedAt: "2026-03-01T00:00:00Z",
  ...over,
});

test("inferJobKind marks contract and freelance posts without false positives on negations or smart contracts", () => {
  assert.equal(inferJobKind({ role: "Senior React Developer (Contract)" }), "contract");
  assert.equal(inferJobKind({ role: "Freelance Python Engineer" }), "contract");
  assert.equal(inferJobKind({ role: "Backend Engineer", notes: "contract; remote" }), "contract");
  assert.equal(
    inferJobKind({ role: "Web Developer", text: "Looking for a contractor for a 6-month engagement." }),
    "contract",
  );

  assert.equal(inferJobKind({ role: "Full Stack Engineer", text: "Full-time, equity, benefits." }), "job");
  assert.equal(
    inferJobKind({ role: "Senior Engineer", text: "Full-time employee only, no contractors." }),
    "job",
  );
  assert.equal(
    inferJobKind({ role: "Backend Developer", text: "Not a contract role; permanent position." }),
    "job",
  );
  assert.equal(
    inferJobKind({ role: "Smart Contract Engineer", text: "Auditing Solidity smart contracts." }),
    "job",
  );
});

test("jobLabel handles leads with an empty role cleanly", () => {
  assert.equal(jobLabel({ company: "Acme", role: "Engineer" }), "Acme / Engineer");
  assert.equal(jobLabel({ company: "Acme", role: "" }), "Acme");
  assert.equal(jobLabel({ company: "", role: "Engineer" }), "Engineer");
  assert.equal(jobLabel({ company: "", role: "" }), "Untitled");
});

test("store isolates kind and ownerProfileId across me and company profiles", async () => {
  await withIsolatedEnv(async () => {
    await createCompanyProfile({ id: "co1", name: "Co One" });
    await createCompanyProfile({ id: "co2", name: "Co Two" });

    const plainJob = sampleJob({ id: "plain-job", kind: "job" });
    const sharedContract = sampleJob({ id: "shared-contract", kind: "contract", role: "React Contract" });
    const co1Project = sampleJob({
      id: "lead-co1-proj",
      kind: "project",
      ownerProfileId: "co1",
      role: "Website rebuild",
    });

    await store.upsertMany([plainJob, sharedContract], {}, "me");
    await store.upsertMany([co1Project], {}, "co1");
    const addedLead = await addCompanyLead("co1", {
      company: "Private Client",
      email: "owner@private-client.com",
      source: "referral",
    });

    // me sees plainJob and sharedContract, never co1's lead or project.
    assert.deepEqual(
      (await store.load("me")).map((j) => j.id),
      ["plain-job", "shared-contract"],
    );
    assert.equal(await store.get(addedLead.job.id, "me"), undefined);
    assert.equal(await store.get(co1Project.id, "me"), undefined);
    assert.deepEqual(
      (await store.query({ status: "NEW" }, "me")).map((j) => j.id),
      ["plain-job", "shared-contract"],
    );

    // co1 sees sharedContract, co1Project, and its own lead — plus plainJob.
    assert.deepEqual(
      (await store.load("co1")).map((j) => j.id),
      ["plain-job", "shared-contract", "lead-co1-proj", addedLead.job.id],
    );
    assert.ok(await store.get(plainJob.id, "co1"));

    // co2 sees the shared posts — never co1's private lead/project but does see shared posts.
    assert.deepEqual(
      (await store.load("co2")).map((j) => j.id),
      ["plain-job", "shared-contract"],
    );
    assert.equal(await store.get(addedLead.job.id, "co2"), undefined);

    // me cannot mutate, hide, delete, or overwrite co1's owned lead.
    await assert.rejects(() => store.update(addedLead.job.id, { status: "SENT" }, "me"));
    assert.equal(await store.remove([addedLead.job.id], {}, "me"), 0);
    assert.equal(await store.removeBySource("referral", "me"), 0);
    assert.ok(await store.get(addedLead.job.id, "co1"));

    // upsertMany as me rejects foreign ownerProfileId and skips colliding id.
    await assert.rejects(
      () => store.upsertMany([{ ...addedLead.job, status: "SENT" }], {}, "me"),
      (e: unknown) => e instanceof ProfileError && e.status === 403,
    );
    const colliding = await store.upsertMany(
      [{ id: addedLead.job.id, company: "Clobber", role: "Evil", status: "NEW", addedAt: "2026-03-02T00:00:00Z" }],
      { evenIfDeleted: true },
      "me",
    );
    assert.equal(colliding.added, 0);
    assert.equal(colliding.updated, 0);
    assert.equal((await store.get(addedLead.job.id, "co1"))?.company, "Private Client");

    // update cannot reassign ownership.
    const patched = await store.update(
      addedLead.job.id,
      { notes: "follow up", ownerProfileId: "me" },
      "co1",
    );
    assert.equal(patched.ownerProfileId, "co1");
    assert.equal(await store.get(addedLead.job.id, "me"), undefined);
  });
});

test("manual add leaves missing fields empty, validates inputs, refuses me, and merges duplicates", async () => {
  await withIsolatedEnv(async () => {
    await createCompanyProfile({ id: "co1", name: "Co One" });

    // Refused for person profile `me`.
    await assert.rejects(
      () => addCompanyLead("me", { company: "Nope" }),
      (e: unknown) => e instanceof LeadError && e.status === 400,
    );

    // Must provide at least one identifier.
    await assert.rejects(
      () => addCompanyLead("co1", { country: "UK", note: "nothing else" }),
      (e: unknown) => e instanceof LeadError && e.status === 400,
    );

    // Invalid email / unsafe URL refused.
    await assert.rejects(
      () => addCompanyLead("co1", { company: "Bad", email: "not-an-email" }),
      (e: unknown) => e instanceof LeadError && e.status === 400,
    );
    await assert.rejects(
      () => addCompanyLead("co1", { company: "Bad", website: "javascript:alert(1)" }),
      (e: unknown) => e instanceof LeadError && e.status === 400,
    );

    // Minimal lead leaves missing fields empty/undefined.
    const first = await addCompanyLead("co1", { company: "Minimal Co" });
    assert.equal(first.merged, false);
    assert.equal(first.job.company, "Minimal Co");
    assert.equal(first.job.role, "");
    assert.equal(first.job.contactEmail, undefined);
    assert.equal(first.job.contactName, undefined);
    assert.equal(first.job.location, undefined);
    assert.equal(first.job.applyUrl, undefined);
    assert.equal(first.job.notes, undefined);
    assert.equal(first.job.kind, "lead");
    assert.equal(first.job.ownerProfileId, "co1");

    // Duplicate lead with email fills missing fields without overwriting existing company name.
    const merged = await addCompanyLead("co1", {
      company: "minimal co",
      email: "HELLO@Minimal.co.uk",
      contactName: "Dana",
      country: "UK",
      website: "minimal.example",
      note: "Asked about a web app",
    });
    assert.equal(merged.merged, true);
    assert.equal(merged.job.id, first.job.id);
    assert.equal(merged.job.company, "Minimal Co");
    assert.equal(merged.job.contactEmail, "hello@minimal.co.uk");
    assert.equal(merged.job.contactName, "Dana");
    assert.equal(merged.job.location, "UK");
    assert.equal(merged.job.applyUrl, "https://minimal.example/");
    assert.equal(merged.job.notes, "Asked about a web app");
  });
});

test("parseLeadCsv handles quoted fields, commas, escaped quotes, newlines, validation, and limits", () => {
  const csv = [
    "company,contact,email,country,website,source,note",
    '"Acme, Inc.","Jane ""JJ"" Doe",jane@acme.com,UK,https://acme.example,conf,"Line 1\nLine 2, with comma"',
    "Acme,Bob,bob@acme.com,US,,,Second contact at same company",
    "No Email Co,,,,,directory,",
    "Bad Fields,Sam,not-an-email,DE,javascript:alert(1),list,Keep row with blanks",
    ",,,DE,,,Only country and note",
  ].join("\n");

  const parsed = parseLeadCsv(csv);
  assert.equal(parsed.totalRows, 5);
  assert.equal(parsed.skippedEmpty, 1);
  assert.equal(parsed.duplicates, 0);
  assert.equal(parsed.leads.length, 4);

  assert.equal(parsed.leads[0]!.company, "Acme, Inc.");
  assert.equal(parsed.leads[0]!.contactName, 'Jane "JJ" Doe');
  assert.equal(parsed.leads[0]!.note, "Line 1\nLine 2, with comma");

  // Two different emails at the same company stay separate.
  assert.equal(parsed.leads[1]!.email, "bob@acme.com");

  // Missing fields stay empty.
  assert.equal(parsed.leads[2]!.email, "");
  assert.equal(parsed.leads[2]!.contactName, "");
  assert.equal(parsed.leads[2]!.note, "");

  // Invalid email / unsafe website left empty and reported.
  assert.equal(parsed.leads[3]!.email, "");
  assert.equal(parsed.leads[3]!.website, "");
  assert.equal(parsed.invalidEmails.length, 1);
  assert.equal(parsed.invalidWebsites.length, 1);

  // Size limit, unclosed quotes, and unrecognized headers throw ContactFileError.
  assert.throws(
    () => parseLeadCsv("company,email\nA,a@a.com", { maxBytes: 10 }),
    ContactFileError,
  );
  assert.throws(
    () => parseLeadCsv('company,note\nAcme,"unclosed note'),
    ContactFileError,
  );
  assert.throws(
    () => parseLeadCsv("foo,bar\n1,2"),
    ContactFileError,
  );
});

test("20-lead CSV import previews without saving, merges duplicates, and leaves me unchanged", async () => {
  await withIsolatedEnv(async () => {
    await createCompanyProfile({ id: "co1", name: "Co One" });

    // Seed person profile `me` and snapshot its lists and insights.
    await store.upsertMany(
      [
        sampleJob({ id: "me-job-1", company: "MeCorp", role: "Frontend Engineer", status: "SENT", sentAt: "2026-03-01T00:00:00Z" }),
        sampleJob({ id: "me-job-2", company: "OtherCorp", role: "Node Developer", kind: "contract" }),
      ],
      {},
      "me",
    );
    const meBefore = await store.load("me");
    const meInsightsBefore = insights(meBefore, new Map());

    // Pre-existing company leads to test existing-lead merge.
    await addCompanyLead("co1", {
      company: "Existing Alpha",
      email: "alpha@existing.com",
      note: "Initial call",
    });
    await addCompanyLead("co1", {
      company: "Existing Beta",
      email: "beta@existing.com",
    });

    const rows: string[] = ["company,contact,email,country,website,source,note"];
    // 15 unique leads.
    for (let i = 1; i <= 15; i++) {
      if (i === 1) {
        rows.push(`"Lead, Co 1",Contact 1,lead1@example.com,UK,https://lead1.example,csv,"Needs React\nand Node.js"`);
      } else if (i === 2) {
        rows.push(`Lead Co 2,,lead2@example.com,,,,`);
      } else {
        rows.push(`Lead Co ${i},Contact ${i},lead${i}@example.com,Germany,https://lead${i}.example,csv,Note ${i}`);
      }
    }
    // 3 in-CSV duplicates (case-insensitive email match; fills missing fields / appends note).
    rows.push(`Lead Co 1,Contact 1,LEAD1@example.com,UK,,csv,Follow-up note`);
    rows.push(`Lead Co 2,Filled Contact,LEAD2@example.com,France,https://lead2.example,csv,Filled from dup`);
    rows.push(`Lead Co 3,Contact 3,lead3@example.com,Germany,,csv,Extra note 3`);
    // 2 duplicates matching existing DB leads.
    rows.push(`Existing Alpha,Alex,ALPHA@existing.com,Canada,https://alpha.example,csv,Conference follow-up`);
    rows.push(`Existing Beta,Bea,beta@existing.com,UK,https://beta.example,csv,Second touch`);

    const csv = rows.join("\n");

    // Preview first — nothing persisted.
    const preview = await importCompanyLeadsCsv("co1", { csv, save: false });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.totalRows, 20);
    assert.equal(preview.newCount, 15);
    assert.equal(preview.duplicateInFile, 3);
    assert.equal(preview.duplicateExisting, 2);
    assert.equal(preview.added, 0);
    assert.equal(preview.merged, 0);
    assert.equal((await store.load("co1")).filter((j) => j.kind === "lead").length, 2);

    // Save after preview.
    const saved = await importCompanyLeadsCsv("co1", { csv, save: true });
    assert.equal(saved.dryRun, false);
    assert.equal(saved.totalRows, 20);
    assert.equal(saved.added, 15);
    assert.equal(saved.merged, 2);

    const co1Leads = (await store.load("co1")).filter((j) => j.kind === "lead");
    assert.equal(co1Leads.length, 17); // 2 existing + 15 unique new

    const lead1 = co1Leads.find((j) => j.contactEmail === "lead1@example.com")!;
    assert.equal(lead1.company, "Lead, Co 1");
    assert.equal(lead1.notes, "Needs React\nand Node.js\nFollow-up note");

    const lead2 = co1Leads.find((j) => j.contactEmail === "lead2@example.com")!;
    assert.equal(lead2.contactName, "Filled Contact");
    assert.equal(lead2.location, "France");
    assert.equal(lead2.applyUrl, "https://lead2.example/");

    const existingAlpha = co1Leads.find((j) => j.contactEmail === "alpha@existing.com")!;
    assert.equal(existingAlpha.contactName, "Alex");
    assert.equal(existingAlpha.notes, "Initial call\nConference follow-up");

    // Person profile `me` is completely untouched.
    const meAfter = await store.load("me");
    assert.deepEqual(meAfter, meBefore);
    assert.deepEqual(insights(meAfter, new Map()), meInsightsBefore);

    // Oversized CSV returns 413.
    const oversized = `company,email\n${"A".repeat(MAX_LEAD_CSV_BYTES + 10)},a@example.com`;
    await assert.rejects(
      () => importCompanyLeadsCsv("co1", { csv: oversized, save: false }),
      (e: unknown) => e instanceof LeadError && e.status === 413,
    );

    // Company batch send (`POST /api/send`) and single-lead sending are allowed; preflight stays refused.
    // Drafting fails naming missing required company fields.
    assert.equal(companyRouteRefusal("POST", "/api/send"), undefined);
    assert.ok(companyRouteRefusal("POST", "/api/send/preflight"));
    assert.equal(companyRouteRefusal("POST", "/api/jobs/lead-co1-lead-co-1/send"), undefined);
    await assert.rejects(
      () => draftJob(lead1, { profileId: "co1" }),
      (err: unknown) => {
        assert.ok(err instanceof PitchError);
        assert.equal(err.status, 400);
        assert.deepEqual(err.missing, ["sender email", "services"]);
        assert.match(err.message, /sender email/);
        assert.match(err.message, /services/);
        return true;
      },
    );
  });
});

test("matchCompanyLead uses only company.json and facts.md, returns undefined when empty, and ignores candidate rules", () => {
  const lead = {
    role: "Senior US-only On-Site Contractor",
    notes: "Must be US citizen, no visa sponsorship, fluent German required. Need React and Node.js.",
  };

  // Empty company profile -> no score.
  assert.equal(matchCompanyLead(lead, {}, ""), undefined);
  assert.equal(matchCompanyLead(lead, { services: [], tech: [], projects: [] }, "   "), undefined);

  // Bare lead with no text -> no score even when company profile is filled.
  assert.equal(
    matchCompanyLead({}, { tech: ["React", "Node.js"], services: ["Web apps"] }, "Facts"),
    undefined,
  );

  // Candidate rules (US-only, visa, on-site, German, seniority) do not apply.
  const match = matchCompanyLead(lead, { tech: ["React", "Node.js"] }, "");
  assert.ok(match);
  assert.equal(match.score, 90);
  assert.deepEqual(match.matched.sort(), ["Node.js", "React"]);
  assert.deepEqual(match.missing, []);
  assert.deepEqual(match.blockers, []);
  assert.equal(match.likelyMismatch, false);

  // Services extracted from facts.md work even when company.json services is empty.
  const serviceMatch = matchCompanyLead(
    { notes: "Looking for an agency for custom web dashboards and API integration." },
    {},
    "## Services\n- Custom web dashboards\n- API integration\n",
  );
  assert.ok(serviceMatch);
  assert.equal(serviceMatch.serviceMatches.length, 2);
  assert.ok(serviceMatch.score >= 70);

  // Non-matching tech scores honestly low.
  const mismatch = matchCompanyLead(
    { notes: "Need Swift and Kotlin mobile development." },
    { tech: ["React", "Node.js"] },
    "",
  );
  assert.ok(mismatch);
  assert.equal(mismatch.score, 0);
  assert.deepEqual(mismatch.missing.sort(), ["Kotlin", "Swift"]);
});
