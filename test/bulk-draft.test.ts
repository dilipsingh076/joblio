import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  BatchError,
  MAX_DRAFT_BATCH_SIZE,
  batchOwner,
  canAccessBatch,
  cancel,
  getBatchForProfile,
  listBatches,
  startDraftBatch,
  summarize,
  type Batch,
} from "../src/batch.js";
import { readDraft, writeDraft } from "../src/draft/index.js";
import { OPT_OUT_LINE, draftCompanyPitch } from "../src/draft/pitch.js";
import {
  companyRouteRefusal,
  createCompanyProfile,
  readCompanyData,
  type CompanyConfig,
} from "../src/profiles.js";
import * as store from "../src/store.js";
import type { JobRecord } from "../src/types.js";

const NO_OLLAMA = async () => {
  throw new Error("Ollama must not be called in tests");
};

const COMPANY_CONFIG: CompanyConfig = {
  name: "BridgeWorks",
  website: "https://bridgeworks.example",
  senderEmail: "hello@bridgeworks.example",
  mailboxId: "2",
  address: "10 Main St",
  services: ["Web application development", "API integration"],
  industries: ["SaaS"],
  tech: ["React", "TypeScript", "Node.js"],
  teamSize: "10 engineers",
  projects: [
    {
      name: "OrderFlow",
      description: "B2B order portal with API webhooks.",
      tech: "React, Node.js",
    },
  ],
  targetCountries: ["United States"],
};

async function setupIsolatedEnv(prefix: string): Promise<{
  dataDir: string;
  profileDir: string;
  outDir: string;
  restore: () => void;
}> {
  const prevData = process.env.SOLO_DATA_DIR;
  const prevProfile = process.env.SOLO_PROFILE_DIR;
  const prevOut = process.env.SOLO_OUT_DIR;
  const dataDir = await mkdtemp(join(tmpdir(), `${prefix}-data-`));
  const profileDir = await mkdtemp(join(tmpdir(), `${prefix}-profile-`));
  const outDir = await mkdtemp(join(tmpdir(), `${prefix}-out-`));
  process.env.SOLO_DATA_DIR = dataDir;
  process.env.SOLO_PROFILE_DIR = profileDir;
  process.env.SOLO_OUT_DIR = outDir;
  return {
    dataDir,
    profileDir,
    outDir,
    restore: () => {
      if (prevData === undefined) delete process.env.SOLO_DATA_DIR;
      else process.env.SOLO_DATA_DIR = prevData;
      if (prevProfile === undefined) delete process.env.SOLO_PROFILE_DIR;
      else process.env.SOLO_PROFILE_DIR = prevProfile;
      if (prevOut === undefined) delete process.env.SOLO_OUT_DIR;
      else process.env.SOLO_OUT_DIR = prevOut;
    },
  };
}

