import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SEEN_REPLIES_STORAGE_KEY,
  collectNewReplies,
  formatUnreadTitle,
  isNotifiableReply,
  loadSeenReplies,
  replyCompanyName,
  replyKey,
  saveSeenReplies,
  type ReplyMatchLike,
} from "../web/src/replyNotifications.js";

function makeReply(overrides: Partial<ReplyMatchLike> = {}): ReplyMatchLike {
  return {
    jobId: "job-1",
    role: "Software Engineer",
    address: "hiring@acme.test",
    kind: "reply",
    subject: "Re: Application",
    from: "alice@acme.test",
    date: "2026-06-01T10:00:00.000Z",
    uid: 42,
    replyKind: "interview",
    ...overrides,
  };
}

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    raw: map,
  };
}

test("replyKey scopes by profile, jobId, and uid with date fallback", () => {
  const withUid = makeReply({ uid: 101, date: "2026-06-01T10:00:00.000Z" });
  const withoutUid = makeReply({ uid: 0, date: "2026-06-01T12:00:00.000Z" });

  assert.equal(replyKey("me", withUid), "me::job-1::uid:101");
  assert.equal(replyKey("acme", withUid), "acme::job-1::uid:101");
  assert.notEqual(replyKey("me", withUid), replyKey("acme", withUid));
  assert.equal(replyKey("me", withoutUid), "me::job-1::date:2026-06-01T12:00:00.000Z");
});

test("isNotifiableReply ignores bounces and automatic acknowledgements", () => {
  assert.equal(isNotifiableReply({ kind: "reply", replyKind: "interview" }), true);
  assert.equal(isNotifiableReply({ kind: "reply", replyKind: "question" }), true);
  assert.equal(isNotifiableReply({ kind: "reply", replyKind: "other" }), true);
  assert.equal(isNotifiableReply({ kind: "reply", replyKind: "rejection" }), true);
  assert.equal(isNotifiableReply({ kind: "reply", replyKind: undefined }), true);
  assert.equal(isNotifiableReply({ kind: "reply", replyKind: "automatic" }), false);
  assert.equal(isNotifiableReply({ kind: "bounce", replyKind: "other" }), false);
});

test("collectNewReplies records keys silently on first run, then notifies only unseen real replies", () => {
  const firstReply = makeReply({ jobId: "j1", uid: 1 });
  const autoReply = makeReply({ jobId: "j2", uid: 2, replyKind: "automatic" });
  const bounce = makeReply({ jobId: "j3", uid: 3, kind: "bounce" });

  const first = collectNewReplies(
    [{ profileId: "me", replies: [firstReply, autoReply, bounce] }],
    null,
  );
  assert.equal(first.isFirstRun, true);
  assert.deepEqual(first.newReplies, []);
  assert.deepEqual([...first.nextSeenKeys], ["me::j1::uid:1"]);

  const storage = memoryStorage();
  saveSeenReplies(first.nextSeenKeys, storage);
  assert.ok(storage.raw.has(SEEN_REPLIES_STORAGE_KEY));

  const loaded = loadSeenReplies(storage);
  assert.ok(loaded !== null);

  const newCompanyReply = makeReply({ jobId: "j4", uid: 9, replyKind: "question" });
  const second = collectNewReplies(
    [
      { profileId: "me", replies: [firstReply, autoReply, bounce] },
      { profileId: "company-1", replies: [newCompanyReply, newCompanyReply] },
    ],
    loaded,
  );
  assert.equal(second.isFirstRun, false);
  assert.equal(second.newReplies.length, 1);
  assert.equal(second.newReplies[0]?.profileId, "company-1");
  assert.equal(second.newReplies[0]?.match.jobId, "j4");
  assert.deepEqual([...second.nextSeenKeys].sort(), ["company-1::j4::uid:9", "me::j1::uid:1"]);
});

test("loadSeenReplies returns null when missing or corrupt", () => {
  const empty = memoryStorage();
  assert.equal(loadSeenReplies(empty), null);
  empty.setItem(SEEN_REPLIES_STORAGE_KEY, "{not json");
  assert.equal(loadSeenReplies(empty), null);
  empty.setItem(SEEN_REPLIES_STORAGE_KEY, JSON.stringify({ nope: true }));
  assert.equal(loadSeenReplies(empty), null);
});

test("replyCompanyName and formatUnreadTitle format labels cleanly", () => {
  assert.equal(replyCompanyName(makeReply(), "Acme Labs"), "Acme Labs");
  assert.equal(replyCompanyName(makeReply({ role: "Backend Dev" }), "  "), "Backend Dev");
  assert.equal(replyCompanyName(makeReply({ role: "", from: "hr@co.test" })), "hr@co.test");
  assert.equal(formatUnreadTitle("Joblio", 0), "Joblio");
  assert.equal(formatUnreadTitle("Joblio", 3), "(3) Joblio");
});
