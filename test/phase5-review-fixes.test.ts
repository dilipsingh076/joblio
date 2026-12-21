import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { database } from "../src/db.js";
import * as inbox from "../src/inbox.js";
import type { ImapClientLike, InboxConfig } from "../src/inbox.js";
import { createCompanyProfile } from "../src/profiles.js";
import {
  STALE_RESERVATION_MS,
  dayKey,
  lastSendEventAt,
  releaseReservation,
  reserveSend,
  sentToday,
} from "../src/sendguard.js";
import * as store from "../src/store.js";
import * as suppression from "../src/suppression.js";

async function withIsolatedEnv(fn: () => Promise<void>) {
  const prev = {
    data: process.env.SOLO_DATA_DIR,
    profile: process.env.SOLO_PROFILE_DIR,
    out: process.env.SOLO_OUT_DIR,
  };
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-p5fix-data-"));
  process.env.SOLO_PROFILE_DIR = await mkdtemp(join(tmpdir(), "joblio-p5fix-profile-"));
  process.env.SOLO_OUT_DIR = await mkdtemp(join(tmpdir(), "joblio-p5fix-out-"));
  database();
  try {
    await fn();
  } finally {
    inbox.setImapFactoryForTesting(undefined);
    if (prev.data === undefined) delete process.env.SOLO_DATA_DIR;
    else process.env.SOLO_DATA_DIR = prev.data;
    if (prev.profile === undefined) delete process.env.SOLO_PROFILE_DIR;
    else process.env.SOLO_PROFILE_DIR = prev.profile;
    if (prev.out === undefined) delete process.env.SOLO_OUT_DIR;
    else process.env.SOLO_OUT_DIR = prev.out;
  }
}

test("stale reserved row (>15m) is not in-flight, but still counts for cooldown and daily limit", async () => {
  await withIsolatedEnv(async () => {
    const base = new Date("2026-06-15T12:00:00.000Z");
    const recent = new Date(base.getTime() - 5 * 60_000);
    const stale = new Date(base.getTime() - STALE_RESERVATION_MS - 60_000);

    // A fresh reservation blocks as in progress.
    const r1 = reserveSend({ mailboxId: "2", profileId: "co1", address: "fresh@example.com", limit: 10, now: recent });
    assert.equal(r1.ok, true);
    const blockedFresh = reserveSend({
      mailboxId: "2",
      profileId: "co1",
      address: "fresh@example.com",
      limit: 10,
      now: base,
    });
    assert.ok(!blockedFresh.ok);
    assert.match(blockedFresh.reason, /already in progress/);

    // A stale reservation (>15 min) is no longer "in progress", but still triggers cooldown...
    const r2 = reserveSend({ mailboxId: "2", profileId: "co1", address: "stale@example.com", limit: 10, now: stale });
    assert.ok(r2.ok);
    const blockedCooldown = reserveSend({
      mailboxId: "2",
      profileId: "co1",
      address: "stale@example.com",
      limit: 10,
      cooldownDays: 7,
      now: base,
    });
    assert.ok(!blockedCooldown.ok);
    assert.doesNotMatch(blockedCooldown.reason, /already in progress/);
    assert.match(blockedCooldown.reason, /recently/);
    assert.equal(lastSendEventAt("stale@example.com"), stale.toISOString());

    // ...and still counts toward the daily limit.
    assert.equal(await sentToday("2", base), 2);
    const blockedLimit = reserveSend({
      mailboxId: "2",
      profileId: "co1",
      address: "other@example.com",
      limit: 2,
      now: base,
    });
    assert.ok(!blockedLimit.ok);
    assert.match(blockedLimit.reason, /limit of 2/);

    // With cooldown bypassed (skipCooldown) or disabled (cooldownDays: 0), a stale row does not block as in-flight.
    const allowedAfterStale = reserveSend({
      mailboxId: "2",
      profileId: "co1",
      address: "stale@example.com",
      limit: 10,
      cooldownDays: 0,
      now: base,
    });
    assert.equal(allowedAfterStale.ok, true);

    // An old stale row past the cooldown window on an earlier day is also allowed.
    const veryOld = new Date(base.getTime() - 10 * 86_400_000);
    database()
      .prepare(
        `INSERT INTO send_events (mailbox_id, profile_id, address, job_id, day, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'reserved', ?)`,
      )
      .run("2", "co1", "old@example.com", "old-job", dayKey(veryOld), veryOld.toISOString());
    const allowedOld = reserveSend({
      mailboxId: "2",
      profileId: "co1",
      address: "old@example.com",
      limit: 10,
      cooldownDays: 7,
      now: base,
    });
    assert.equal(allowedOld.ok, true);
  });
});