async function waitForBatchDone(id: string, profileId: string): Promise<Batch> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const found =
      getBatchForProfile(id, profileId) ??
      (await listBatches(profileId)).find((b) => b.id === id);
    if (found && found.status !== "running") return found;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for batch ${id}`);
}

test("companyRouteRefusal allows drafting and company send batches while keeping other company send paths refused", () => {
  const allowed: Array<[string, string]> = [
    ["POST", "/api/draft"],
    ["POST", "/api/draft/"],
    ["POST", "/api/send"],
    ["GET", "/api/batches"],
    ["GET", "/api/batches/"],
    ["GET", "/api/batches/abc-123"],
    ["GET", "/api/batches/abc-123/stream"],
    ["POST", "/api/batches/abc-123/cancel"],
    ["POST", "/api/jobs/job-1/draft"],
    ["PUT", "/api/jobs/job-1/draft"],
  ];
  for (const [method, route] of allowed) {
    assert.equal(companyRouteRefusal(method, route), undefined, `expected ${method} ${route} to be allowed`);
  }

  const refused: Array<[string, string]> = [
    ["POST", "/api/send/preflight"],
    ["GET", "/api/followups"],
    ["POST", "/api/followups/send"],
    ["POST", "/api/outreach/preview"],
    ["POST", "/api/outreach/test"],
    ["POST", "/api/outreach/send"],
    ["GET", "/api/autopilot"],
    ["POST", "/api/autopilot/trigger"],
    ["POST", "/api/autopilot/config"],
    ["POST", "/api/jobs/job-1/test-send"],
    ["POST", "/api/jobs/job-1/whatsapp"],
    ["POST", "/api/jobs/job-1/followup/send"],
    ["POST", "/api/batches/abc-123/send"],
    ["DELETE", "/api/batches/abc-123"],
    ["POST", "/api/batches/abc-123"],
  ];
  for (const [method, route] of refused) {
    assert.ok(companyRouteRefusal(method, route), `expected ${method} ${route} to be refused`);
  }
});

test("startDraftBatch enforces the 50-job limit for both personal and company profiles", async () => {
  const env = await setupIsolatedEnv("joblio-bulk-limit");
  try {
    await createCompanyProfile({
      id: "co-limit",
      name: COMPANY_CONFIG.name,
      company: COMPANY_CONFIG as unknown as Record<string, unknown>,
      facts: "",
    });
    const tooMany = Array.from({ length: MAX_DRAFT_BATCH_SIZE + 1 }, (_, i) => `job-${i}`);

    await assert.rejects(
      () => startDraftBatch({ jobIds: tooMany, profileId: "me" }),
      (error: unknown) => error instanceof BatchError && /at most 50/i.test(error.message),
    );
    await assert.rejects(
      () => startDraftBatch({ jobIds: tooMany, profileId: "co-limit" }),
      (error: unknown) => error instanceof BatchError && /at most 50/i.test(error.message),
    );
  } finally {
    env.restore();
  }
});

test("company bulk draft refuses when required company fields are missing", async () => {
  const env = await setupIsolatedEnv("joblio-bulk-missing");
  try {
    await createCompanyProfile({
      id: "co-empty",
      name: "Incomplete Co",
      company: { name: "Incomplete Co", senderEmail: "", services: [] },
      facts: "",
    });
    await assert.rejects(
      () => startDraftBatch({ jobIds: ["any-job"], profileId: "co-empty" }),
      (error: unknown) => error instanceof BatchError && /missing required company profile fields/i.test(error.message),
    );
  } finally {
    env.restore();
  }
});

test("company bulk draft runs sequentially, isolates profile/out/status, skips existing unless force, records failures, and isolates batch access", async () => {
  const env = await setupIsolatedEnv("joblio-bulk-company");
  try {
    await createCompanyProfile({
      id: "co1",
      name: COMPANY_CONFIG.name,
      company: COMPANY_CONFIG as unknown as Record<string, unknown>,
      facts: "",
    });
    await createCompanyProfile({
      id: "co2",
      name: "Other Co",
      company: { ...COMPANY_CONFIG, name: "Other Co", senderEmail: "hi@other.example" } as unknown as Record<string, unknown>,
      facts: "",
    });

    const jobs: JobRecord[] = [
      {
        id: "shared-a",
        kind: "contract",
        company: "Acme",
        role: "React Engineer",
        raw: "We are building a React customer portal.",
        contactEmail: "a@acme.example",
        status: "NEW",
        addedAt: "2026-04-01T00:00:00Z",
      },
      {
        id: "shared-b",
        kind: "contract",
        company: "Globex",
        role: "Node API Engineer",
        raw: "Looking for API integration with webhooks.",
        contactEmail: "b@globex.example",
        status: "NEW",
        addedAt: "2026-04-01T00:00:00Z",
      },
      {
        id: "shared-fail",
        kind: "contract",
        company: "FailCorp",
        role: "Broken Lead",
        contactEmail: "c@fail.example",
        status: "NEW",
        addedAt: "2026-04-01T00:00:00Z",
      },
    ];
    await store.upsertMany(jobs, {}, "me");
    await store.upsertMany(
      [
        {
          id: "co2-private",
          kind: "lead",
          ownerProfileId: "co2",
          company: "Secret Co2 Lead",
          role: "Private",
          status: "NEW",
          addedAt: "2026-04-01T00:00:00Z",
        },
      ],
      {},
      "co2",
    );

    // Pre-draft shared-b for co1 so non-force run skips it.
    const co1Data = await readCompanyData("co1");
    const preDraft = await draftCompanyPitch(jobs[1]!, co1Data.company, co1Data.facts, {
      chatJson: NO_OLLAMA,
    });
    await writeDraft(jobs[1]!, preDraft, "co1");

    let activeCount = 0;
    let maxConcurrent = 0;
    const calledIds: string[] = [];

    const started = await startDraftBatch({
      jobIds: ["shared-a", "shared-b", "shared-fail", "co2-private"],
      profileId: "co1",
      force: false,
      draftRunner: async (job, options) => {
        assert.equal(options.profileId, "co1");
        assert.equal(options.fields, undefined);
        activeCount++;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        calledIds.push(job.id);
        await new Promise((resolve) => setTimeout(resolve, 20));
        try {
          if (job.id === "shared-fail") {
            throw new Error("Simulated pitch error");
          }
          const { company, facts } = await readCompanyData("co1");
          const draft = await draftCompanyPitch(job, company, facts, { chatJson: NO_OLLAMA });
          await writeDraft(job, draft, "co1");
          return { draft, cached: false, attempts: [] };
        } finally {
          activeCount--;
        }
      },
    });

    // Ownership checks while running.
    assert.equal(started.profileId, "co1");
    assert.equal(batchOwner(started), "co1");
    assert.equal(canAccessBatch(started, "co1"), true);
    assert.equal(canAccessBatch(started, "co2"), false);
    assert.equal(canAccessBatch(started, "me"), false);
    assert.equal(canAccessBatch({ profileId: "co1", kind: "send" }, "co1"), true);
    assert.equal(canAccessBatch({ profileId: "co1", kind: "send" }, "co2"), false);
    assert.equal(canAccessBatch({ profileId: "co1", kind: "send" }, "me"), false);
    assert.equal(canAccessBatch({ profileId: "me", kind: "send" }, "co1"), false);

    assert.ok(getBatchForProfile(started.id, "co1"));
    assert.equal(getBatchForProfile(started.id, "co2"), undefined);
    assert.equal(getBatchForProfile(started.id, "me"), undefined);
    assert.equal(cancel(started.id, "co2"), false);
    assert.equal(cancel(started.id, "me"), false);
    assert.equal((await listBatches("co2")).length, 0);
    assert.equal((await listBatches("me")).length, 0);
    assert.equal((await listBatches("co1")).length, 1);

    const finished = await waitForBatchDone(started.id, "co1");
    const summary = summarize(finished);

    assert.equal(finished.status, "done");
    assert.equal(maxConcurrent, 1, "drafts must run one after another");
    // shared-b was pre-drafted (skipped), co2-private is invisible to co1 (ignored).
    assert.deepEqual(calledIds, ["shared-a", "shared-fail"]);
    assert.equal(summary.sent, 1);
    assert.equal(summary.skipped, 1);
    assert.equal(summary.failed, 1);

    const failedItem = finished.items.find((item) => item.jobId === "shared-fail");
    assert.equal(failedItem?.status, "failed");
    assert.equal(failedItem?.detail, "Simulated pitch error");

    const skippedItem = finished.items.find((item) => item.jobId === "shared-b");
    assert.equal(skippedItem?.status, "skipped");
    assert.match(skippedItem?.detail ?? "", /already drafted/i);

    // Draft written strictly under out/co1/, never under out/ root.
    assert.equal(existsSync(join(env.outDir, "co1", "shared-a", "draft.json")), true);
    assert.equal(existsSync(join(env.outDir, "shared-a", "draft.json")), false);
    assert.equal(await readDraft("shared-a", "me"), undefined);
    assert.ok((await readDraft("shared-a", "co1"))?.emailBody.includes(OPT_OUT_LINE));

    // Status updated ONLY for co1; me and co2 stay NEW.
    assert.equal((await store.get("shared-a", "co1"))?.status, "DRAFTED");
    assert.equal((await store.get("shared-a", "me"))?.status, "NEW");
    assert.equal((await store.get("shared-a", "co2"))?.status, "NEW");
    assert.equal((await store.get("shared-fail", "co1"))?.status, "NEW");

    // Re-run shared-b with force: true -> redrafts instead of skipping.
    const redraftBatch = await startDraftBatch({
      jobIds: ["shared-b"],
      profileId: "co1",
      force: true,
      draftRunner: async (job) => {
        const { company, facts } = await readCompanyData("co1");
        const draft = await draftCompanyPitch(job, company, facts, { chatJson: NO_OLLAMA });
        await writeDraft(job, draft, "co1");
        return { draft, cached: false, attempts: [] };
      },
    });
    const redraftDone = await waitForBatchDone(redraftBatch.id, "co1");
    assert.equal(summarize(redraftDone).sent, 1);
    assert.equal(summarize(redraftDone).skipped, 0);
  } finally {
    env.restore();
  }
});

test("cancelling a company bulk draft stops before the next job and marks remaining items skipped", async () => {
  const env = await setupIsolatedEnv("joblio-bulk-cancel");
  try {
    await createCompanyProfile({
      id: "co-cancel",
      name: COMPANY_CONFIG.name,
      company: COMPANY_CONFIG as unknown as Record<string, unknown>,
      facts: "",
    });
    const jobs: JobRecord[] = ["j1", "j2", "j3"].map((id) => ({
      id,
      kind: "lead",
      ownerProfileId: "co-cancel",
      company: `Co ${id}`,
      role: "Web App",
      status: "NEW",
      addedAt: "2026-04-01T00:00:00Z",
    }));
    await store.upsertMany(jobs, {}, "co-cancel");

    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let allowFirstFinish!: () => void;
    const waitFirst = new Promise<void>((resolve) => {
      allowFirstFinish = resolve;
    });
    const ran: string[] = [];

    const started = await startDraftBatch({
      jobIds: ["j1", "j2", "j3"],
      profileId: "co-cancel",
      draftRunner: async (job) => {
        ran.push(job.id);
        if (job.id === "j1") {
          releaseFirst();
          await waitFirst;
        }
        return {
          draft: {
            subject: "S",
            emailBody: `Body\n\n${OPT_OUT_LINE}`,
            coverLetter: "",
            generatedBy: "pitch",
            generatedAt: new Date().toISOString(),
          },
          cached: false,
          attempts: [],
        };
      },
    });

    await firstStarted;
    assert.equal(cancel(started.id, "other-co"), false);
    assert.equal(cancel(started.id, "co-cancel"), true);
    allowFirstFinish();

    const finished = await waitForBatchDone(started.id, "co-cancel");
    assert.equal(finished.status, "cancelled");
    assert.deepEqual(ran, ["j1"]);
    assert.equal(finished.items[0]?.status, "sent");
    assert.equal(finished.items[1]?.status, "skipped");
    assert.equal(finished.items[2]?.status, "skipped");
    assert.match(finished.items[1]?.detail ?? "", /cancelled/i);
  } finally {
    env.restore();
  }
});
