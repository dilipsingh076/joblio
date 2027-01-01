import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Semaphore,
  maxConcurrentBatches,
  maxConcurrentReplyScans,
  maxConcurrentSends,
} from "../src/limits.js";

test("Semaphore enforces max concurrency and preserves FIFO order", async () => {
  const sem = new Semaphore(2);
  let active = 0;
  let peak = 0;
  const started: number[] = [];

  const task = (id: number, delayMs: number) =>
    sem.run(async () => {
      started.push(id);
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      active--;
      return id;
    });

  const results = await Promise.all([
    task(1, 30),
    task(2, 30),
    task(3, 10),
    task(4, 10),
  ]);

  assert.deepEqual(results, [1, 2, 3, 4]);
  assert.deepEqual(started, [1, 2, 3, 4]);
  assert.equal(peak, 2);
  assert.equal(sem.active, 0);
  assert.equal(sem.waiting, 0);
});

test("Semaphore release is idempotent and releases on thrown errors", async () => {
  const sem = new Semaphore(1);

  const release = await sem.acquire();
  assert.equal(sem.active, 1);
  release();
  release();
  assert.equal(sem.active, 0);

  await assert.rejects(
    () =>
      sem.run(async () => {
        assert.equal(sem.active, 1);
        throw new Error("boom");
      }),
    /boom/,
  );
  assert.equal(sem.active, 0);

  const value = await sem.run(async () => 42);
  assert.equal(value, 42);
  assert.equal(sem.active, 0);
});

test("env concurrency limits use defaults in hosted mode and stay large in local mode", () => {
  // Local mode (HOSTED unset)
  assert.ok(maxConcurrentBatches({}) >= 50);
  assert.ok(maxConcurrentSends({}) >= 50);
  assert.ok(maxConcurrentReplyScans({}) >= 50);

  // Hosted defaults
  assert.equal(maxConcurrentBatches({ HOSTED: "1" }), 2);
  assert.equal(maxConcurrentSends({ HOSTED: "1" }), 3);
  assert.equal(maxConcurrentReplyScans({ HOSTED: "1" }), 2);

  // Hosted custom values
  assert.equal(maxConcurrentBatches({ HOSTED: "1", MAX_CONCURRENT_BATCHES: "5" }), 5);
  assert.equal(maxConcurrentSends({ HOSTED: "1", MAX_CONCURRENT_SENDS: "7" }), 7);
  assert.equal(maxConcurrentReplyScans({ HOSTED: "1", MAX_CONCURRENT_REPLY_SCANS: "4" }), 4);

  // Invalid values fall back safely
  assert.equal(maxConcurrentBatches({ HOSTED: "1", MAX_CONCURRENT_BATCHES: "0" }), 2);
  assert.equal(maxConcurrentSends({ HOSTED: "1", MAX_CONCURRENT_SENDS: "-3" }), 3);
  assert.equal(maxConcurrentReplyScans({ HOSTED: "1", MAX_CONCURRENT_REPLY_SCANS: "abc" }), 2);
});
