import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Transporter } from "nodemailer";
import * as batch from "../src/batch.js";
import { database } from "../src/db.js";
import { writeDraft } from "../src/draft/index.js";
import * as mail from "../src/mail.js";
import {
  companyRouteRefusal,
  createCompanyProfile,
  type CompanyConfig,
} from "../src/profiles.js";
import * as store from "../src/store.js";
import * as suppression from "../src/suppression.js";
import type { Draft, JobRecord } from "../src/types.js";

interface SentRecord {
  from?: unknown;
  to?: unknown;
  subject?: unknown;
  text?: unknown;
  attachments?: unknown;
}

const VALID_BODY = [
  "Hello,",
  "",
  "We are CoreTech, and we build web apps using React, TypeScript, and Node.js.",
  "Happy to share more details if helpful.",
  "",
  'If you would prefer not to receive future emails from us, reply "stop" and we will not contact you again.',
  "",
  "CoreTech",
  "https://coretech.invalid",
].join("\n");

function makeEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ALLOW_SEND: "1",
    SMTP2_HOST: "mail.coretech.invalid",
    SMTP2_PORT: "465",
    SMTP2_SECURE: "true",
    SMTP2_USER: "sales@coretech.invalid",
    SMTP2_PASS: "local-fake-secret",
    SMTP2_FROM: "sales@coretech.invalid",
    SMTP2_DAILY_LIMIT: "10",
    ADDRESS_COOLDOWN_DAYS: "7",
    SEND_DELAY_SECONDS: "0",
    ...overrides,
  };
}

function makeFakeTransport(options: {
  sent: SentRecord[];
  onSend?: (payload: SentRecord) => Promise<void> | void;
  verifyError?: Error;
  sendError?: Error;
}): Transporter {
  return {
    verify: async () => {
      if (options.verifyError) throw options.verifyError;
      return true;
    },
    sendMail: async (payload: SentRecord) => {
      if (options.onSend) await options.onSend(payload);
      if (options.sendError) throw options.sendError;
      options.sent.push(payload);
      return { messageId: `<fake-${options.sent.length}@coretech.invalid>` };
    },
  } as unknown as Transporter;
}

async function setupWorkspace(): Promise<{
  co1Id: string;
  co2Id: string;
  company: Partial<CompanyConfig>;
}> {
  const root = await mkdtemp(join(tmpdir(), "joblio-co-batch-"));
  process.env.SOLO_DATA_DIR = join(root, "data");
  process.env.SOLO_PROFILE_DIR = join(root, "profile");
  process.env.SOLO_OUT_DIR = join(root, "out");
  // Reset cached DB pointer by opening in the fresh SOLO_DATA_DIR.
  database();

  const company: Partial<CompanyConfig> = {
    name: "CoreTech",
    website: "https://coretech.invalid",
    senderEmail: "sales@coretech.invalid",
    mailboxId: "2",
    address: "Pune, India",
    services: ["web apps"],
    industries: ["saas"],
    tech: ["React", "TypeScript", "Node.js"],
    teamSize: "",
    projects: [],
    targetCountries: ["US", "UK"],
  };
  const facts = "CoreTech builds web apps with React, TypeScript, and Node.js.";

  const co1 = await createCompanyProfile({ id: "co1", name: "CoreTech", company, facts });
  const co2 = await createCompanyProfile({
    id: "co2",
    name: "OtherCo",
    company: { ...company, name: "OtherCo", senderEmail: "hello@otherco.invalid", mailboxId: "3" },
    facts: "OtherCo builds web apps.",
  });
  return { co1Id: co1.profile.id, co2Id: co2.profile.id, company };
}

