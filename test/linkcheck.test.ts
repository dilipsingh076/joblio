import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { database } from "../src/db.js";
import { isBotHostileHost, runLinkCheck, type FetchPageFn } from "../src/linkcheck.js";
import * as store from "../src/store.js";
import type { JobRecord } from "../src/types.js";

const DAY_MS = 86_400_000;
const BASE_NOW = Date.parse("2026-12-21T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

const ORIG_DATA_DIR = process.env.SOLO_DATA_DIR;
const ORIG_OUT_DIR = process.env.SOLO_OUT_DIR;

afterEach(() => {
  if (ORIG_DATA_DIR === undefined) delete process.env.SOLO_DATA_DIR;
  else process.env.SOLO_DATA_DIR = ORIG_DATA_DIR;
  if (ORIG_OUT_DIR === undefined) delete process.env.SOLO_OUT_DIR;
  else process.env.SOLO_OUT_DIR = ORIG_OUT_DIR;
});

async function setupTempEnv(withCompanyProfile = false): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "joblio-linkcheck-data-"));
  const out = await mkdtemp(join(tmpdir(), "joblio-linkcheck-out-"));
  process.env.SOLO_DATA_DIR = dir;
  process.env.SOLO_OUT_DIR = out;
  const db = database();
  if (withCompanyProfile) {
    db.prepare("INSERT OR IGNORE INTO profiles (id, type, name, created_at) VALUES (?, 'company', ?, ?)").run(
      "coretechmx-solutions",
      "CoreTechMX Solutions",
      iso(BASE_NOW),
    );
  }
}

function makeJob(id: string, applyUrl: string, over: Partial<JobRecord> = {}): JobRecord {
  return {
    id,
    company: `Co ${id}`,
    role: `Role ${id}`,
    applyUrl,
    source: "hn",
    status: "NEW",
    addedAt: iso(BASE_NOW - 5 * DAY_MS),
    ...over,
  };
}

test("dead links (404/410/ENOTFOUND) are removed immediately across both profiles and remembered", async () => {
  await setupTempEnv(true);
  const dead404 = makeJob("dead-404", "https://acme.example/job/404");
  const dead410 = makeJob("dead-410", "https://acme.example/job/410");
  const deadDns = makeJob("dead-dns", "https://gone.example/job/1");
  const alive = makeJob("alive-1", "https://live.example/job/1");
  await store.upsertMany([dead404, dead410, deadDns, alive], {}, "me");

  const calls: string[] = [];
  const fetchPage: FetchPageFn = async (url) => {
    calls.push(url);
    if (url.endsWith("/404")) return { status: 404 };
    if (url.endsWith("/410")) return { status: 410 };
    if (url.includes("gone.example")) {
      const err = new Error("getaddrinfo ENOTFOUND") as Error & { cause?: { code: string } };
      err.cause = { code: "ENOTFOUND" };
      throw err;
    }
    return { status: 200 };
  };

  const result = await runLinkCheck({
    fetchPage,
    now: () => BASE_NOW,
    apply: true,
    delayMs: 0,
  });

  assert.deepEqual(result, { checked: 4, removed: 3, struck: 0, skipped: 0 });
  // Each dead URL must be confirmed by a second probe.
  assert.equal(calls.filter((u) => u.endsWith("/404")).length, 2);
  assert.equal(calls.filter((u) => u.endsWith("/410")).length, 2);
  assert.equal(calls.filter((u) => u.includes("gone.example")).length, 2);
  assert.equal(calls.filter((u) => u.includes("live.example")).length, 1);

  assert.equal(await store.get("dead-404", "me"), undefined);
  assert.equal(await store.get("dead-404", "coretechmx-solutions"), undefined);
  assert.equal(await store.get("dead-410", "me"), undefined);
  assert.equal(await store.get("dead-dns", "me"), undefined);

  const kept = await store.get("alive-1", "me");
  assert.ok(kept);
  assert.equal(kept.linkCheckedAt, iso(BASE_NOW));
  assert.equal(kept.linkFailures, 0);

  // Removed jobs stay hidden on re-ingest (remember behaviour).
  assert.deepEqual(await store.upsertMany([dead404, dead410, deadDns], {}, "me"), {
    added: 0,
    updated: 0,
  });
  assert.deepEqual(await store.upsertMany([dead404], {}, "coretechmx-solutions"), {
    added: 0,
    updated: 0,
  });
});

