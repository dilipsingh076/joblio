import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { database } from "../src/db.js";
import { draftJob, readDraft, writeDraft } from "../src/draft/index.js";
import { PitchError } from "../src/draft/pitch.js";
import { jobOutDir } from "../src/paths.js";
import { handleProfiles } from "../src/profiles-routes.js";
import {
  EMPTY_COMPANY_CONFIG,
  ProfileError,
  assertValidProfileId,
  companyDir,
  companyRouteRefusal,
  createCompanyProfile,
  isValidProfileId,
  listProfiles,
  readCompanyData,
  resolveProfileId,
  writeCompanyData,
} from "../src/profiles.js";
import * as store from "../src/store.js";
import type { Draft, JobRecord } from "../src/types.js";

async function withIsolatedEnv(fn: (dirs: { data: string; profile: string; out: string }) => Promise<void>) {
  const prev = {
    data: process.env.SOLO_DATA_DIR,
    profile: process.env.SOLO_PROFILE_DIR,
    out: process.env.SOLO_OUT_DIR,
  };
  const data = await mkdtemp(join(tmpdir(), "joblio-p2-data-"));
  const profile = await mkdtemp(join(tmpdir(), "joblio-p2-profile-"));
  const out = await mkdtemp(join(tmpdir(), "joblio-p2-out-"));
  process.env.SOLO_DATA_DIR = data;
  process.env.SOLO_PROFILE_DIR = profile;
  process.env.SOLO_OUT_DIR = out;
  database();
  try {
    await fn({ data, profile, out });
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
  id: "acme-dev",
  kind: "contract",
  company: "Acme",
  role: "Full Stack Contract",
  contactEmail: "lead@acme.example",
  source: "batch-a",
  status: "NEW",
  addedAt: "2026-03-01T00:00:00Z",
  ...over,
});

const sampleDraft = (subject: string, emailBody: string): Draft => ({
  subject,
  emailBody,
  coverLetter: "",
  generatedBy: "template",
  generatedAt: "2026-03-01T00:00:00Z",
});

function mockHttp(method: string, path: string, body?: unknown) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const request = Object.assign(Readable.from(chunks), {
    method,
    url: path,
    headers: { "content-type": "application/json" },
  }) as unknown as IncomingMessage;

  let status = 200;
  let payload: unknown;
  const response = {
    writeHead(code: number) {
      status = code;
      return this;
    },
    end(text?: string) {
      payload = text ? JSON.parse(text) : undefined;
      return this;
    },
  } as unknown as ServerResponse;

  const helpers = {
    sendJson(res: ServerResponse, code: number, data: unknown) {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    },
    async readJsonBody(req: IncomingMessage) {
      const bufs: Buffer[] = [];
      for await (const chunk of req) bufs.push(Buffer.from(chunk as Buffer));
      const raw = Buffer.concat(bufs).toString("utf8");
      return raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
    },
  };

  return {
    request,
    response,
    helpers,
    result: () => ({ status, payload }),
  };
}

test("profile id validation blocks path traversal and invalid formats", () => {
  for (const good of ["me", "acme", "co-1", "my_company_2", "a"]) {
    assert.equal(isValidProfileId(good), true, `expected ${good} to be valid`);
    assert.equal(assertValidProfileId(good), good);
  }
  for (const bad of [
    "",
    "..",
    "../me",
    "a/b",
    "a\\b",
    "-lead",
    "_lead",
    "Upper",
    "has space",
    "dot.name",
    "a\0b",
    "x".repeat(49),
  ]) {
    assert.equal(isValidProfileId(bad), false, `expected ${JSON.stringify(bad)} to be rejected`);
    assert.throws(() => assertValidProfileId(bad), ProfileError);
  }
});

