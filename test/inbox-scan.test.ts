import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, test } from "node:test";
import { database } from "../src/db.js";
import * as inbox from "../src/inbox.js";
import type { ImapClientLike, InboxConfig } from "../src/inbox.js";
import { explainImapError } from "../src/mailboxes.js";
import * as store from "../src/store.js";

const HELD = "3 NO [ALERT] Too many simultaneous connections. (Failure)";
const env: NodeJS.ProcessEnv = {
  SMTP_HOST: "smtp.gmail.com",
  SMTP_USER: "first@example.com",
  SMTP_PASS: "qwkzvbnmtyplhgfd",
  SMTP2_HOST: "smtp.second.example",
  SMTP2_USER: "second@example.com",
  SMTP2_PASS: "second-secret-pass",
};

/** What ImapFlow throws when the server refuses a login. */
const refusal = (response: string, code?: string) =>
  Object.assign(new Error("Command failed"), { authenticationFailed: true, response, serverResponseCode: code });

async function seed() {
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-scan-data-"));
  process.env.SOLO_PROFILE_DIR = await mkdtemp(join(tmpdir(), "joblio-scan-profile-"));
  database();
  await store.upsertMany([
    {
      id: "asked",
      kind: "job",
      company: "Target",
      role: "Engineer",
      contactEmail: "hr@target.example",
      status: "SENT",
      sentAt: "2026-06-01T00:00:00.000Z",
      addedAt: "2026-05-30T00:00:00.000Z",
    } as never,
  ]);
}

/** `refuse` maps a mailbox to the error its login ends with. Counts logins and closed connections. */
function fakeMailboxes(refuse: Record<string, Error>) {
  const opened: string[] = [];
  const closed: string[] = [];
  inbox.setImapFactoryForTesting(
    (config: InboxConfig): ImapClientLike => ({
      async connect() {
        opened.push(config.user);
        if (refuse[config.user]) throw refuse[config.user];
      },
      async logout() {
        closed.push(config.user);
      },
      async list() {
        return [{ path: "INBOX", flags: new Set<string>() }];
      },
      async getMailboxLock() {
        return { release() {} };
      },
      async *fetch() {
        yield {
          uid: 7,
          envelope: {
            from: [{ address: "hr@target.example" }],
            subject: "Re: Engineer",
            date: new Date("2026-06-03T00:00:00.000Z"),
          },
        };
      },
      async fetchOne() {
        return { bodyStructure: { type: "text/plain", part: "1" } as never, headers: "" };
      },
      async download() {
        return { content: Readable.from([Buffer.from("Are you free for a call on Monday?")]) };
      },
    }),
  );
  return { opened, closed };
}

afterEach(() => inbox.setImapFactoryForTesting(undefined));

test("one mailbox that cannot be read does not hide a reply in another, and the scan says which one failed", async () => {
  await seed();
  const { opened, closed } = fakeMailboxes({ "first@example.com": refusal(HELD) });

  const result = await inbox.scan({ env });
  assert.deepEqual(opened, ["first@example.com", "second@example.com"]);
  assert.equal(result.replies.length, 1);
  assert.equal((await store.get("asked"))!.status, "REPLIED");
  assert.equal(result.failed?.length, 1);
  assert.match(result.failed![0]!, /first@example\.com/);
  assert.match(result.failed![0]!, /Too many simultaneous connections/);
  assert.match(inbox.lastScan()!.error ?? "", /first@example\.com/);
  // A refused login must not leave its connection open: it would use up the mailbox's limit.
  assert.deepEqual(closed, opened);

  const errors: string[] = [];
  const all = await inbox.scanConfiguredProfiles({ env, onError: (_id, error) => errors.push(error.message) });
  assert.deepEqual(all.checked, ["me"]);
  assert.equal(errors.length, 1);
});

test("a scan where no mailbox could be read fails with the server's own reason, and never shows the password", async () => {
  await seed();
  const { opened, closed } = fakeMailboxes({
    "first@example.com": refusal("NO [AUTHENTICATIONFAILED] Invalid credentials for qwkzvbnmtyplhgfd (Failure)", "AUTHENTICATIONFAILED"),
    "second@example.com": Object.assign(new Error("getaddrinfo ENOTFOUND imap.second.example"), { code: "ENOTFOUND" }),
  });
  await assert.rejects(inbox.scan({ env }), (error: Error) => {
    assert.match(error.message, /Could not read first@example\.com\. IMAP username and password were refused/);
    assert.match(error.message, /No IMAP mail server found at "imap\.second\.example"/);
    assert.doesNotMatch(error.message, /qwkzvbnmtyplhgfd|second-secret-pass|Command failed/);
    return true;
  });
  assert.deepEqual(closed, opened);
});

test("nobody is chased while a mailbox could not be read: the answer may be in it", async (t) => {
  await seed();
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  Object.assign(process.env, env);
  fakeMailboxes({ "first@example.com": refusal(HELD) });
  await assert.rejects(inbox.ensureFresh(0), /first@example\.com/);
  fakeMailboxes({});
  await inbox.ensureFresh(0);
});

test("the reason for a refused mailbox tells a full mailbox from a wrong password and from IMAP being off", () => {
  const explain = (answer: string, code?: string) => explainImapError(refusal(answer, code), "imap.gmail.com", "pw-secret");
  assert.match(explain(HELD), /the login is not the problem.*Close Apple Notes, Mail/);
  assert.match(explain("NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)"), /refused.*new Gmail app password/);
  assert.match(explain("NO [ALERT] Your account is not enabled for IMAP use."), /IMAP is turned off/);
  assert.match(explain("NO [WEBALERT https://accounts.google.com] Web login required."), /sign in once in a browser/);
  assert.match(explain("NO [OVERQUOTA] Account exceeded command or bandwidth limits."), /Wait a while/);
});
