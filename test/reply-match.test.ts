import assert from "node:assert/strict";
import { test } from "node:test";
import { repliesTo } from "../src/replies.js";
import type { JobRecord } from "../src/types.js";

const sent = [{ id: "1", role: "Product Engineer", contactEmail: "careers@acme.com", sentAt: "2026-01-01T00:00:00Z" }] as JobRecord[];
const head = (from: string, subject: string) => ({ from, subject, date: "2026-01-02T00:00:00Z" });
const ids = (from: string, subject: string) => repliesTo(head(from, subject), sent, "Example Co").map((j) => j.id);

test("a +noreply variant of the address written to is matched", () => {
  assert.deepEqual(ids("careers+noreply@acme.com", "Thanks"), ["1"]);
});

test("a colleague answering a company subject is matched by domain", () => {
  assert.deepEqual(ids("jane@acme.com", "Re: Web support for Acme — Example Co"), ["1"]);
});

test("unrelated mail is not matched", () => {
  assert.deepEqual(ids("jane@other.com", "Re: Web support for Acme — Example Co"), []);
  assert.deepEqual(ids("jane@acme.com", "Newsletter"), []);
});
