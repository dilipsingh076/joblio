import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { companyLookupEnabled, enrichCompanies } from "../src/company-enrich.js";
import * as store from "../src/store.js";
import type { JobRecord } from "../src/types.js";

const ORIG = { data: process.env.SOLO_DATA_DIR, out: process.env.SOLO_OUT_DIR };
afterEach(() => {
  if (ORIG.data === undefined) delete process.env.SOLO_DATA_DIR; else process.env.SOLO_DATA_DIR = ORIG.data;
  if (ORIG.out === undefined) delete process.env.SOLO_OUT_DIR; else process.env.SOLO_OUT_DIR = ORIG.out;
});

const job = (id: string, company: string, extra: Partial<JobRecord> = {}): JobRecord => ({
  id, company, role: "Engineer", status: "NEW", addedAt: new Date().toISOString(), source: "test", raw: "", ...extra,
});

test("enrichCompanies saves site links once per company and skips what was already tried", async () => {
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-enrich-"));
  process.env.SOLO_OUT_DIR = await mkdtemp(join(tmpdir(), "joblio-enrich-out-"));
  await store.upsertMany([job("a1", "Acme"), job("a2", "Acme"), job("n1", "Nowhere"), job("e1", "Emailed", { contactEmail: "x@emailed.com" })]);

  const calls: string[] = [];
  const fakeFetch = async (url: string) => {
    calls.push(url);
    if (url === "https://acme.com") return { status: 200, body: "<title>Acme</title><a href='/careers'>Careers</a>" };
    if (url === "https://acme.com/careers") return { status: 200, body: "<p>Mail careers@acme.com</p>" };
    return undefined;
  };

  const first = await enrichCompanies({ fetchPage: fakeFetch });
  assert.equal(first.companies.length, 2, "Acme once, Nowhere once; the job with an email is left alone");
  const a1 = await store.get("a1");
  assert.equal(a1?.companyUrl, "https://acme.com");
  assert.equal(a1?.careersUrl, "https://acme.com/careers");
  assert.equal(a1?.contactEmail, "careers@acme.com");
  assert.equal((await store.get("a2"))?.contactEmail, "careers@acme.com");
  assert.ok((await store.get("n1"))?.companyLookupAt, "a miss is remembered");

  calls.length = 0;
  const second = await enrichCompanies({ fetchPage: fakeFetch });
  assert.equal(second.companies.length, 0);
  assert.equal(calls.length, 0, "nothing is fetched again");
});

test("COMPANY_LOOKUP=0 turns the automatic lookup off", () => {
  assert.equal(companyLookupEnabled({ COMPANY_LOOKUP: "0" } as NodeJS.ProcessEnv), false);
  assert.equal(companyLookupEnabled({} as NodeJS.ProcessEnv), true);
});