async function addDraftedLead(
  profileId: string,
  id: string,
  email: string,
  overrides: { company?: string; role?: string; subject?: string; body?: string } = {},
): Promise<JobRecord> {
  const job: JobRecord = {
    id,
    kind: "lead",
    ownerProfileId: profileId,
    company: overrides.company ?? `Client ${id}`,
    role: overrides.role ?? "",
    contactEmail: email,
    status: "DRAFTED",
    source: "manual",
    addedAt: "2026-04-01T00:00:00Z",
  };
  await store.upsertMany([job], {}, profileId);
  const draft: Draft = {
    subject: overrides.subject ?? `Web app development for ${job.company}`,
    emailBody: overrides.body ?? VALID_BODY,
    coverLetter: "",
    generatedBy: "pitch",
    generatedAt: "2026-04-01T00:00:00Z",
  };
  await writeDraft(job, draft, profileId);
  return job;
}

async function waitForDone(id: string, profileId: string): Promise<batch.Batch> {
  for (let i = 0; i < 200; i++) {
    const current = batch.getBatchForProfile(id, profileId);
    if (!current) throw new Error(`batch ${id} disappeared`);
    if (current.status !== "running") return current;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`batch ${id} did not finish in time`);
}

test("company batch send: dry run sends nothing and returns exact previews and hashes", async () => {
  const { co1Id } = await setupWorkspace();
  const sent: SentRecord[] = [];
  mail.setAddressChecker(async () => "ok");
  mail.setTransportFactory(() => makeFakeTransport({ sent }));

  try {
    const lead1 = await addDraftedLead(co1Id, "lead-1", "alice@client1.invalid");
    const lead2 = await addDraftedLead(co1Id, "lead-2", "bob@client2.invalid");

    const preview = await batch.startCompanySendBatch({
      profileId: co1Id,
      targets: [{ jobId: lead1.id }, { jobId: lead2.id }],
      dryRun: true,
      env: makeEnv(),
      ensureFresh: async () => {},
    });

    assert.equal(preview.dryRun, true);
    assert.equal(preview.status, "done");
    assert.equal(sent.length, 0);
    assert.equal(batch.summarize(preview).sent, 0);
    assert.equal(preview.items.length, 2);
    for (const item of preview.items) {
      assert.equal(item.wouldSend, true);
      assert.ok(item.to);
      assert.ok(item.subject);
      assert.equal(item.body, VALID_BODY);
      assert.ok(item.previewHash && item.previewHash.length === 64);
      assert.equal(item.account, "2");
    }
    assert.equal((await store.get(lead1.id, co1Id))?.status, "DRAFTED");
    assert.equal((await store.get(lead2.id, co1Id))?.status, "DRAFTED");
  } finally {
    mail.setTransportFactory(undefined);
    mail.setAddressChecker(undefined);
  }
});

test("company batch send: edited draft after review is refused while unedited draft sends with no attachments", async () => {
  const { co1Id } = await setupWorkspace();
  const sent: SentRecord[] = [];
  mail.setAddressChecker(async () => "ok");
  mail.setTransportFactory(() => makeFakeTransport({ sent }));

  try {
    const edited = await addDraftedLead(co1Id, "lead-edited", "edited@client1.invalid");
    const untouched = await addDraftedLead(co1Id, "lead-clean", "clean@client2.invalid");
    const env = makeEnv();

    const preview = await batch.startCompanySendBatch({
      profileId: co1Id,
      targets: [{ jobId: edited.id }, { jobId: untouched.id }],
      dryRun: true,
      env,
      ensureFresh: async () => {},
    });

    const editedHash = preview.items.find((i) => i.jobId === edited.id)?.previewHash;
    const cleanHash = preview.items.find((i) => i.jobId === untouched.id)?.previewHash;
    assert.ok(editedHash && cleanHash);

    // Edit the first draft after review.
    await writeDraft(
      edited,
      {
        subject: "Edited subject after review",
        emailBody: VALID_BODY,
        coverLetter: "",
        generatedBy: "pitch",
        generatedAt: "2026-04-01T00:05:00Z",
        editedAt: "2026-04-01T00:05:00Z",
      },
      co1Id,
    );

    // Live send without confirm: true must be refused.
    await assert.rejects(
      () =>
        batch.startCompanySendBatch({
          profileId: co1Id,
          targets: [
            { jobId: edited.id, previewHash: editedHash },
            { jobId: untouched.id, previewHash: cleanHash },
          ],
          dryRun: false,
          confirm: false,
          env,
          ensureFresh: async () => {},
        }),
      /confirm/i,
    );
    assert.equal(sent.length, 0);

    const live = await batch.startCompanySendBatch({
      profileId: co1Id,
      targets: [
        { jobId: edited.id, previewHash: editedHash },
        { jobId: untouched.id, previewHash: cleanHash },
      ],
      dryRun: false,
      confirm: true,
      delaySeconds: 0,
      env,
      ensureFresh: async () => {},
    });
    const done = await waitForDone(live.id, co1Id);

    const editedItem = done.items.find((i) => i.jobId === edited.id)!;
    const cleanItem = done.items.find((i) => i.jobId === untouched.id)!;
    assert.equal(editedItem.status, "failed");
    assert.match(editedItem.detail ?? "", /changed after review/i);
    assert.equal(cleanItem.status, "sent");

    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.to, "clean@client2.invalid");
    assert.deepEqual(sent[0]!.attachments, []);
    assert.equal((await store.get(edited.id, co1Id))?.status, "DRAFTED");
    assert.equal((await store.get(untouched.id, co1Id))?.status, "SENT");
  } finally {
    mail.setTransportFactory(undefined);
    mail.setAddressChecker(undefined);
  }
});