test("403 adds one strike and keeps the job; second run after 3 days removes it", async () => {
  await setupTempEnv(true);
  await store.upsertMany([makeJob("blocked-1", "https://shield.example/jobs/1")], {}, "me");

  const fetchPage: FetchPageFn = async () => ({ status: 403 });

  const first = await runLinkCheck({
    fetchPage,
    now: () => BASE_NOW,
    apply: true,
    delayMs: 0,
  });
  assert.deepEqual(first, { checked: 1, removed: 0, struck: 1, skipped: 0 });

  const afterFirst = await store.get("blocked-1", "me");
  assert.ok(afterFirst);
  assert.equal(afterFirst.linkFailures, 1);
  assert.equal(afterFirst.linkCheckedAt, iso(BASE_NOW));

  // Within 3 days -> skipped.
  const tooSoon = await runLinkCheck({
    fetchPage,
    now: () => BASE_NOW + 2 * DAY_MS,
    apply: true,
    delayMs: 0,
  });
  assert.deepEqual(tooSoon, { checked: 0, removed: 0, struck: 0, skipped: 1 });

  // Past 3 days -> second consecutive strike removes the job.
  const second = await runLinkCheck({
    fetchPage,
    now: () => BASE_NOW + 3 * DAY_MS + 1_000,
    apply: true,
    delayMs: 0,
  });
  assert.deepEqual(second, { checked: 1, removed: 1, struck: 0, skipped: 0 });
  assert.equal(await store.get("blocked-1", "me"), undefined);
  assert.equal(await store.get("blocked-1", "coretechmx-solutions"), undefined);
});

test("alive response resets consecutive strikes to 0", async () => {
  await setupTempEnv();
  await store.upsertMany(
    [
      makeJob("recover-1", "https://flaky.example/jobs/1", {
        linkCheckedAt: iso(BASE_NOW - 4 * DAY_MS),
        linkFailures: 1,
      }),
    ],
    {},
    "me",
  );

  const result = await runLinkCheck({
    fetchPage: async () => ({ status: 200 }),
    now: () => BASE_NOW,
    apply: true,
    delayMs: 0,
  });
  assert.deepEqual(result, { checked: 1, removed: 0, struck: 0, skipped: 0 });

  const recovered = await store.get("recover-1", "me");
  assert.ok(recovered);
  assert.equal(recovered.linkFailures, 0);
  assert.equal(recovered.linkCheckedAt, iso(BASE_NOW));
});

test("linkedin/indeed bot-hostile hosts never strike on 999/blocked, but 404 removes", async () => {
  await setupTempEnv();
  assert.equal(isBotHostileHost("https://www.linkedin.com/jobs/view/123"), true);
  assert.equal(isBotHostileHost("https://ae.linkedin.com/jobs/view/123"), true);
  assert.equal(isBotHostileHost("https://indeed.com/viewjob?jk=1"), true);
  assert.equal(isBotHostileHost("https://uk.indeed.com/viewjob?jk=1"), true);
  assert.equal(isBotHostileHost("https://www.indeed.ae/viewjob?jk=1"), true);
  assert.equal(isBotHostileHost("https://notlinkedin.com/jobs/view/123"), false);

  await store.upsertMany(
    [
      makeJob("li-999", "https://www.linkedin.com/jobs/view/999"),
      makeJob("li-404", "https://www.linkedin.com/jobs/view/404"),
      makeJob("in-403", "https://www.indeed.ae/viewjob?jk=403"),
    ],
    {},
    "me",
  );

  const fetchPage: FetchPageFn = async (url) => {
    if (url.endsWith("/999")) return { status: 999 };
    if (url.endsWith("/404")) return { status: 404 };
    return { status: 403 };
  };

  const first = await runLinkCheck({
    fetchPage,
    now: () => BASE_NOW,
    apply: true,
    delayMs: 0,
  });
  assert.deepEqual(first, { checked: 3, removed: 1, struck: 0, skipped: 0 });
  assert.equal(await store.get("li-404", "me"), undefined);

  const li999 = await store.get("li-999", "me");
  assert.ok(li999);
  assert.equal(li999.linkFailures ?? 0, 0);
  assert.equal(li999.linkCheckedAt, iso(BASE_NOW));

  const in403 = await store.get("in-403", "me");
  assert.ok(in403);
  assert.equal(in403.linkFailures ?? 0, 0);

  // Even a second run past 3 days must never remove li-999 or in-403.
  const second = await runLinkCheck({
    fetchPage,
    now: () => BASE_NOW + 4 * DAY_MS,
    apply: true,
    delayMs: 0,
  });
  assert.deepEqual(second, { checked: 2, removed: 0, struck: 0, skipped: 0 });
  assert.ok(await store.get("li-999", "me"));
  assert.ok(await store.get("in-403", "me"));
});

