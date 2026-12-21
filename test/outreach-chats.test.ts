import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildChatEntries } from "../shared/outreach-chats.js";
import {
  InboxError,
  fetchOutreachThread,
  resolveThreadRequest,
  setImapFactoryForTesting,
  type ImapClientLike,
} from "../src/inbox.js";

function makeFakeImap(
  messages: Array<{
    uid: number;
    from: string;
    to: string;
    subject: string;
    date: string;
    text: string;
  }>,
  openedReadOnly: Array<{ folder: string; readOnly?: boolean }>,
): ImapClientLike {
  return {
    async connect() {},
    async logout() {},
    async list() {
      return [{ path: "[Gmail]/All Mail", specialUse: "\\All", flags: new Set() }];
    },
    async getMailboxLock(path, options) {
      openedReadOnly.push({ folder: path, readOnly: options?.readOnly });
      return { release() {} };
    },
    async *fetch() {
      for (const msg of messages) {
        yield {
          uid: msg.uid,
          envelope: {
            from: [{ address: msg.from }],
            to: [{ address: msg.to }],
            subject: msg.subject,
            date: new Date(msg.date),
          },
        };
      }
    },
    async fetchOne(uid) {
      const found = messages.find((m) => String(m.uid) === uid);
      if (!found) return false;
      return {
        bodyStructure: { part: "1", type: "text/plain" } as never,
        headers: Buffer.from(""),
      };
    },
    async download(uid) {
      const found = messages.find((m) => String(m.uid) === uid);
      return {
        content: (async function* () {
          yield Buffer.from(found?.text ?? "", "utf8");
        })(),
      };
    },
  };
}

test("buildChatEntries merges sent outreach contacts for personal profile only and deduplicates by email", () => {
  const jobs = [
    {
      id: "job-1",
      company: "Acme Corp",
      role: "Senior Engineer",
      contactEmail: "hr@acme.example",
      sentAt: "2026-04-10T10:00:00.000Z",
    },
    {
      id: "job-unsent",
      company: "Draft Co",
      role: "Backend Dev",
      contactEmail: "draft@co.example",
    },
  ];
  const outreachContacts = [
    {
      email: "HR@ACME.EXAMPLE",
      name: "Alice",
      company: "Acme Corp",
      status: "sent",
      sentAt: "2026-04-12T10:00:00.000Z",
    },
    {
      email: "founder@orbit.example",
      name: "Bob",
      company: "Orbit Labs",
      status: "replied",
      sentAt: "2026-04-11T10:00:00.000Z",
    },
    {
      email: "solo@example.com",
      status: "sent",
      sentAt: "2026-04-09T10:00:00.000Z",
    },
    {
      email: "pending@never.example",
      company: "Pending Co",
      status: "pending",
    },
    {
      email: "FOUNDER@ORBIT.EXAMPLE",
      company: "Orbit Duplicate",
      status: "sent",
      sentAt: "2026-04-08T10:00:00.000Z",
    },
  ];

  const personal = buildChatEntries(jobs, outreachContacts, false);
  assert.deepEqual(
    personal.map((e) => ({ kind: e.kind, id: e.id, title: e.title })),
    [
      { kind: "outreach", id: "outreach:founder@orbit.example", title: "Orbit Labs" },
      { kind: "job", id: "job-1", title: "Acme Corp" },
      { kind: "outreach", id: "outreach:solo@example.com", title: "solo@example.com" },
    ],
  );

  // Company profile never sees outreach entries.
  const company = buildChatEntries(jobs, outreachContacts, true);
  assert.deepEqual(
    company.map((e) => ({ kind: e.kind, id: e.id })),
    [{ kind: "job", id: "job-1" }],
  );
});

