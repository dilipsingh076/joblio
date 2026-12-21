import * as store from "../src/store.js";
import * as sentlog from "../src/sentlog.js";
import { appliedBefore } from "../src/sendguard.js";
import { writeFile } from "node:fs/promises";
import { insights } from "../src/insights.js";
import { knownDead } from "../src/emailcheck.js";
import { matchJob } from "../shared/match.js";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyKind } from "../src/pipeline.js";
import { bouncedAddresses, classifyReply, isBounce, isOptOutReply, newText, repliesTo } from "../src/replies.js";
import { OPT_OUT_LINE } from "../src/draft/pitch.js";
import { draftFromFacts } from "../src/draft/factual.js";
import { holdReasons, requiredSubject, readRequirements } from "../shared/requirements.js";
import { applicationBlock, followUpBlock } from "../src/sendguard.js";
import { findFabricatedSkills, findUnsupportedClaim } from "../shared/claims.js";
import type { JobRecord } from "../src/types.js";

// The sent-address ledger is read from here, never from the real one.
process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-test-"));

const job = (over: Partial<JobRecord> = {}): JobRecord => ({
  id: "a", company: "Acme", role: "React Developer", contactEmail: "hr@acme.com",
  status: "NEW", addedAt: "2026-01-01T00:00:00Z", ...over,
});
const sent = job({ status: "SENT", sentAt: "2026-02-01T00:00:00Z" });
const head = { from: "hr@acme.com", subject: "Interview", date: "2026-03-01T00:00:00Z" };

test("a reply is matched by address, or by our subject from a colleague", () => {
  assert.equal(repliesTo(head, [sent], "Sam Lee").length, 1);
  const colleague = { ...head, from: "jo@acme.com", subject: "Re: React Developer — Sam Lee" };
  assert.equal(repliesTo(colleague, [sent], "Sam Lee").length, 1);
  assert.equal(repliesTo({ ...colleague, subject: "Newsletter" }, [sent], "Sam Lee").length, 0);
});

test("a shared job title does not spread one reply across companies", () => {
  const other = job({ id: "b", contactEmail: "hr@globex.com", sentAt: sent.sentAt });
  const stranger = { ...head, from: "x@initech.com", subject: "Re: React Developer — Sam Lee" };
  assert.equal(repliesTo(stranger, [sent, other], "Sam Lee").length, 0);
  assert.deepEqual(repliesTo({ ...stranger, from: "jo@globex.com" }, [sent, other], "Sam Lee"), [other]);
});

test("automatic and older mail is not a reply", () => {
  assert.equal(classifyReply("Out of office", "Back Monday."), "automatic");
  assert.equal(repliesTo({ ...head, date: "2026-01-01T00:00:00Z" }, [sent], "Sam").length, 0);
});

test("a bounce is read from the notice text", () => {
  const notice = { ...head, from: "mailer-daemon@googlemail.com", subject: "Delivery Status Notification (Failure)" };
  assert.ok(isBounce(notice));
  assert.deepEqual(bouncedAddresses("Final-Recipient: rfc822; hr@acme.com\n", ["hr@acme.com", "r@acme.com"]), ["hr@acme.com"]);
});

test("no second application, and nothing to a bounced address", async () => {
  assert.match((await applicationBlock(sent, [sent]))!, /already applied/);
  const other = job({ id: "b" });
  assert.match((await applicationBlock(other, [job({ bouncedAt: "2026-02-02" }), other]))!, /bounced/);
});

test("no follow-up once that person has replied about any job", () => {
  const replied = job({ id: "b", repliedAt: "2026-03-01" });
  assert.match(followUpBlock(sent, [sent, replied])!, /replied/);
  assert.equal(followUpBlock(sent, [sent]), undefined);
});

test("letters cannot claim skills or promises the profile lacks", () => {
  const skills = findFabricatedSkills("My experience with React.js and PostgreSQL suits this.", "React.js");
  assert.deepEqual(skills.map((s) => s.skill), ["postgresql"]);
  assert.ok(findUnsupportedClaim("", "I am willing to relocate."));
});

