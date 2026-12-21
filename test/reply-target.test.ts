import assert from "node:assert/strict";
import { test } from "node:test";
import { replyTarget } from "../src/replies.js";
import { sendPersonalReply } from "../src/personal-reply.js";

test("a reply never goes to a do-not-reply address", () => {
  assert.equal(replyTarget({ contactEmail: "a@x.com", replyFrom: "careers+noreply@x.com" }), "a@x.com");
  assert.equal(replyTarget({ contactEmail: "a@x.com", replyFrom: "do-not-reply@x.com" }), "a@x.com");
  assert.equal(replyTarget({ contactEmail: "a@x.com", replyFrom: "jane@x.com" }), "jane@x.com");
});

test("a personal reply is refused without confirmation", async () => {
  await assert.rejects(sendPersonalReply({ jobId: "none", subject: "s", body: "b", confirm: false }), /Confirm/);
});
