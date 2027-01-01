import assert from "node:assert/strict";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { test } from "node:test";
import { sendCompanyMessage } from "../src/company-reply.js";
import { DEFAULT_PROFILE_ID, database } from "../src/db.js";
import * as followup from "../src/followup.js";
import * as mail from "../src/mail.js";
import { createCompanyProfile } from "../src/profiles.js";
import {
  STALE_RESERVATION_MS,
  applicationBlock,
  deliver,
  reserveSend,
  settleSends,
  unsettledSends,
  type SendPurpose,
} from "../src/sendguard.js";
import * as store from "../src/store.js";

const DAY = 86_400_000;
const later = (days: number) => new Date(Date.now() + days * DAY);

async function addJob(id: string, email: string, profileId = DEFAULT_PROFILE_ID): Promise<void> {
  await store.upsertMany(
    [{ id, company: id, role: "Engineer", contactEmail: email, status: "NEW", addedAt: new Date().toISOString() }],
    {},
    profileId,
  );
}

const reserve = (jobId: string, address: string, purpose: SendPurpose = "application", now = new Date()) =>
  reserveSend({ mailboxId: "1", profileId: "me", address, jobId, purpose, limit: 100, now });

/** What a killed process leaves behind: a reservation that nobody committed or released. */
function crashed(jobId: string, address: string, purpose: SendPurpose = "application"): void {
  const held = reserve(jobId, address, purpose, new Date(Date.now() - STALE_RESERVATION_MS - 1000));
  assert.ok(held.ok, held.ok ? "" : held.reason);
}

test("a mail cut off by a crash is never sent again until the person says it did not go", async () => {
  await addJob("crash-1", "hr@crash-one.example");
  crashed("crash-1", "hr@crash-one.example");

  // Long after the seven-day gap, which used to be the only thing in the way.
  const again = reserve("crash-1", "hr@crash-one.example", "application", later(30));
  assert.ok(!again.ok);
  assert.match(again.reason, /may already have gone .* Sent folder/);
  const job = (await store.get("crash-1"))!;
  assert.match((await applicationBlock(job, [job]))!, /may already have gone/);
  assert.equal(unsettledSends("me").get("crash-1")?.address, "hr@crash-one.example");

  assert.equal(settleSends("me", "crash-1", false), 1);
  assert.equal(unsettledSends("me").has("crash-1"), false);
  assert.ok(reserve("crash-1", "hr@crash-one.example").ok);
});

test("answering that it did go marks the job as sent when it was sent", async () => {
  await addJob("crash-2", "hr@crash-two.example");
  crashed("crash-2", "hr@crash-two.example");
  settleSends("me", "crash-2", true);
  const job = await store.get("crash-2");
  assert.equal(job?.status, "SENT");
  assert.ok(Date.now() - Date.parse(job!.sentAt!) >= STALE_RESERVATION_MS);
});

test("the job is marked sent in the same write as the send log", async () => {
  await addJob("atomic", "hr@atomic.example");
  await store.update("atomic", { lastError: "timeout", notes: "keep me" });
  const held = reserve("atomic", "hr@atomic.example");
  assert.ok(held.ok);
  // No store.update by the caller: a crash right after this line changes nothing.
  await deliver(held.reservation, async () => "<id@atomic.example>");
  const job = await store.get("atomic");
  assert.deepEqual([job?.status, job?.sentFrom, job?.lastError, job?.notes], ["SENT", "1", undefined, "keep me"]);

  // A job row put back to unsent by hand still cannot be mailed twice at the same address; a corrected address can.
  await store.update("atomic", { status: "DRAFTED", sentAt: undefined });
  const twice = reserve("atomic", "hr@atomic.example", "application", later(60));
  assert.ok(!twice.ok);
  assert.match(twice.reason, /a mail about this job already went to/);
  assert.ok(reserve("atomic", "careers@atomic.example", "application", later(60)).ok);
});

test("a follow-up cut off by a crash leaves the due list and does not go out twice", async () => {
  await addJob("nudge", "hr@nudge.example");
  await store.update("nudge", { status: "SENT", sentAt: new Date(Date.now() - 10 * DAY).toISOString() });
  const due = async () => (await followup.candidates()).some(({ job }) => job.id === "nudge");
  assert.equal(await due(), true);
  crashed("nudge", "hr@nudge.example", "followup");
  assert.equal(await due(), false);
  assert.equal(reserve("nudge", "hr@nudge.example", "followup").ok, false);
  assert.ok(reserve("nudge", "hr@nudge.example", "reply").ok, "a reply is not a second follow-up");
  settleSends("me", "nudge", true);
  assert.ok((await store.get("nudge"))?.followUpSentAt);
});

