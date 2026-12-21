import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { database } from "../src/db.js";
import {
  extractEmailMatches,
  extractEmails,
  extractObfuscatedEmails,
  isNoEmailSource,
} from "../src/email-extract.js";
import { parseJobList } from "../src/ingest.js";
import { FEED_SPECS, fetchFeeds } from "../src/sources/feeds.js";
import * as store from "../src/store.js";

test("extractEmails handles plain and obfuscated forms without false positives", () => {
  const cases: Array<[string, string[]]> = [
    ["Apply at jobs@acme.com today.", ["jobs@acme.com"]],
    ["Email name [at] domain [dot] com", ["name@domain.com"]],
    ["Send CV to JANE [AT] ACME [DOT] COM.", ["jane@acme.com"]],
    ["Reach us: hello (at) startup (dot) io", ["hello@startup.io"]],
    ["Contact ops {at} mail {dot} example.co", ["ops@mail.example.co"]],
    ["Ping dev <at> acme <dot> dev", ["dev@acme.dev"]],
    ["Entity &lt;at&gt; &lt;dot&gt;: hi &lt;at&gt; beta &lt;dot&gt; ai", ["hi@beta.ai"]],
    ["HTML entities: jane&#x40;acme&#x2e;com and bob&#64;acme&#46;org", ["jane@acme.com", "bob@acme.org"]],
    ["Mixed plain @ + [dot]: jane@acme [dot] com", ["jane@acme.com"]],
    ["Subdomain plain @ + [dot]: jane@sub.domain [dot] com", ["jane@sub.domain.com"]],
    ["Two-letter prefix TLD not truncated: jane@acme.co [dot] uk", ["jane@acme.co.uk"]],
    ["Spelled out: hiring at acme dot com", ["hiring@acme.com"]],
    ["Mixed bare at + bracketed dot: team at acme [dot] io", ["team@acme.io"]],
    ["Underscore form: recruiting_at_acme_dot_com", ["recruiting@acme.com"]],
    ["Spaced dot: founders [at] acme . com", ["founders@acme.com"]],
    ["Sentence end not swallowed: jane [at] acme.com. Please apply.", ["jane@acme.com"]],
    ["Mailto link: <a href=\"mailto:talent@acme.com?subject=Hi\">Email</a>", ["talent@acme.com"]],
  ];

  for (const [input, expected] of cases) {
    assert.deepEqual(extractEmails(input), expected, `input: ${input}`);
  }

  // Known false positives must never match.
  assert.deepEqual(
    extractEmails("our head of product at kaushal.parikh@komodohealth.com"),
    ["kaushal.parikh@komodohealth.com"],
  );
  assert.deepEqual(extractEmails("email me at mark.miller for details"), []);
  assert.deepEqual(extractEmails("apply at acme.com soon"), []);
  assert.deepEqual(extractEmails("assets logo@2x.png banner@3x.webp"), []);
});

test("extractObfuscatedEmails recovers obfuscated emails while ignoring plain ones", () => {
  assert.deepEqual(
    extractObfuscatedEmails("Plain dead@acme.com and real hiring [at] acme [dot] io"),
    ["hiring@acme.io"],
  );
  assert.deepEqual(extractObfuscatedEmails("Only plain jobs@acme.com"), []);
  assert.deepEqual(extractObfuscatedEmails("Contact jane@acme.co [dot] uk"), ["jane@acme.co.uk"]);
  assert.equal(isNoEmailSource("imported:linkedin"), true);
  assert.equal(isNoEmailSource("alerts:indeed"), true);
  assert.equal(isNoEmailSource("hn-who-is-hiring"), false);
  assert.equal(isNoEmailSource("feed:remoteok"), false);
});

