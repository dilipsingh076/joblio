import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { MessageStructureObject } from "imapflow";
import { fetchThread, setImapFactoryForTesting, type ImapClientLike } from "../src/inbox.js";
import { createCompanyProfile } from "../src/profiles.js";
import * as store from "../src/store.js";

interface FakeMessage {
  uid: number;
  from: string;
  to: string;
  subject: string;
  date: string;
  body: string;
  headers?: string;
}

const TEST_ENV: NodeJS.ProcessEnv = {
  SMTP2_HOST: "smtp.gmail.com",
  SMTP2_USER: "team@acme-co.test",
  SMTP2_PASS: "qwertyuiopasdfgh",
  SMTP2_FROM: "team@acme-co.test",
};

function makeFakeImap(
  folders: Record<string, FakeMessage[]>,
  locks: Array<{ path: string; readOnly?: boolean; released: boolean }>,
): ImapClientLike {
  let activeFolder = "";
  const allByUid = new Map<number, FakeMessage>();
  for (const list of Object.values(folders)) {
    for (const msg of list) allByUid.set(msg.uid, msg);
  }
  return {
    async connect() {},
    async logout() {},
    async list() {
      return [
        { path: "INBOX", flags: new Set<string>() },
        { path: "Sent", specialUse: "\\Sent", flags: new Set<string>() },
        { path: "Drafts", specialUse: "\\Drafts", flags: new Set<string>() },
      ];
    },
    async getMailboxLock(path, options) {
      activeFolder = path;
      const record = { path, readOnly: options?.readOnly, released: false };
      locks.push(record);
      return {
        release() {
          record.released = true;
        },
      };
    },
    async *fetch() {
      for (const msg of folders[activeFolder] ?? []) {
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
      const msg = allByUid.get(Number(uid));
      if (!msg) return false;
      return {
        bodyStructure: { type: "text/plain", part: "1" } as unknown as MessageStructureObject,
        headers: Buffer.from(msg.headers ?? "", "utf8"),
      };
    },
    async download(uid) {
      const msg = allByUid.get(Number(uid));
      const text = msg?.body ?? "";
      return {
        content: (async function* () {
          yield Buffer.from(text, "utf8");
        })(),
      };
    },
  };
}

test("fetchThread orders messages oldest first, sets directions, excludes unrelated addresses, and opens read-only", async () => {
  const prevData = process.env.SOLO_DATA_DIR;
  const prevProfile = process.env.SOLO_PROFILE_DIR;
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-thread-data-"));
  process.env.SOLO_PROFILE_DIR = await mkdtemp(join(tmpdir(), "joblio-thread-profile-"));

  try {
    await createCompanyProfile({
      id: "acme-co",
      name: "Acme Co",
      company: {
        name: "Acme Co",
        mailboxId: "2",
        senderEmail: "team@acme-co.test",
      },
      facts: "Services: web development.",
    });

    await store.upsertMany(
      [
        {
          id: "job-thread-1",
          kind: "lead",
          ownerProfileId: "acme-co",
          company: "Globex",
          role: "Portal Build",
          contactEmail: "hiring@globex.test",
          status: "REPLIED",
          addedAt: "2026-03-01T09:00:00.000Z",
          sentAt: "2026-03-01T10:00:00.000Z",
          replyFrom: "alice@globex.test",
        },
      ],
      {},
      "acme-co",
    );

    const locks: Array<{ path: string; readOnly?: boolean; released: boolean }> = [];
    const folders: Record<string, FakeMessage[]> = {
      // Intentionally out of chronological order across INBOX and Sent.
      INBOX: [
        {
          uid: 103,
          from: "alice@globex.test",
          to: "team@acme-co.test",
          subject: "Re: Portal Build",
          date: "2026-03-03T12:00:00.000Z",
          body: "Tuesday at 4 works for us.",
        },
        {
          uid: 104,
          from: "stranger@other.test",
          to: "team@acme-co.test",
          subject: "Unrelated pitch",
          date: "2026-03-02T15:00:00.000Z",
          body: "Ignore me.",
        },
        {
          uid: 102,
          from: "hiring@globex.test",
          to: "team@acme-co.test",
          subject: "Re: Portal Build",
          date: "2026-03-02T09:00:00.000Z",
          body: "Thanks for reaching out.",
          headers: "auto-submitted: auto-replied\r\n",
        },
      ],
      Sent: [
        {
          uid: 202,
          from: "team@acme-co.test",
          to: "someone@unrelated.test",
          subject: "Other application",
          date: "2026-03-01T14:00:00.000Z",
          body: "Should not appear.",
        },
        {
          uid: 201,
          from: "team@acme-co.test",
          to: "hiring@globex.test",
          subject: "Portal Build",
          date: "2026-03-01T10:00:00.000Z",
          body: "Hello, we can build your portal.",
        },
      ],
    };

    setImapFactoryForTesting(() => makeFakeImap(folders, locks));
    const { messages } = await fetchThread("job-thread-1", "acme-co", TEST_ENV);

    assert.deepEqual(
      messages.map((m) => ({
        direction: m.direction,
        from: m.from,
        to: m.to,
        date: m.date,
        text: m.text,
        automatic: m.automatic,
      })),
      [
        {
          direction: "out",
          from: "team@acme-co.test",
          to: "hiring@globex.test",
          date: "2026-03-01T10:00:00.000Z",
          text: "Hello, we can build your portal.",
          automatic: false,
        },
        {
          direction: "in",
          from: "hiring@globex.test",
          to: "team@acme-co.test",
          date: "2026-03-02T09:00:00.000Z",
          text: "Thanks for reaching out.",
          automatic: true,
        },
        {
          direction: "in",
          from: "alice@globex.test",
          to: "team@acme-co.test",
          date: "2026-03-03T12:00:00.000Z",
          text: "Tuesday at 4 works for us.",
          automatic: false,
        },
      ],
    );

    assert.deepEqual(
      locks.map((l) => l.path),
      ["INBOX", "Sent"],
    );
    assert.ok(locks.every((l) => l.readOnly === true));
    assert.ok(locks.every((l) => l.released === true));
  } finally {
    setImapFactoryForTesting(undefined);
    if (prevData === undefined) delete process.env.SOLO_DATA_DIR;
    else process.env.SOLO_DATA_DIR = prevData;
    if (prevProfile === undefined) delete process.env.SOLO_PROFILE_DIR;
    else process.env.SOLO_PROFILE_DIR = prevProfile;
  }
});