test("company batch send: suppressed and duplicate addresses are skipped", async () => {
  const { co1Id } = await setupWorkspace();
  const sent: SentRecord[] = [];
  mail.setAddressChecker(async () => "ok");
  mail.setTransportFactory(() => makeFakeTransport({ sent }));

  try {
    suppression.add({
      address: "blocked@supp.invalid",
      reason: "Replied stop",
      source: "reply",
      profileId: co1Id,
    });

    const supLead = await addDraftedLead(co1Id, "lead-sup", "blocked@supp.invalid");
    const dup1 = await addDraftedLead(co1Id, "lead-dup-1", "team@same.invalid");
    const dup2 = await addDraftedLead(co1Id, "lead-dup-2", "team@same.invalid");
    const env = makeEnv();

    const preview = await batch.startCompanySendBatch({
      profileId: co1Id,
      targets: [{ jobId: supLead.id }, { jobId: dup1.id }, { jobId: dup2.id }],
      dryRun: true,
      env,
      ensureFresh: async () => {},
    });

    const supItem = preview.items.find((i) => i.jobId === supLead.id)!;
    const dup1Item = preview.items.find((i) => i.jobId === dup1.id)!;
    const dup2Item = preview.items.find((i) => i.jobId === dup2.id)!;

    assert.equal(supItem.wouldSend, undefined);
    assert.equal(supItem.status, "skipped");
    assert.match(supItem.detail ?? "", /suppression list/i);
    assert.equal(dup1Item.wouldSend, true);
    assert.equal(dup2Item.wouldSend, undefined);
    assert.equal(dup2Item.status, "skipped");
    assert.match(dup2Item.detail ?? "", /one email per address/i);

    const live = await batch.startCompanySendBatch({
      profileId: co1Id,
      targets: [
        { jobId: supLead.id },
        { jobId: dup1.id, previewHash: dup1Item.previewHash },
        { jobId: dup2.id },
      ],
      dryRun: false,
      confirm: true,
      delaySeconds: 0,
      env,
      ensureFresh: async () => {},
    });
    const done = await waitForDone(live.id, co1Id);

    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.to, "team@same.invalid");
    assert.equal(done.items.find((i) => i.jobId === supLead.id)?.status, "skipped");
    assert.equal(done.items.find((i) => i.jobId === dup1.id)?.status, "sent");
    assert.equal(done.items.find((i) => i.jobId === dup2.id)?.status, "skipped");
  } finally {
    mail.setTransportFactory(undefined);
    mail.setAddressChecker(undefined);
  }
});

