import assert from "node:assert/strict";
import { test } from "node:test";
import { runLinkCheck } from "../src/linkcheck.js";
import { createCompanyProfile } from "../src/profiles.js";
import * as store from "../src/store.js";
import type { JobRecord } from "../src/types.js";

const shared = (over: Partial<JobRecord> & { id: string }): JobRecord => ({
  company: "Acme",
  role: "Engineer",
  source: "hn",
  status: "NEW",
  addedAt: new Date().toISOString(),
  ...over,
});

test("corrections to a shared job stay with the profile that made them", async () => {
  await createCompanyProfile({ id: "edits-co", name: "Edits Co" });
  await store.upsertMany([shared({ id: "e1", notes: "via HN", contactPhone: "+15550100" })]);

  await store.update("e1", { notes: "my private note", company: "Acme Inc", contactPhone: undefined });
  const mine = await store.get("e1");
  assert.deepEqual([mine?.notes, mine?.company, mine?.contactPhone], ["my private note", "Acme Inc", undefined]);
  const theirs = await store.get("e1", "edits-co");
  assert.deepEqual([theirs?.notes, theirs?.company, theirs?.contactPhone], ["via HN", "Acme", "+15550100"]);

  // A status change keeps the corrections; saving the whole record back adds none.
  const sent = await store.update("e1", { status: "DRAFTED" });
  assert.equal(sent.notes, "my private note");
  await store.update("e1", { ...sent });
  assert.equal((await store.get("e1"))?.contactEmailOverride, undefined);

  // Set back to the shared value: the job is no longer pinned to an old copy.
  await store.update("e1", { company: "Acme" });
  assert.equal((await store.load("me", { shared: true })).find((j) => j.id === "e1")?.notes, "via HN");
  assert.equal((await store.get("e1"))?.company, "Acme");
});

test("the link check reads the shared link, not one person's correction", async () => {
  await store.upsertMany([shared({ id: "e2", company: "Beta", applyUrl: "https://good.example/job" })]);
  await store.update("e2", { applyUrl: "https://typo.example/job" });
  const visited: string[] = [];
  await runLinkCheck({
    apply: true,
    delayMs: 0,
    fetchPage: async (url) => {
      visited.push(url);
      return { status: url.includes("typo") ? 404 : 200, contentType: "text/html", body: "<p>open</p>" };
    },
  });
  assert.deepEqual(visited, ["https://good.example/job"]);
  assert.equal((await store.get("e2"))?.applyUrl, "https://typo.example/job");
});

test("a deleted alert job that one profile owns is not found again by the next fetch", async () => {
  const alert = shared({ id: "me-alert", source: "alerts:indeed", ownerProfileId: "me" });
  await store.upsertMany([alert]);
  await store.remove(["me-alert"]);
  await store.upsertMany([alert]);
  assert.equal(await store.get("me-alert"), undefined);
});