test("jobs with SENT, REPLIED, or REJECTED status in any profile are never removed", async () => {
  await setupTempEnv(true);
  await store.upsertMany(
    [
      makeJob("sent-me", "https://dead.example/1"),
      makeJob("replied-co", "https://dead.example/2"),
      makeJob("rejected-me", "https://dead.example/3"),
      makeJob("open-new", "https://dead.example/4"),
    ],
    {},
    "me",
  );
  await store.update("sent-me", { status: "SENT", sentAt: iso(BASE_NOW - DAY_MS) }, "me");
  await store.update("replied-co", { status: "REPLIED", repliedAt: iso(BASE_NOW - DAY_MS) }, "coretechmx-solutions");
  await store.update("rejected-me", { status: "REJECTED" }, "me");

  const probed: string[] = [];
  const result = await runLinkCheck({
    fetchPage: async (url) => {
      probed.push(url);
      return { status: 404 };
    },
    now: () => BASE_NOW,
    apply: true,
    delayMs: 0,
  });

  assert.deepEqual(result, { checked: 1, removed: 1, struck: 0, skipped: 3 });
  assert.deepEqual(probed, ["https://dead.example/4", "https://dead.example/4"]);
  assert.ok(await store.get("sent-me", "me"));
  assert.ok(await store.get("replied-co", "coretechmx-solutions"));
  assert.ok(await store.get("rejected-me", "me"));
  assert.equal(await store.get("open-new", "me"), undefined);
});

test("jobs checked less than 3 days ago are skipped", async () => {
  await setupTempEnv();
  await store.upsertMany(
    [
      makeJob("recent", "https://recent.example/job", { linkCheckedAt: iso(BASE_NOW - 2 * DAY_MS) }),
      makeJob("boundary", "https://boundary.example/job", { linkCheckedAt: iso(BASE_NOW - 3 * DAY_MS) }),
      makeJob("old", "https://old.example/job", { linkCheckedAt: iso(BASE_NOW - 3 * DAY_MS - 1) }),
    ],
    {},
    "me",
  );

  const probed: string[] = [];
  const result = await runLinkCheck({
    fetchPage: async (url) => {
      probed.push(url);
      return { status: 200 };
    },
    now: () => BASE_NOW,
    apply: true,
    delayMs: 0,
  });

  assert.deepEqual(result, { checked: 1, removed: 0, struck: 0, skipped: 2 });
  assert.deepEqual(probed, ["https://old.example/job"]);
});

test("apply:false changes nothing in the store", async () => {
  await setupTempEnv();
  await store.upsertMany(
    [
      makeJob("dry-dead", "https://dry.example/404"),
      makeJob("dry-blocked", "https://dry.example/403"),
      makeJob("dry-alive", "https://dry.example/200"),
    ],
    {},
    "me",
  );

  const result = await runLinkCheck({
    fetchPage: async (url) => {
      if (url.endsWith("/404")) return { status: 404 };
      if (url.endsWith("/403")) return { status: 403 };
      return { status: 200 };
    },
    now: () => BASE_NOW,
    apply: false,
    delayMs: 0,
  });

  assert.deepEqual(result, { checked: 3, removed: 1, struck: 1, skipped: 0 });
  for (const id of ["dry-dead", "dry-blocked", "dry-alive"]) {
    const job = await store.get(id, "me");
    assert.ok(job, `expected ${id} to remain after apply:false`);
    assert.equal(job.linkCheckedAt, undefined);
    assert.equal(job.linkFailures, undefined);
  }
});