/** A mail server that ends the conversation in the way under test, once it has the whole letter or before. */
async function mailServer(ending: "drop-after-letter" | "refuse-letter" | "drop-before-letter" | "accept") {
  let letters = 0;
  const server = createServer((socket: Socket) => {
    let reading = false;
    let text = "";
    const say = (line: string) => socket.write(`${line}\r\n`);
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      text += chunk.toString();
      if (reading) {
        if (!text.includes("\r\n.\r\n")) return;
        letters++;
        reading = false;
        text = "";
        if (ending === "drop-after-letter") return void socket.destroy();
        return void say(ending === "accept" ? "250 queued" : "554 refused");
      }
      for (let end = text.indexOf("\r\n"); end >= 0; end = text.indexOf("\r\n")) {
        const command = text.slice(0, end).toUpperCase();
        text = text.slice(end + 2);
        if (command.startsWith("EHLO")) say("250-local\r\n250 AUTH PLAIN");
        else if (command.startsWith("AUTH")) say("235 ok");
        else if (command.startsWith("RCPT") && ending === "drop-before-letter") return void socket.destroy();
        else if (command === "DATA") {
          reading = true;
          say("354 go");
        } else say("250 ok");
      }
    });
    say("220 local");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, letters: () => letters, close: () => server.close() };
}

test("a connection lost after the letter was handed over counts as maybe sent; a refusal does not", async (t) => {
  await createCompanyProfile({
    id: "rec-co",
    name: "Rec Co",
    company: { name: "Rec Co", senderEmail: "sales@rec.invalid", mailboxId: "2" },
    facts: "Rec Co builds web apps.",
  });
  mail.setAddressChecker(async () => "ok");
  const statusOf = (jobId: string) =>
    database().prepare("SELECT status, error FROM send_events WHERE job_id = ? ORDER BY id DESC LIMIT 1").get(jobId);

  for (const [ending, status, message] of [
    ["drop-after-letter", "reserved", /may have been sent/],
    ["refuse-letter", "failed", /554 refused/],
    ["drop-before-letter", "failed", /closed|ECONNRESET/i],
    ["accept", "sent", undefined],
  ] as const) {
    const server = await mailServer(ending);
    t.after(server.close);
    const id = `rec-${ending}`;
    await addJob(id, `hr@${ending}.example`, "rec-co");
    await store.update(id, { status: "SENT", sentAt: new Date(Date.now() - 10 * DAY).toISOString() }, "rec-co");
    const send = () =>
      sendCompanyMessage({
        profileId: "rec-co",
        jobId: id,
        kind: "followup",
        subject: "Re: Engineer",
        body: "Following up.",
        confirm: true,
        env: {
          ALLOW_SEND: "1",
          SMTP2_HOST: "127.0.0.1",
          SMTP2_PORT: String(server.port),
          SMTP2_SECURE: "false",
          SMTP2_USER: "sales@rec.invalid",
          SMTP2_PASS: "local-fake-secret",
          SMTP2_FROM: "sales@rec.invalid",
        },
      });
    if (message) await assert.rejects(send(), message);
    else await send();
    assert.equal(statusOf(id)?.status, status, ending);
    assert.equal(server.letters(), ending === "drop-before-letter" ? 0 : 1);
    // Known at once, without waiting for the reservation to grow old.
    assert.equal(unsettledSends("rec-co").has(id), ending === "drop-after-letter");
    assert.equal(Boolean((await store.get(id, "rec-co"))?.followUpSentAt), ending === "accept");
  }
});

test("an attachment that cannot be read fails the send at once, and it is not called sent", async (t) => {
  const server = await mailServer("accept");
  t.after(server.close);
  const env = {
    ALLOW_SEND: "1",
    SMTP_HOST: "127.0.0.1",
    SMTP_PORT: String(server.port),
    SMTP_SECURE: "false",
    SMTP_USER: "me@self.invalid",
    SMTP_PASS: "local-fake-secret",
  };
  const letter = {
    account: "1",
    from: "me@self.invalid",
    to: "me@self.invalid",
    subject: "Test",
    text: "Hello",
    attachments: [{ filename: "cv.pdf", path: "/nowhere/cv.pdf" }],
  } as mail.PreparedMessage;
  await assert.rejects(mail.send(letter, env, "me"), (error: mail.SendError) => !error.maybeSent && /ENOENT/.test(error.message));
  assert.equal(server.letters(), 0);
  assert.ok(await mail.send({ ...letter, attachments: [] }, env, "me"));
});