test("jobOutDir keeps me drafts in out/<id> and isolates company drafts in out/<profileId>/<id>", async () => {
  await withIsolatedEnv(async ({ out }) => {
    assert.equal(jobOutDir("job-1"), join(out, "job-1"));
    assert.equal(jobOutDir("job-1", "me"), join(out, "job-1"));
    assert.equal(jobOutDir("job-1", "co1"), join(out, "co1", "job-1"));

    assert.throws(() => jobOutDir("job-1", "../escape"));
    assert.throws(() => jobOutDir("job-1", "co/nested"));
    assert.throws(() => jobOutDir("../escape", "me"));
    assert.throws(() => jobOutDir("a/b", "co1"));
    assert.throws(() => jobOutDir("..", "co1"));

    const job = sampleJob({ id: "shared-draft" });
    await writeDraft(job, sampleDraft("Personal subject", "Personal body"), "me");
    await writeDraft(job, sampleDraft("Company subject", "Company body"), "co1");

    assert.equal((await readDraft("shared-draft", "me"))?.subject, "Personal subject");
    assert.equal((await readDraft("shared-draft", "co1"))?.subject, "Company subject");
    assert.equal(await readDraft("only-co", "me"), undefined);
    await writeDraft(sampleJob({ id: "only-co" }), sampleDraft("Co only", "Body"), "co1");
    assert.equal(await readDraft("only-co", "me"), undefined);
    assert.equal((await readDraft("only-co", "co1"))?.subject, "Co only");
  });
});

test("company profile creation starts fields empty, writes company.json and facts.md, and validates updates", async () => {
  await withIsolatedEnv(async ({ profile }) => {
    assert.deepEqual(
      listProfiles().map((p) => p.id),
      ["me"],
    );

    const created = await createCompanyProfile({ name: "Test Studio" });
    assert.equal(created.profile.id, "test-studio");
    assert.equal(created.profile.type, "company");
    assert.deepEqual(created.company, { ...EMPTY_COMPANY_CONFIG, name: "Test Studio" });
    assert.equal(created.facts, "");

    const dir = companyDir("test-studio");
    assert.equal(dir, join(profile, "companies", "test-studio"));
    assert.ok(existsSync(join(dir, "company.json")));
    assert.ok(existsSync(join(dir, "facts.md")));

    const diskFacts = await readFile(join(dir, "facts.md"), "utf8");
    assert.equal(diskFacts, "");

    const updated = await writeCompanyData("test-studio", {
      company: {
        services: ["Web apps", "APIs"],
        tech: ["TypeScript", "React"],
        teamSize: "5",
        targetCountries: ["UK", "Germany"],
        senderName: "Sender",
        senderEmail: "sender@example.com",
        projects: [{ name: "Proj A", description: "Real project" }],
      },
      facts: "# Facts\n- Example fact\n",
    });
    assert.deepEqual(updated.company.services, ["Web apps", "APIs"]);
    assert.deepEqual(updated.company.tech, ["TypeScript", "React"]);
    assert.equal(updated.company.teamSize, "5");
    assert.deepEqual(updated.company.targetCountries, ["UK", "Germany"]);
    assert.equal(updated.company.projects.length, 1);

    const reread = await readCompanyData("test-studio");
    assert.equal(reread.company.senderEmail, "sender@example.com");
    assert.equal(reread.facts, "# Facts\n- Example fact\n");

    // Duplicate & reserved rejections.
    await assert.rejects(
      () => createCompanyProfile({ id: "test-studio", name: "Dup" }),
      (e: unknown) => e instanceof ProfileError && e.status === 409,
    );
    await assert.rejects(
      () => createCompanyProfile({ id: "me", name: "Reserved" }),
      (e: unknown) => e instanceof ProfileError && e.status === 400,
    );
    assert.throws(() => companyDir("me"), ProfileError);
    assert.throws(() => companyDir("../etc"), ProfileError);
    await assert.rejects(() => writeCompanyData("me", { facts: "nope" }), ProfileError);
    await assert.rejects(
      () => readCompanyData("missing"),
      (e: unknown) => e instanceof ProfileError && e.status === 404,
    );
  });
});

test("resolveProfileId and store reject unknown or invalid profile ids without falling back to me", async () => {
  await withIsolatedEnv(async () => {
    assert.equal(resolveProfileId(undefined), "me");
    assert.equal(resolveProfileId(null), "me");
    assert.equal(resolveProfileId(""), "me");
    assert.equal(resolveProfileId("me"), "me");

    assert.throws(
      () => resolveProfileId("does-not-exist"),
      (e: unknown) => e instanceof ProfileError && e.status === 404,
    );
    assert.throws(
      () => resolveProfileId("../me"),
      (e: unknown) => e instanceof ProfileError && e.status === 400,
    );

    const job = sampleJob();
    await assert.rejects(() => store.load("missing"), ProfileError);
    await assert.rejects(() => store.get(job.id, "missing"), ProfileError);
    await assert.rejects(() => store.query({ status: "NEW" }, "missing"), ProfileError);
    await assert.rejects(() => store.update(job.id, { status: "DRAFTED" }, "missing"), ProfileError);
    await assert.rejects(() => store.remove([job.id], {}, "missing"), ProfileError);
    await assert.rejects(() => store.removeBySource("batch-a", "missing"), ProfileError);
    await assert.rejects(() => store.upsertMany([job], {}, "missing"), ProfileError);
    await assert.rejects(() => store.load("../me"), ProfileError);
  });
});