test("parseJobList extracts obfuscated emails and removes them from parsed role/company fields", () => {
  const result = parseJobList("Acme LLC - Backend Engineer - hiring [at] acme [dot] com");
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0]?.contactEmail, "hiring@acme.com");
  assert.equal(result.records[0]?.company, "Acme LLC");
  assert.equal(result.records[0]?.role, "Backend Engineer");

  const matches = extractEmailMatches("Email hiring [at] acme [dot] com");
  assert.deepEqual(matches, [{ email: "hiring@acme.com", raw: "hiring [at] acme [dot] com" }]);
});

test("fetchFeeds extracts obfuscated emails from feed descriptions offline", async () => {
  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify([
        { legal: "notice" },
        {
          position: "Senior Software Engineer",
          company: "FeedCo",
          location: "Remote",
          url: "https://remoteok.com/jobs/1",
          description: "<p>Build APIs. Send CV to talent [at] feedco [dot] com</p>",
          date: new Date().toISOString(),
        },
      ]),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  const result = await fetchFeeds(
    { limit: 20 },
    {
      fetchImpl: mockFetch,
      delayMs: 0,
      specs: [FEED_SPECS[0]!],
    },
  );

  assert.equal(result.listings.length, 1);
  assert.equal(result.listings[0]?.contactEmail, "talent@feedco.com");
});

test("store recovers obfuscated emails at read time without mutating SQLite or mining no-email sources", async () => {
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-read-email-"));
  const db = database();
  db.prepare("INSERT INTO profiles (id, type, name, created_at) VALUES (?, 'company', ?, ?)").run(
    "co1",
    "CoreTech",
    "2026-02-01T00:00:00Z",
  );

  await store.upsertMany(
    [
      {
        id: "hn-obf",
        kind: "job",
        company: "ObfCo",
        role: "Full Stack Engineer",
        source: "hn-who-is-hiring",
        raw: "We are building developer tools. Email careers [at] obfco [dot] com.",
        status: "NEW",
        addedAt: "2026-04-01T00:00:00Z",
      },
      {
        id: "hn-plain-stripped",
        kind: "job",
        company: "DeadCo",
        role: "Backend Engineer",
        source: "hn-who-is-hiring",
        raw: "Email dead@deadco.com",
        status: "NEW",
        addedAt: "2026-04-01T00:00:00Z",
      },
      {
        id: "ext-linkedin",
        kind: "job",
        company: "ImportedCo",
        role: "Software Engineer",
        source: "imported:linkedin",
        raw: "Email scraper [at] importedco [dot] com",
        status: "NEW",
        addedAt: "2026-04-01T00:00:00Z",
      },
    ],
    {},
    "me",
  );

  // Read-time recovery works for both personal and company profiles.
  assert.equal((await store.get("hn-obf", "me"))?.contactEmail, "careers@obfco.com");
  assert.equal((await store.get("hn-obf", "co1"))?.contactEmail, "careers@obfco.com");
  assert.equal(
    (await store.load("co1")).find((j) => j.id === "hn-obf")?.contactEmail,
    "careers@obfco.com",
  );

  // Underlying SQLite row is NOT rewritten on read.
  const rawStored = JSON.parse(
    db.prepare("SELECT data FROM jobs WHERE id = 'hn-obf'").get()!.data as string,
  ) as Record<string, unknown>;
  assert.equal(rawStored.contactEmail, undefined);

  // Plain email that was absent/cleared is NOT resurrected by read-time obfuscation scan.
  assert.equal((await store.get("hn-plain-stripped", "me"))?.contactEmail, undefined);

  // Extension/alert sources are never mined at read time.
  assert.equal((await store.get("ext-linkedin", "me"))?.contactEmail, undefined);

  // If a profile explicitly clears contactEmail on a shared job, read-time extraction stays silent for that profile.
  await store.update("hn-obf", { contactEmail: undefined }, "co1");
  assert.equal((await store.get("hn-obf", "co1"))?.contactEmail, undefined);
  assert.equal((await store.get("hn-obf", "me"))?.contactEmail, "careers@obfco.com");
});