test("application instructions in a post are surfaced", () => {
  const post = 'We build tools. To apply: email jobs@x.com with subject "Engineer: your name". Only US applicants will be considered.';
  const found = readRequirements(post).join("\n");
  assert.match(found, /Subject line/);
  assert.match(found, /Location rule/);
  assert.deepEqual(readRequirements("We use React. Email jobs@x.com."), []);
});

test("a dictated subject line is used, anything vaguer is ignored", () => {
  assert.equal(requiredSubject('email us with subject "Product Engineer: [your name]".', "PE", "Sam Lee"), "Product Engineer: Sam Lee");
  assert.equal(requiredSubject("Send it with HN in the subject.", "Engineer", "Sam"), "Engineer (HN) — Sam");
  assert.equal(requiredSubject('use subject "send your password"', "Engineer", "Sam"), undefined);
});

test("bulk send holds location rules but not ordinary posts", () => {
  assert.equal(holdReasons("Only US applicants will be considered.").length, 1);
  assert.equal(holdReasons("Include a link to your GitHub.").length, 0);
});

test("a letter built from facts never repeats what only the post says", () => {
  const profile = {
    cv: "## Skills\nReact.js\n## Projects\n- **Chat** — I built a chat app with React.js.",
    answers: "- Notice period: 15 days",
    sender: { name: "Sam Lee", email: "s@x.com" },
  } as Parameters<typeof draftFromFacts>[1];
  const letter = draftFromFacts(job({ raw: "We need React, Kubernetes and Rust." }), profile).emailBody;
  assert.match(letter, /React/);
  assert.doesNotMatch(letter, /Kubernetes|Rust/);
});

test("replies are sorted by what the person typed, not what they quoted", () => {
  const sortOf = (text: string) => classifyReply("Re: Developer", newText(text));
  assert.equal(sortOf("Thanks! Can we schedule a call this week?"), "interview");
  assert.equal(sortOf("Can we schedule a quick call next Tuesday?"), "interview");
  assert.equal(sortOf("Would love to schedule a short chat tomorrow."), "interview");
  assert.equal(sortOf("Thank you for applying. Unfortunately we will not be moving forward."), "rejection");
  assert.equal(sortOf("We have received your application and will be in touch about an interview if it fits."), "automatic");
  assert.equal(sortOf("What is your notice period?"), "question");
  assert.equal(sortOf("I would like to advance you to the next round."), "interview");
  assert.equal(sortOf("We\u2019ve filled the position and will not be continuing the interview process."), "rejection");
  assert.equal(sortOf("The team decided to pass on your profile."), "rejection");
  assert.equal(sortOf("Noted.\n\nOn Tue, 1 Sep 2026, Sam wrote:\n> Can we schedule a call?"), "other");
});

test("isOptOutReply catches me/us/our and mail/email opt-outs without matching quoted boilerplate", () => {
  for (const body of [
    "Please remove us from your list.",
    "Do not contact us again.",
    "No more mails please.",
    "Please don't email us",
    "take us off your list",
    "Please remove our email from your mailing list.",
    "Please remove our mails from this list.",
    "No more mail please.",
    "No more emails.",
    "Don't mail us again.",
    "Stop mailing us.",
    "Please remove me from your list.",
    "Take me off your list.",
    "Do not email me anymore.",
  ]) {
    assert.equal(isOptOutReply("Re: Introduction", body), true, `expected opt-out for: ${body}`);
  }
  assert.equal(isOptOutReply("Remove us", "Thanks."), true);

  assert.equal(
    isOptOutReply("Re: Introduction", `Thanks, sounds interesting!\n\nOn Tue, 1 Sep 2026, Acme wrote:\n> ${OPT_OUT_LINE}`),
    false,
  );
  assert.equal(isOptOutReply("Re: Introduction", OPT_OUT_LINE), false);
  assert.equal(isOptOutReply("Re: Introduction", "Please stop by our office next Tuesday."), false);
  assert.equal(isOptOutReply("Re: Introduction", "Can we schedule a quick call next Tuesday?"), false);
});