test("removeBySource with two profiles unhides on re-ingest by same profile without unhiding manual deletes or other profile", async () => {
  await withIsolatedEnv(async () => {
    await createCompanyProfile({ id: "co1", name: "Co One" });

    const j1 = sampleJob({ id: "src-1", source: "batch-a" });
    const j2 = sampleJob({ id: "src-2", source: "batch-a" });
    const j3 = sampleJob({ id: "src-3", source: "batch-a" });
    const manual = sampleJob({ id: "manual-del", source: "batch-a" });

    await store.upsertMany([j1, j2, j3, manual], {}, "me");
    // co1 tracks j1 as SENT, leaves j2 untouched, and explicitly hides j3.
    await store.update(j1.id, { status: "SENT", sentAt: "2026-03-02T00:00:00Z" }, "co1");
    await store.remove([j3.id], { remember: true }, "co1");
    // me explicitly deletes `manual` before calling removeBySource.
    await store.remove([manual.id], { remember: true }, "me");

    assert.equal(await store.removeBySource("batch-a", "me"), 3);
    assert.equal(await store.get(j1.id, "me"), undefined);
    assert.equal(await store.get(j2.id, "me"), undefined);
    assert.equal(await store.get(j3.id, "me"), undefined);
    assert.equal(await store.get(manual.id, "me"), undefined);

    // co1 is untouched.
    assert.equal((await store.get(j1.id, "co1"))?.status, "SENT");
    assert.equal((await store.get(j2.id, "co1"))?.status, "NEW");
    assert.equal(await store.get(j3.id, "co1"), undefined);

    // Re-ingest same batch by me: j1, j2, j3 return for me; manual stays hidden; co1 stays unchanged.
    const reingested = await store.upsertMany([j1, j2, j3, manual], {}, "me");
    assert.equal(reingested.added, 3);
    assert.equal((await store.get(j1.id, "me"))?.status, "NEW");
    assert.equal((await store.get(j2.id, "me"))?.status, "NEW");
    assert.equal((await store.get(j3.id, "me"))?.status, "NEW");
    assert.equal(await store.get(manual.id, "me"), undefined);

    // co1 still keeps its SENT status on j1 and still hides j3.
    assert.equal((await store.get(j1.id, "co1"))?.status, "SENT");
    assert.equal(await store.get(j3.id, "co1"), undefined);
  });
});

test("re-ingest under a different source does not unhide jobs removed by removeBySource", async () => {
  await withIsolatedEnv(async () => {
    await createCompanyProfile({ id: "co1", name: "Co One" });
    const j1 = sampleJob({ id: "batch-job", source: "batch-a" });
    await store.upsertMany([j1], {}, "me");
    await store.removeBySource("batch-a", "me");

    const fromOther = await store.upsertMany([{ ...j1, source: "hn" }], {}, "me");
    assert.equal(fromOther.added, 0);
    assert.equal(await store.get(j1.id, "me"), undefined);
  });
});