test("company batch send: daily limit is respected for both preview and live send", async () => {
  const { co1Id } = await setupWorkspace();
  const sent: SentRecord[] = [];
  mail.setAddressChecker(async () => "ok");
  mail.setTransportFactory(() => makeFakeTransport({ sent }));

  try {
    const lead1 = await addDraftedLead(co1Id, "lead-lim-1", "one@lim1.invalid");
    const lead2 = await addDraftedLead(co1Id, "lead-lim-2", "two@lim2.invalid");
    const env = makeEnv({ SMTP2_DAILY_LIMIT: "1" });

    const preview = await batch.startCompanySendBatch({
      profileId: co1Id,
      targets: [{ jobId: lead1.id }, { jobId: lead2.id }],
      dryRun: true,
      env,
      ensureFresh: async () => {},
    });

    const p1 = preview.items.find((i) => i.jobId === lead1.id)!;
    const p2 = preview.items.find((i) => i.jobId === lead2.id)!;
    assert.equal(p1.wouldSend, true);
    assert.equal(p2.wouldSend, undefined);
    assert.match(p2.detail ?? "", /today's limit of 1/i);

    const live = await batch.startCompanySendBatch({
      profileId: co1Id,
      targets: [
        { jobId: lead1.id, previewHash: p1.previewHash },
        { jobId: lead2.id, previewHash: p1.previewHash },
      ],
      dryRun: false,
      confirm: true,
      delaySeconds: 0,
      env,
      ensureFresh: async () => {},
    });
    const done = await waitForDone(live.id, co1Id);

    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.to, "one@lim1.invalid");
    assert.equal(done.items.find((i) => i.jobId === lead1.id)?.status, "sent");
    assert.equal(done.items.find((i) => i.jobId === lead2.id)?.status, "skipped");
    assert.match(done.items.find((i) => i.jobId === lead2.id)?.detail ?? "", /today's limit of 1/i);

    const used = database()
      .prepare("SELECT COUNT(*) AS n FROM send_events WHERE mailbox_id = '2' AND status = 'sent'")
      .get()?.n;
    assert.equal(Number(used), 1);
  } finally {
    mail.setTransportFactory(undefined);
    mail.setAddressChecker(undefined);
  }
});

test("company batch send: other profiles cannot see or cancel a running batch", async () => {
  const { co1Id, co2Id } = await setupWorkspace();
  const sent: SentRecord[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let firstStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });

  mail.setAddressChecker(async () => "ok");
  mail.setTransportFactory(() =>
    makeFakeTransport({
      sent,
      onSend: async (payload) => {
        if (payload.to === "first@iso1.invalid") {
          firstStarted();
          await firstGate;
        }
      },
    }),
  );

  try {
    const lead1 = await addDraftedLead(co1Id, "lead-iso-1", "first@iso1.invalid");
    const lead2 = await addDraftedLead(co1Id, "lead-iso-2", "second@iso2.invalid");
    const env = makeEnv();

    const preview = await batch.startCompanySendBatch({
      profileId: co1Id,
      targets: [{ jobId: lead1.id }, { jobId: lead2.id }],
      dryRun: true,
      env,
      ensureFresh: async () => {},
    });

    const live = await batch.startCompanySendBatch({
      profileId: co1Id,
      targets: preview.items.map((item) => ({
        jobId: item.jobId,
        previewHash: item.previewHash,
      })),
      dryRun: false,
      confirm: true,
      delaySeconds: 0,
      env,
      ensureFresh: async () => {},
    });

    await startedPromise;

    // Owner sees it; other company and personal profile cannot see or cancel it.
    assert.ok(batch.getBatchForProfile(live.id, co1Id));
    assert.equal(batch.getBatchForProfile(live.id, co2Id), undefined);
    assert.equal(batch.getBatchForProfile(live.id, "me"), undefined);

    assert.equal((await batch.listBatches(co1Id)).some((b) => b.id === live.id), true);
    assert.equal((await batch.listBatches(co2Id)).some((b) => b.id === live.id), false);
    assert.equal((await batch.listBatches("me")).some((b) => b.id === live.id), false);

    assert.equal(batch.cancel(live.id, co2Id), false);
    assert.equal(batch.cancel(live.id, "me"), false);
    assert.equal(batch.getBatchForProfile(live.id, co1Id)?.cancelRequested, undefined);

    // Owner cancels; second lead is never sent.
    assert.equal(batch.cancel(live.id, co1Id), true);
    releaseFirst();

    const done = await waitForDone(live.id, co1Id);
    assert.equal(done.status, "cancelled");
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.to, "first@iso1.invalid");
    assert.equal(done.items.find((i) => i.jobId === lead2.id)?.status, "skipped");
    assert.match(done.items.find((i) => i.jobId === lead2.id)?.detail ?? "", /cancelled/i);
  } finally {
    releaseFirst();
    mail.setTransportFactory(undefined);
    mail.setAddressChecker(undefined);
  }
});