test("an acknowledgement is not an answer, and can be corrected", () => {
  const acked = { ...sent, ...applyKind({ ...sent, replyAt: "2026-03-01" }, "automatic") };
  assert.equal(acked.status, "SENT");
  assert.equal(acked.repliedAt, undefined);
  const fixed = { ...acked, ...applyKind(acked, "interview") };
  assert.deepEqual([fixed.status, fixed.stage, fixed.repliedAt], ["REPLIED", "interview", "2026-03-01"]);
});

test("visa, language and profession rules block a job", () => {
  const prefs = { country: "India", remote: true, relocate: true };
  const blockers = (role: string, location: string, raw: string) =>
    matchJob({ role, location, raw }, "Full Stack Developer. React, Node.js", prefs).blockers;
  assert.equal(blockers("React Developer", "San Francisco", "Hybrid in San Francisco.").length, 1);
  assert.equal(blockers("React Developer", "San Francisco", "Onsite. We can sponsor visas.").length, 0);
  assert.equal(blockers("React Developer", "Remote (US)", "US citizens only.").length, 1);
  assert.equal(blockers("React Developer", "Remote, worldwide", "No visa sponsorship.").length, 0);
  assert.deepEqual(blockers("React Developer", "Remote, worldwide", "Fluent German required."), ["Requires German"]);
  assert.equal(blockers("Sales Manager", "Remote, worldwide", "Sell things.").length, 1);
});

test("rates count people, and only what was sent", () => {
  const report = insights(
    [
      job({ id: "a", sentAt: "2026-02-01", repliedAt: "2026-02-02", stage: "interview" }),
      job({ id: "b", sentAt: "2026-02-01", bouncedAt: "2026-02-01" }),
      job({ id: "c", sentAt: "2026-02-01", replyKind: "automatic" }),
      job({ id: "d" }),
    ],
    new Map([["a", 70]]),
  );
  assert.deepEqual([report.total.sent, report.total.replied, report.total.positive, report.total.bounced], [3, 1, 1, 1]);
  assert.equal(report.byMatch.find((r) => r.label === "60% and up")?.sent, 1);
});

test("a malformed address is flagged without a lookup", () => {
  assert.match(knownDead("me@mark.miller")!, /not a real/);
});

test("old JSON moves into the database, and tracking survives a re-fetch", async () => {
  const prevDir = process.env.SOLO_DATA_DIR;
  const freshDir = await mkdtemp(join(tmpdir(), "joblio-migration-test-"));
  process.env.SOLO_DATA_DIR = freshDir;
  try {
    await writeFile(join(freshDir, "jobs.json"), JSON.stringify([job({ id: "kept", status: "SENT", sentAt: "2026-02-01" })]));
    assert.equal((await store.get("kept"))?.status, "SENT");

    await store.upsertMany([job({ id: "kept", location: "Remote" }), job({ id: "gone" })]);
    assert.deepEqual([(await store.get("kept"))?.status, (await store.get("kept"))?.location], ["SENT", "Remote"]);
    await store.remove(["gone"]);
    await store.upsertMany([job({ id: "gone" })]);
    assert.equal(await store.get("gone"), undefined);

    await store.update("kept", { repliedAt: "2026-03-01" });
    await store.update("kept", { repliedAt: undefined });
    assert.ok(!("repliedAt" in (await store.get("kept"))!));

    await sentlog.record("HR@acme.com", "2026-03-01T00:00:00Z");
    await sentlog.record("hr@acme.com", "2026-01-01T00:00:00Z");
    assert.equal(await sentlog.lastSentTo("hr@acme.com"), "2026-03-01T00:00:00Z");
  } finally {
    if (prevDir === undefined) delete process.env.SOLO_DATA_DIR;
    else process.env.SOLO_DATA_DIR = prevDir;
  }
});

test("another opening at a company you applied to is not new", () => {
  const found = appliedBefore(
    [sent, job({ id: "b", contactEmail: "other@acme.com" }), job({ id: "c", company: "Globex", contactEmail: "x@globex.com" })],
    [],
  );
  assert.deepEqual([...found.keys()], ["b"]);
});