test("fetchOutreachThread and resolveThreadRequest return sent bubble plus read-only replies and block company profiles", async () => {
  const prevData = process.env.SOLO_DATA_DIR;
  const dir = await mkdtemp(join(tmpdir(), "joblio-outreach-thread-"));
  process.env.SOLO_DATA_DIR = dir;

  await writeFile(
    join(dir, "outreach.json"),
    JSON.stringify({
      attachCv: false,
      message: {
        subject: "Exploring opportunities at {company}",
        body: "Hi {name},\n\nReaching out to {company}.",
      },
      contacts: [
        {
          email: "founder@orbit.example",
          name: "bob",
          company: "Orbit Labs",
          status: "replied",
          sentAt: "2026-04-11T10:00:00.000Z",
        },
        {
          email: "unsent@orbit.example",
          name: "Eve",
          company: "Orbit Labs",
          status: "pending",
        },
      ],
    }),
    "utf8",
  );

  const openedReadOnly: Array<{ folder: string; readOnly?: boolean }> = [];
  const env: NodeJS.ProcessEnv = {
    SMTP_HOST: "smtp.gmail.com",
    SMTP_USER: "me@gmail.com",
    SMTP_PASS: "app-password",
  };

  setImapFactoryForTesting(() =>
    makeFakeImap(
      [
        {
          uid: 101,
          from: "founder@orbit.example",
          to: "me@gmail.com",
          subject: "Re: Exploring opportunities at Orbit Labs",
          date: "2026-04-11T14:00:00.000Z",
          text: "Thanks for reaching out, let us chat next week.",
        },
      ],
      openedReadOnly,
    ),
  );

  try {
    const result = await resolveThreadRequest({ outreachEmail: "FOUNDER@orbit.example" }, "me", env);
    assert.equal(openedReadOnly.length, 1);
    assert.equal(openedReadOnly[0]?.readOnly, true);
    assert.equal(result.messages.length, 2);
    assert.equal(result.messages[0]?.direction, "out");
    assert.equal(result.messages[0]?.subject, "Exploring opportunities at Orbit Labs");
    assert.equal(result.messages[0]?.text, "Hi Bob,\n\nReaching out to Orbit Labs.");
    assert.equal(result.messages[1]?.direction, "in");
    assert.equal(result.messages[1]?.text, "Thanks for reaching out, let us chat next week.");

    // If IMAP already holds the same sent outreach email within 1 hour, do not duplicate it.
    setImapFactoryForTesting(() =>
      makeFakeImap(
        [
          {
            uid: 100,
            from: "me@gmail.com",
            to: "founder@orbit.example",
            subject: "Exploring opportunities at Orbit Labs",
            date: "2026-04-11T10:00:30.000Z",
            text: "Hi Bob,\n\nReaching out to Orbit Labs.",
          },
          {
            uid: 101,
            from: "founder@orbit.example",
            to: "me@gmail.com",
            subject: "Re: Exploring opportunities at Orbit Labs",
            date: "2026-04-11T14:00:00.000Z",
            text: "Sounds great!",
          },
        ],
        openedReadOnly,
      ),
    );
    const deduped = await fetchOutreachThread("founder@orbit.example", "me", env);
    assert.equal(deduped.messages.length, 2);
    assert.equal(deduped.messages[0]?.direction, "out");
    assert.equal(deduped.messages[1]?.direction, "in");

    // Unconfigured mailbox still returns our sent outreach message bubble.
    const noMail = await fetchOutreachThread("founder@orbit.example", "me", {});
    assert.equal(noMail.messages.length, 1);
    assert.equal(noMail.messages[0]?.direction, "out");

    // Unsent or unknown contact returns 404.
    await assert.rejects(
      () => fetchOutreachThread("unsent@orbit.example", "me", env),
      (err: unknown) => err instanceof InboxError && err.status === 404,
    );

    // Company profile is refused with 403.
    await assert.rejects(
      () => resolveThreadRequest({ outreachEmail: "founder@orbit.example" }, "co1", env),
      (err: unknown) => err instanceof InboxError && err.status === 403,
    );
  } finally {
    setImapFactoryForTesting(undefined);
    if (prevData === undefined) delete process.env.SOLO_DATA_DIR;
    else process.env.SOLO_DATA_DIR = prevData;
  }
});