test("companyRouteRefusal blocks disallowed send routes, scheduler, linkedin, and candidate routes", () => {
  const refused: Array<[string, string]> = [
    ["POST", "/api/jobs/abc/test-send"],
    ["POST", "/api/jobs/abc/whatsapp"],
    ["POST", "/api/jobs/abc/followup/send"],
    ["POST", "/api/jobs/abc/cover"],
    ["GET", "/api/jobs/abc/form-answers"],
    ["POST", "/api/jobs/abc/form-answers"],
    ["POST", "/api/send/preflight"],
    ["GET", "/api/outreach"],
    ["POST", "/api/outreach/send"],
    ["POST", "/api/outreach/test"],
    ["GET", "/api/followups"],
    ["POST", "/api/followups/send"],
    ["POST", "/api/reply/draft"],
    ["GET", "/api/autopilot"],
    ["POST", "/api/autopilot/trigger"],
    ["GET", "/api/autofetch"],
    ["POST", "/api/autofetch/trigger"],
    ["GET", "/api/linkedin/status"],
    ["POST", "/api/linkedin/invite"],
    ["GET", "/api/cv"],
    ["GET", "/api/resumes"],
    ["GET", "/api/sender"],
    ["GET", "/api/answers"],
    ["GET", "/api/preferences"],
    ["GET", "/api/templates"],
    ["POST", "/api/sources/alerts"],
    ["POST", "/api/sources/import"],
  ];
  for (const [method, path] of refused) {
    assert.ok(companyRouteRefusal(method, path), `expected ${method} ${path} to be refused for company`);
  }

  const allowed: Array<[string, string]> = [
    ["GET", "/api/profiles"],
    ["GET", "/api/jobs"],
    ["POST", "/api/jobs"],
    ["GET", "/api/jobs/abc"],
    ["PATCH", "/api/jobs/abc"],
    ["DELETE", "/api/jobs/abc"],
    ["POST", "/api/jobs/abc/draft"],
    ["PUT", "/api/jobs/abc/draft"],
    ["POST", "/api/jobs/abc/send"],
    ["POST", "/api/send"],
    ["POST", "/api/inbox/scan"],
    ["POST", "/api/jobs/abc/status"],
    ["POST", "/api/jobs/abc/pipeline"],
    ["GET", "/api/stats"],
    ["GET", "/api/insights"],
    ["POST", "/api/ingest"],
    ["GET", "/api/health"],
    ["GET", "/api/batches"],
    ["POST", "/api/draft"],
    ["GET", "/api/batches/123"],
    ["GET", "/api/batches/123/stream"],
  ];
  for (const [method, path] of allowed) {
    assert.equal(companyRouteRefusal(method, path), undefined, `expected ${method} ${path} to be allowed for company`);
  }
});

test("draftJob refuses company profiles before touching the personal CV", async () => {
  await withIsolatedEnv(async () => {
    await createCompanyProfile({ id: "co1", name: "Co One" });
    await assert.rejects(
      () => draftJob(sampleJob(), { profileId: "co1" }),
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

test("handleProfiles supports list, create, get, update, and error statuses", async () => {
  await withIsolatedEnv(async () => {
    const listCall = mockHttp("GET", "/api/profiles");
    assert.equal(
      await handleProfiles(new URL("http://127.0.0.1/api/profiles"), "GET", listCall.request, listCall.response, listCall.helpers),
      true,
    );
    assert.equal(listCall.result().status, 200);
    assert.equal((listCall.result().payload as { profiles: unknown[] }).profiles.length, 1);

    const createCall = mockHttp("POST", "/api/profiles", { name: "Demo Co" });
    assert.equal(
      await handleProfiles(new URL("http://127.0.0.1/api/profiles"), "POST", createCall.request, createCall.response, createCall.helpers),
      true,
    );
    assert.equal(createCall.result().status, 201);

    const updateCall = mockHttp("PUT", "/api/profiles/demo-co", {
      company: { teamSize: "4", tech: ["Node.js"] },
      facts: "Updated facts",
    });
    assert.equal(
      await handleProfiles(
        new URL("http://127.0.0.1/api/profiles/demo-co"),
        "PUT",
        updateCall.request,
        updateCall.response,
        updateCall.helpers,
      ),
      true,
    );
    assert.equal(updateCall.result().status, 200);
    assert.equal((updateCall.result().payload as { facts: string }).facts, "Updated facts");

    const badIdCall = mockHttp("GET", "/api/profiles/..%2Fsecret");
    assert.equal(
      await handleProfiles(
        new URL("http://127.0.0.1/api/profiles/..%2Fsecret"),
        "GET",
        badIdCall.request,
        badIdCall.response,
        badIdCall.helpers,
      ),
      true,
    );
    assert.equal(badIdCall.result().status, 400);

    const missingCall = mockHttp("GET", "/api/profiles/no-such-co");
    assert.equal(
      await handleProfiles(
        new URL("http://127.0.0.1/api/profiles/no-such-co"),
        "GET",
        missingCall.request,
        missingCall.response,
        missingCall.helpers,
      ),
      true,
    );
    assert.equal(missingCall.result().status, 404);

    const meEditCall = mockHttp("PUT", "/api/profiles/me", { facts: "no" });
    assert.equal(
      await handleProfiles(
        new URL("http://127.0.0.1/api/profiles/me"),
        "PUT",
        meEditCall.request,
        meEditCall.response,
        meEditCall.helpers,
      ),
      true,
    );
    assert.equal(meEditCall.result().status, 400);
  });
});
