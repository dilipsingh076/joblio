import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { guardImap } from "../src/inbox.js";

test("a mailbox socket timeout does not crash the process", () => {
  const client = guardImap(new EventEmitter());
  assert.doesNotThrow(() => client.emit("error", new Error("Socket timeout")));
});
