import assert from "node:assert/strict";
import { test } from "node:test";
import { draftCompanyPitch } from "../src/draft/pitch.js";
import type { JobRecord } from "../src/types.js";
import type { CompanyConfig } from "../src/profiles.js";

test("post phrases that are whole clauses are quoted, not spliced into a sentence", async () => {
  const lead = {
    id: "x", company: "SalesJack", role: "Software Engineer",
    raw: "We build AI sales software for dealers. It connects to their ERP. LLMs power real features in the product.",
  } as JobRecord;
  const company = {
    name: "Acme Studio", website: "https://acme.example", services: ["Web development"],
    senderEmail: "hi@acme.example", location: "Pune, India",
  } as unknown as CompanyConfig;
  const draft = await draftCompanyPitch(lead, company, "", {
    extractor: async () => ({
      building: "AI sales software for dealers",
      requirements: ["connects to their ERP", "LLMs power real features in the product"],
      source: "ollama" as const,
    }),
  });
  assert.match(draft.emailBody, /mentions “connects to their ERP” and “LLMs power real features in the product”\./);
  assert.doesNotMatch(draft.emailBody, /highlights that/);
});
