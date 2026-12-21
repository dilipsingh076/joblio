import assert from "node:assert/strict";
import { test } from "node:test";
import { companyMessageTarget } from "../src/company-reply.js";
import type { JobRecord } from "../src/types.js";

const sent = { id: "j", company: "Acme", role: "Dev", contactEmail: "a@acme.com", sentAt: "2026-01-01T00:00:00Z" } as JobRecord;
const later = Date.parse("2026-02-01T00:00:00Z");

test("follow-up is refused when too soon, replied, bounced, repeated or opted out", () => {
  assert.equal(companyMessageTarget(sent, "followup", later), "a@acme.com");
  assert.throws(() => companyMessageTarget(sent, "followup", Date.parse(sent.sentAt!) + 1000), /Too soon/);
  for (const extra of [{ replyAt: sent.sentAt }, { bouncedAt: sent.sentAt }, { followUpSentAt: sent.sentAt }, { optedOutAt: sent.sentAt }]) {
    assert.throws(() => companyMessageTarget({ ...sent, ...extra }, "followup", later));
  }
});

test("reply goes to whoever replied and needs a reply", () => {
  assert.throws(() => companyMessageTarget(sent, "reply"), /no reply/);
  assert.equal(companyMessageTarget({ ...sent, replyAt: sent.sentAt, replyFrom: "boss@acme.com" }, "reply"), "boss@acme.com");
});