test("company batch send: SMTP login failure stops the batch and releases reservation", async () => {
  const { co1Id } = await setupWorkspace();
  const sent: SentRecord[] = [];
  const authError = Object.assign(new Error("Invalid login: 535 Bad credentials"), {
    code: "EAUTH",
    responseCode: 535,
  });
  mail.setAddressChecker(async () => "ok");
  mail.setTransportFactory(() => makeFakeTransport({ sent, sendError: authError }));

  try {
    const lead1 = await addDraftedLead(co1Id, "lead-auth-1", "a@auth1.invalid");
    const lead2 = await addDraftedLead(co1Id, "lead-auth-2", "b@auth2.invalid");
    const env = makeEnv();

    const preview = await batch.startCompanySendBatch({
      profileId: co1Id,
      targets: [{ jobId: lead1.id }, { jobId: lead2.id }],
      dryRun: true,
      env,
      ensureFresh: async () => {},
    });

    const live = await batch.startCompanySendBatch({
      profileId: co1Id,
      targets: preview.items.map((item) => ({
        jobId: item.jobId,
        previewHash: item.previewHash,
      })),
      dryRun: false,
      confirm: true,
      delaySeconds: 0,
      env,
      ensureFresh: async () => {},
    });
    const done = await waitForDone(live.id, co1Id);

    assert.equal(sent.length, 0);
    assert.equal(done.items.find((i) => i.jobId === lead1.id)?.status, "failed");
    assert.equal(done.items.find((i) => i.jobId === lead2.id)?.status, "skipped");
    assert.match(done.items.find((i) => i.jobId === lead2.id)?.detail ?? "", /SMTP login failed/i);

    const used = database()
      .prepare("SELECT COUNT(*) AS n FROM send_events WHERE mailbox_id = '2' AND status IN ('reserved', 'sent')")
      .get()?.n;
    assert.equal(Number(used), 0);
  } finally {
    mail.setTransportFactory(undefined);
    mail.setAddressChecker(undefined);
  }
});

test("company route guards keep autopilot and outreach disabled while allowing POST /api/send and follow-ups", () => {
  assert.equal(companyRouteRefusal("POST", "/api/send"), undefined);
  assert.ok(companyRouteRefusal("GET", "/api/send"));
  assert.ok(companyRouteRefusal("POST", "/api/autopilot/trigger"));
  assert.equal(companyRouteRefusal("POST", "/api/followups/send"), undefined);
  assert.equal(companyRouteRefusal("GET", "/api/followups"), undefined);
  assert.ok(companyRouteRefusal("DELETE", "/api/followups"));
  assert.ok(companyRouteRefusal("POST", "/api/followups/other"));
  assert.ok(companyRouteRefusal("POST", "/api/outreach/send"));
  assert.ok(companyRouteRefusal("GET", "/api/outreach"));
  assert.ok(companyRouteRefusal("POST", "/api/jobs/abc/test-send"));
  assert.ok(companyRouteRefusal("POST", "/api/jobs/abc/whatsapp"));
  assert.ok(companyRouteRefusal("POST", "/api/jobs/abc/followup/send"));
});