test("reserveSend with skipCooldown still blocks concurrent in-flight sends", async () => {
  await withIsolatedEnv(async () => {
    const now = new Date("2026-06-15T12:00:00.000Z");
    const first = reserveSend({
      mailboxId: "1",
      profileId: "me",
      address: "lead@example.com",
      limit: 10,
      skipCooldown: true,
      now,
    });
    assert.ok(first.ok);

    const second = reserveSend({
      mailboxId: "1",
      profileId: "me",
      address: "lead@example.com",
      limit: 10,
      skipCooldown: true,
      now: new Date(now.getTime() + 1000),
    });
    assert.ok(!second.ok);
    assert.match(second.reason, /already in progress/);

    // Releasing the first reservation allows a retry.
    releaseReservation(first.reservation.id, "simulated error");
    const third = reserveSend({
      mailboxId: "1",
      profileId: "me",
      address: "lead@example.com",
      limit: 10,
      skipCooldown: true,
      now: new Date(now.getTime() + 2000),
    });
    assert.equal(third.ok, true);
  });
});

function makeFakeImapClient(
  config: InboxConfig,
  options: {
    fail?: boolean;
    messages?: Array<{ uid: number; from: string; subject: string; date: Date; body: string }>;
    onLock?: (path: string, readOnly: boolean | undefined) => void;
  },
): ImapClientLike {
  const messages = options.messages ?? [];
  return {
    async connect() {
      if (options.fail) throw new Error(`connection refused for ${config.user}`);
    },
    async logout() {},
    async list() {
      return [{ path: "INBOX", flags: new Set<string>() }];
    },
    async getMailboxLock(path, lockOptions) {
      options.onLock?.(path, lockOptions?.readOnly);
      return { release() {} };
    },
    async *fetch() {
      for (const msg of messages) {
        yield {
          uid: msg.uid,
          envelope: {
            from: [{ address: msg.from }],
            subject: msg.subject,
            date: msg.date,
          },
        };
      }
    },
    async fetchOne(uid) {
      const msg = messages.find((m) => String(m.uid) === uid);
      if (!msg) return false;
      return {
        bodyStructure: { part: "1", type: "text/plain", encoding: "7bit", size: msg.body.length },
        headers: Buffer.from(""),
        envelope: { subject: msg.subject },
      };
    },
    async download(uid) {
      const msg = messages.find((m) => String(m.uid) === uid);
      return { content: Readable.from([Buffer.from(msg?.body ?? "", "utf8")]) };
    },
  };
}

test("scanConfiguredProfiles scans company mailboxes read-only, suppresses opt-outs, and isolates failures", async () => {
  await withIsolatedEnv(async () => {
    await createCompanyProfile({
      id: "co-fail",
      name: "Fail Co",
      company: { mailboxId: "2", senderName: "Fail", senderEmail: "fail@failco.example", services: ["Apps"] },
    });
    await createCompanyProfile({
      id: "co-ok",
      name: "Ok Co",
      company: { mailboxId: "3", senderName: "Ok", senderEmail: "ok@okco.example", services: ["Apps"] },
    });
    await store.upsertMany(
      [
        {
          id: "fail-lead",
          kind: "lead",
          ownerProfileId: "co-fail",
          company: "Target A",
          role: "",
          contactEmail: "a@target.example",
          status: "SENT",
          sentAt: "2026-06-01T00:00:00.000Z",
          addedAt: "2026-05-30T00:00:00.000Z",
        },
      ],
      {},
      "co-fail",
    );
    await store.upsertMany(
      [
        {
          id: "ok-lead",
          kind: "lead",
          ownerProfileId: "co-ok",
          company: "Target B",
          role: "",
          contactEmail: "optout@target.example",
          status: "SENT",
          sentAt: "2026-06-01T00:00:00.000Z",
          addedAt: "2026-05-30T00:00:00.000Z",
        },
      ],
      {},
      "co-ok",
    );

    const locks: Array<{ user: string; readOnly: boolean | undefined }> = [];
    inbox.setImapFactoryForTesting((config) => {
      if (config.user === "fail@failco.example") {
        return makeFakeImapClient(config, { fail: true });
      }
      return makeFakeImapClient(config, {
        onLock: (_path, readOnly) => locks.push({ user: config.user, readOnly }),
        messages: [
          {
            uid: 1,
            from: "optout@target.example",
            subject: "Re: Intro",
            date: new Date("2026-06-02T00:00:00.000Z"),
            body: "Please remove us from your list.",
          },
        ],
      });
    });

    const env: NodeJS.ProcessEnv = {
      SMTP2_HOST: "smtp.failco.example",
      SMTP2_USER: "fail@failco.example",
      SMTP2_PASS: "secret-pass-two",
      SMTP3_HOST: "smtp.okco.example",
      SMTP3_USER: "ok@okco.example",
      SMTP3_PASS: "secret-pass-three",
    };

    const errors: string[] = [];
    const result = await inbox.scanConfiguredProfiles({
      env,
      onError: (profileId) => errors.push(profileId),
    });

    assert.deepEqual(result.checked, ["co-ok"]);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0]!.profileId, "co-fail");
    assert.deepEqual(errors, ["co-fail"]);
    assert.deepEqual(locks, [{ user: "ok@okco.example", readOnly: true }]);
    assert.equal(suppression.isSuppressed("optout@target.example"), true);
  });
});
