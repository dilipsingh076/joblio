import "./env.js";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import dotenv from "dotenv";
import { claudeDisabledReason, hasResolvableCredential, MODEL } from "./draft/claude.js";
import {
  defaultFields,
  draftJob,
  emailOnly,
  readDraft,
  resolveChain,
  type Provider,
} from "./draft/index.js";
import { estimateSeconds, type DraftField } from "./draft/ollama.js";
import { measuredSecondsPerDraft, secondsPerDraft } from "./draft/throughput.js";
import * as ollama from "./draft/ollama.js";
import { assessAll } from "./fit.js";
import { parseJobList } from "./ingest.js";
import * as mail from "./mail.js";
import type { PreparedMessage } from "./mail.js";
import * as mailboxes from "./mailboxes.js";
import { DEFAULT_PROFILE_ID } from "./db.js";
import { ENV_FILE, jobOutDir } from "./paths.js";
import { loadProfile, profileGaps } from "./profile.js";
import * as registry from "./sources/registry.js";
import {
  applicationBlock,
  commitReservation,
  dailyLimitReason,
  releaseReservation,
  reserveSend,
} from "./sendguard.js";
import * as store from "./store.js";
import * as suppression from "./suppression.js";
import { isStatus, jobLabel, STATUSES, type JobRecord } from "./types.js";
import * as whatsapp from "./whatsapp.js";
import { runLinkedIn } from "./linkedin/cli.js";
import { fixEmails } from "./fixemails.js";

// Load .env relative to the project, not the shell's cwd. Safe to run after the
// imports above: nothing here reads process.env at module-evaluation time.
dotenv.config({ path: ENV_FILE, quiet: true });

const USAGE = `jopapplier — track Dubai IT openings, draft applications, send them.

Usage: npm run cli -- <command> [options]

Commands
  fetch                      Pull new openings from every source, keep the ones your CV supports
                               --source <keys>   comma-separated; default every source
                               --limit <n>       per source (default 300)
                               --remote          remote roles only
                               --email-only      only listings that publish an address
                               --all             keep the ones unrelated to your CV too
                               --dry-run         show what it found, write nothing
  ingest [file]              Parse a pasted job list into data/jobs.json (reads stdin if no file)
                               --source <name>   label the batch (default: pasted-list)
                               --dry-run         show what would be added, write nothing
  list                       Show the tracker
                               --status <STATUS> filter (${STATUSES.join(", ")})
  draft                      Generate email, cover letter and WhatsApp message
                               --id <id> | --all
                               --force           regenerate even if a draft exists
                               --provider <p>    claude | ollama | template
                                                 (default: best available, in that order)
                               --fields <list>   email,whatsapp,cover (default: email,
                                                 plus whatsapp unless EMAIL_ONLY=1)
                               --cover           add a cover letter to an existing draft
                               --template-only   same as --provider template
  show --id <id>             Print the draft exactly as it would be sent
  send                       Send an application by email
                               --id <id> | --all
                               --dry-run         print the message, connect to nothing
                               --yes             skip the per-send confirmation
                               --limit <n>       stop after n sends
  whatsapp                   Print the WhatsApp message and a click-to-chat link
                               --id <id> | --all
                               --send            send via Twilio instead (needs TWILIO_*)
                               --yes             skip the confirmation when using --send
  remove                     Delete records (ingest only ever adds, so a bad
                             parse has to be cleaned up explicitly)
                               --id <id>         delete one
                               --source <name>   delete a whole ingest batch
                               --all --yes       delete everything
  status --id <id> --set <STATUS>
                             Update the tracker by hand
  sender                     Fill profile/sender.json from your CV (--force to replace)
  doctor                     Check profile, drafting providers, SMTP and WhatsApp
  fix-emails                 Re-check every stored address; repair or remove ones that cannot
                             receive mail (--dry-run to only show)
  linkedin <command>         Jobs, recruiters, invites and messages through your LinkedIn
                             account (npm run cli -- linkedin --help)
`;

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.error("  not a TTY — cannot confirm interactively. Re-run with --yes if you are sure.");
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return answer.trim().toLowerCase() === "y";
  } finally {
    rl.close();
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function table(rows: string[][]): string {
  if (rows.length === 0) return "";
  const widths = rows[0]!.map((_, column) =>
    Math.max(...rows.map((row) => (row[column] ?? "").length)),
  );
  return rows
    .map((row) => row.map((cell, index) => (cell ?? "").padEnd(widths[index]!)).join("  ").trimEnd())
    .join("\n");
}

/** Resolves --id / --all into a job list. */
async function selectJobs(
  values: { id?: string; all?: boolean },
  filter?: (job: JobRecord) => boolean,
): Promise<JobRecord[]> {
  if (values.id) {
    const job = await store.get(values.id);
    if (!job) fail(`no job with id "${values.id}" (run \`list\` to see ids)`);
    return [job];
  }
  if (values.all) {
    const jobs = await store.load();
    return filter ? jobs.filter(filter) : jobs;
  }
  fail("pass --id <id> or --all");
}

// ---------------------------------------------------------------- commands

async function cmdIngest(file: string | undefined, values: { source?: string; "dry-run"?: boolean }) {
  const text = file ? await readFile(file, "utf8") : await readStdin();
  if (!text.trim()) fail("no input — pass a file path or pipe the list on stdin");

  const { records, warnings, layout } = parseJobList(text, values.source ?? "pasted-list");
  console.log(`Parsed ${records.length} opening(s) using the "${layout}" layout.\n`);

  if (records.length > 0) {
    console.log(
      table([
        ["ID", "COMPANY", "ROLE", "CONTACT"],
        ...records.map((job) => [
          job.id,
          job.company || "—",
          job.role,
          job.contactEmail ?? job.contactPhone ?? job.applyUrl ?? "—",
        ]),
      ]),
    );
    console.log();
  }

  for (const warning of warnings) console.warn(`warning: ${warning}`);

  if (values["dry-run"]) {
    console.log("\n--dry-run: nothing written. Re-run without it to save.");
    return;
  }
  if (records.length === 0) return;

  const { added, updated } = await store.upsertMany(records);
  console.log(`\nSaved to data/jobs.json — ${added} added, ${updated} updated.`);
}

/**
 * Pull new openings from every configured source, keep the ones the CV supports.
 *
 * ── Why this had to exist ─────────────────────────────────────────────────────
 *
 * Fetching was only reachable through the server's UI, so the one thing this tool is supposed to do
 * continuously — notice new openings — could only happen while somebody was sitting in front of it.
 * A command can run from cron or launchd; a button cannot.
 *
 * ── "Based on the resume" is the filter, not a sort order ──────────────────────
 *
 * `rank` scores every listing against the CV and marks the ones nothing in it supports. Those are
 * dropped rather than ordered last, because the failure they cause is not a bad ranking: an early
 * version of this project sent applications to housekeeping, nursing and data-entry roles. `--all`
 * keeps them for anybody who wants to disagree, and says how many it kept.
 */
async function cmdFetch(values: {
  source?: string;
  limit?: string;
  remote?: boolean;
  "email-only"?: boolean;
  all?: boolean;
  "dry-run"?: boolean;
}) {
  const profile = await loadProfile();
  if (!profile.cv.trim()) {
    fail("profile/cv.md is empty — without a CV there is nothing to match openings against");
  }

  const keys = values.source ? values.source.split(",").map((key) => key.trim()).filter(Boolean) : [];
  const limit = values.limit ? Number(values.limit) : 300;
  if (!Number.isFinite(limit) || limit < 1) fail(`--limit must be a positive number, got "${values.limit}"`);

  const unknown = keys.filter((key) => !registry.sourceByKey(key));
  if (unknown.length > 0) {
    fail(
      `unknown source(s): ${unknown.join(", ")}\n` +
        `       available: ${registry.SOURCES.map((source) => source.key).join(", ")}`,
    );
  }

  console.log(`Fetching from ${keys.length > 0 ? keys.join(", ") : "every source"}…\n`);

  const result = await registry.fetchSources(keys, {
    cv: profile.cv,
    limit,
    remoteOnly: values.remote === true,
    emailOnly: values["email-only"] === true,
  });

  console.log(
    table([
      ["SOURCE", "FOUND", "KEPT", ""],
      ...result.perSource.map((source) => [
        source.label,
        String(source.found),
        String(source.kept),
        source.error ? `failed: ${source.error.slice(0, 60)}` : "",
      ]),
    ]),
  );

  for (const note of result.notes) console.log(`  · ${note}`);

  const { savable: keeping, skippedOffField } = registry.partitionRelevantListings(result.listings, {
    includeCvMismatch: values.all === true,
  });
  const heldCvMismatch = result.listings.length - skippedOffField - keeping.length;

  console.log(
    `\n${result.listings.length} listing(s) after merging, ${result.duplicates} duplicate(s) collapsed.`,
  );
  if (skippedOffField > 0) {
    console.log(`${skippedOffField} clearly off-field listing(s) skipped.`);
  }
  if (heldCvMismatch > 0) {
    console.log(
      `${heldCvMismatch} held back as unrelated to your CV${values.all === true ? " — kept anyway (--all)" : ""}.`,
    );
  }

  /* The best of what is being kept, so the run can be judged without opening the UI. */
  const top = [...keeping].sort((a, b) => b.score - a.score).slice(0, 8);
  if (top.length > 0) {
    console.log();
    console.log(
      table([
        ["SCORE", "ROLE", "COMPANY", "HOW"],
        ...top.map((listing) => [
          String(listing.score),
          listing.role.slice(0, 42),
          (listing.company || "—").slice(0, 20),
          listing.contactEmail ? "email" : listing.applyUrl ? "form" : "—",
        ]),
      ]),
    );
  }

  if (values["dry-run"]) {
    console.log("\n--dry-run: nothing written. Re-run without it to save.");
    return;
  }
  if (keeping.length === 0) {
    console.log("\nNothing to save.");
    return;
  }

  /** The same mapping the server uses, so a fetch from either place produces identical rows. */
  const records: JobRecord[] = keeping.map((listing) => ({
    id: listing.id,
    company: listing.company,
    role: listing.role,
    contactEmail: listing.contactEmail,
    location: listing.location,
    applyUrl: listing.applyUrl,
    notes: [listing.remote ? "remote" : "", `via ${listing.sourceName}: ${listing.sourceUrl}`]
      .filter(Boolean)
      .join("; "),
    raw: listing.excerpt.slice(0, 300),
    source: listing.sourceKey,
    status: "NEW",
    addedAt: new Date().toISOString(),
  }));

  const { added, updated } = await store.upsertMany(records);
  console.log(`\nSaved to data/jobs.json — ${added} added, ${updated} updated.`);
    // `npm run draft` from inside solo; the root's `solo:cli` wrapper is a convenience that does not
  // exist once this directory is its own repository.
  if (added > 0) console.log(`Next: npm run draft`);
}

async function cmdList(values: { status?: string }) {
  if (values.status && !isStatus(values.status)) {
    fail(`unknown status "${values.status}" (expected one of ${STATUSES.join(", ")})`);
  }
  const jobs = await store.query(values.status ? { status: values.status as never } : {});
  if (jobs.length === 0) {
    console.log("No jobs yet. Run `ingest` first.");
    return;
  }
  console.log(
    table([
      ["ID", "COMPANY", "ROLE", "STATUS", "REACH", "CONTACT"],
      ...jobs.map((job) => [
        job.id,
        job.company || "—",
        job.role,
        job.status,
        [job.contactEmail ? "mail" : "", job.contactPhone ? "wa" : ""].filter(Boolean).join("+") ||
          (job.applyUrl ? "url" : "—"),
        job.contactEmail ?? job.contactPhone ?? job.applyUrl ?? "—",
      ]),
    ]),
  );
  console.log(`\n${jobs.length} job(s).`);
}

async function cmdDraft(values: {
  id?: string;
  all?: boolean;
  force?: boolean;
  provider?: string;
  fields?: string;
  cover?: boolean;
  "template-only"?: boolean;
}) {
  if (values.provider && !["claude", "ollama", "template"].includes(values.provider)) {
    fail(`unknown provider "${values.provider}" (expected claude, ollama, or template)`);
  }

  let fields: DraftField[] | undefined;
  if (values.cover) fields = ["cover"];
  else if (values.fields) {
    fields = values.fields.split(",").map((f) => f.trim()) as DraftField[];
    const bad = fields.filter((f) => !["email", "whatsapp", "cover"].includes(f));
    if (bad.length > 0) fail(`unknown field(s): ${bad.join(", ")} (expected email, whatsapp, cover)`);
  }
  const chosen = fields ?? defaultFields();
  console.log(
    `Generating: ${chosen.join(", ")} — roughly ${await secondsPerDraft(chosen)}s per job on a local model.\n`,
  );
  let jobs = await selectJobs(values);
  const profile = await loadProfile();
  const gaps = profileGaps(profile);
  for (const gap of gaps) console.warn(`warning: ${gap}`);
  if (gaps.length > 0) console.warn("");

  /**
   * With `--all`, skip the roles the batch would refuse to send anyway.
   *
   * `src/batch.ts` holds back anything `likelyMismatch` before it ever calls `prepare`, so a letter
   * written for one of those can only reach a recruiter if somebody sends it by id on purpose. On the
   * live list that is 58 of 206 — about seven minutes of local model time per redraft spent on letters
   * whose only other effect is to sit on disk looking sendable.
   *
   * Not applied to `--id`: naming one is an explicit choice, and disagreeing with the fit check is a
   * reasonable thing to want to do.
   */
  if (values.all) {
    const fit = await assessAll(jobs);
    const held = jobs.filter((job) => fit.get(job.id)?.likelyMismatch);
    if (held.length > 0) {
      jobs = jobs.filter((job) => !fit.get(job.id)?.likelyMismatch);
      console.log(
        `Skipping ${held.length} outside your field — the batch would hold them back anyway.\n` +
          `  Draft one deliberately with \`draft --id <id>\` if you disagree.\n`,
      );
    }
  }

  const counts = new Map<string, number>();
  const reportedFallbacks = new Set<string>();

  for (const job of jobs) {
    process.stdout.write(`${job.id} … `);
    try {
      const result = await draftJob(job, {
        force: values.force || values.cover,
        provider: values.provider as Provider | undefined,
        templateOnly: values["template-only"],
        fields,
        merge: values.cover === true,
      });
      const { draft } = result;

      if (result.cached) {
        console.log(`already drafted (${draft.generatedBy}) — use --force to regenerate`);
      } else {
        const usage = draft.usage;
        const cacheNote = usage
          ? ` [cache read ${usage.cacheReadInputTokens}, wrote ${usage.cacheCreationInputTokens}, out ${usage.outputTokens}]`
          : "";
        const modelNote = draft.model ? ` (${draft.model})` : "";
        console.log(`${draft.generatedBy}${modelNote}${cacheNote}`);
        // Report each distinct provider failure once, not once per job.
        for (const attempt of result.attempts) {
          const line = `${attempt.provider}: ${attempt.error}`;
          if (!reportedFallbacks.has(line)) {
            reportedFallbacks.add(line);
            console.warn(`  skipped ${line}`);
          }
        }
      }

      counts.set(draft.generatedBy, (counts.get(draft.generatedBy) ?? 0) + 1);

      if (job.status === "NEW") await store.update(job.id, { status: "DRAFTED" });
    } catch (error) {
      console.log("failed");
      console.error(`  ${(error as Error).message}`);
    }
  }

  const summary = [...counts.entries()].map(([by, n]) => `${n} via ${by}`).join(", ");
  console.log(`\nDone — ${summary || "nothing drafted"}.`);
  console.log(`Drafts are in out/<id>/. Review with \`show --id <id>\`.`);
}

async function cmdShow(values: { id?: string }) {
  if (!values.id) fail("pass --id <id>");
  const job = await store.get(values.id);
  if (!job) fail(`no job with id "${values.id}"`);
  const draft = await readDraft(job.id);
  if (!draft) fail(`no draft for "${job.id}" yet — run \`draft --id ${job.id}\``);

  console.log(`${jobLabel(job)}  [${job.status}]`);
  console.log(`generated by ${draft.generatedBy} at ${draft.generatedAt}\n`);

  try {
    console.log(mail.renderPreview(await mail.prepare(job, draft)));
  } catch (error) {
    // Not sendable yet (no address, say) — still show the draft itself.
    console.warn(`not sendable: ${(error as Error).message}\n`);
    console.log(`Subject: ${draft.subject}\n\n${draft.emailBody}`);
  }
  console.log(`\n--- cover letter (${jobOutDir(job.id)}/cover.md) ---\n`);
  console.log(draft.coverLetter);
}

async function cmdSend(values: {
  id?: string;
  all?: boolean;
  "dry-run"?: boolean;
  yes?: boolean;
  limit?: string;
}) {
  const dryRun = values["dry-run"] === true;
  const limit = values.limit ? Number(values.limit) : Infinity;
  if (values.limit && (!Number.isFinite(limit) || limit <= 0)) fail(`--limit must be a positive number`);

  const jobs = await selectJobs(values, (job) => job.status === "DRAFTED" && !!job.contactEmail);
  if (jobs.length === 0) {
    console.log("Nothing to send. `draft` first, and check the jobs have contact emails.");
    return;
  }

  const account = mailboxes.defaultMailboxFor(DEFAULT_PROFILE_ID)?.id ?? "";
  if (!dryRun) {
    if (!account) {
      fail("No mailbox configured — add a mailbox in Profile → Mailboxes.");
    }
    if (!mail.sendingAllowed(process.env, account, DEFAULT_PROFILE_ID)) {
      fail("Sending is disarmed (set ALLOW_SEND=1 and verify a mailbox in Profile → Mailboxes) — refusing to send. Use --dry-run to preview.");
    }
    mailboxes.smtpConfigFor(DEFAULT_PROFILE_ID, account); // fail fast on missing mailbox config
    process.stdout.write("Verifying SMTP credentials … ");
    await mail.verifyConnection(account, process.env, DEFAULT_PROFILE_ID);
    console.log("ok\n");
  }

  const delayMs = mail.sendDelaySeconds() * 1000;
  let sent = 0;

  for (const job of jobs) {
    if (sent >= limit) {
      console.log(`\nReached --limit ${limit}; stopping.`);
      break;
    }

    const draft = await readDraft(job.id);
    if (!draft) {
      console.warn(`${job.id}: no draft — skipping`);
      continue;
    }

    const block = (await applicationBlock(job, await store.load())) ?? (account ? await dailyLimitReason(account) : undefined);
    if (block && !dryRun) {
      console.warn(`${job.id}: ${block}`);
      if (block.startsWith("today's limit")) break;
      continue;
    }

    let message: PreparedMessage;
    try {
      message = await mail.prepare(job, draft, account || undefined, DEFAULT_PROFILE_ID);
    } catch (error) {
      console.warn(`${job.id}: ${(error as Error).message}`);
      await store.update(job.id, { lastError: (error as Error).message });
      continue;
    }

    console.log(`${"─".repeat(72)}\n${mail.renderPreview(message)}\n${"─".repeat(72)}`);
    if (block && dryRun) {
      console.warn(`${job.id}: (would be blocked: ${block})`);
    }

    if (dryRun) {
      console.log(`${job.id}: --dry-run, not sent.\n`);
      continue;
    }
    if (!values.yes && !(await confirm(`Send this to ${message.to}?`))) {
      console.log(`${job.id}: skipped.\n`);
      continue;
    }

    const reservation = reserveSend({
      mailboxId: message.account,
      profileId: "me",
      address: message.to,
      jobId: job.id,
    });
    if (!reservation.ok) {
      console.warn(`${job.id}: ${reservation.reason}\n`);
      if (reservation.reason.startsWith("today's limit")) break;
      continue;
    }

    try {
      const messageId = await mail.send(message);
      const sentAt = new Date().toISOString();
      commitReservation(reservation.reservation.id, sentAt);
      await store.update(job.id, {
        status: "SENT",
        sentAt,
        appliedVia: "mail",
        sentFrom: message.account,
        lastError: undefined,
      });
      sent++;
      console.log(`${job.id}: sent (${messageId})\n`);
    } catch (error) {
      // Record and continue — one bad address must not abort the batch.
      const reason = (error as Error).message;
      releaseReservation(reservation.reservation.id, reason);
      await store.update(job.id, { lastError: reason });
      console.error(`${job.id}: send failed — ${reason}\n`);
      continue;
    }

    if (sent < limit && delayMs > 0 && job !== jobs.at(-1)) {
      console.log(`waiting ${delayMs / 1000}s before the next send …\n`);
      await sleep(delayMs);
    }
  }

  console.log(dryRun ? "Dry run complete." : `Sent ${sent} application(s).`);
}

async function cmdWhatsApp(values: { id?: string; all?: boolean; send?: boolean; yes?: boolean }) {
  const jobs = await selectJobs(values, (job) => Boolean(job.contactPhone));
  const withPhone = jobs.filter((job) => job.contactPhone);
  if (withPhone.length === 0) {
    console.log("No jobs with a phone number.");
    return;
  }

  if (values.send && !whatsapp.apiSendingAvailable()) {
    fail(
      "--send needs TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_WHATSAPP_FROM in .env.\n" +
        "       Without them, run without --send to get a click-to-chat link (which also avoids\n" +
        "       WhatsApp's template rule for messaging someone who hasn't messaged you first).",
    );
  }
  if (values.send && !mail.sendingAllowed()) {
    fail("ALLOW_SEND is not set to 1 in .env — refusing to send.");
  }

  for (const job of withPhone) {
    const draft = await readDraft(job.id);
    if (!draft) {
      console.warn(`${job.id}: no draft — run \`draft --id ${job.id}\` first`);
      continue;
    }

    let prepared: whatsapp.PreparedWhatsApp;
    try {
      prepared = await whatsapp.prepare(job, draft);
    } catch (error) {
      console.warn(`${job.id}: ${(error as Error).message}`);
      continue;
    }

    console.log(`${"─".repeat(72)}\n${jobLabel(job)}`);
    console.log(whatsapp.renderPreview(prepared));

    if (!values.send) {
      console.log(`\nOpen this to send it yourself:\n${prepared.link}\n`);
      continue;
    }

    const suppressed = values.send ? suppression.blockReason(job.contactEmail) : undefined;
    if (suppressed) {
      console.warn(`${job.id}: ${suppressed}\n`);
      continue;
    }

    if (!values.yes && !(await confirm(`Send via Twilio to ${prepared.to}?`))) {
      console.log(`${job.id}: skipped.\n`);
      continue;
    }
    try {
      const sid = await whatsapp.sendViaTwilio(prepared);
      await store.update(job.id, { whatsappSentAt: new Date().toISOString(), lastError: undefined });
      console.log(`${job.id}: sent (${sid})\n`);
    } catch (error) {
      const reason = (error as Error).message;
      await store.update(job.id, { lastError: reason });
      console.error(`${job.id}: failed — ${reason}\n`);
    }
  }
}

async function cmdRemove(values: {
  id?: string;
  source?: string;
  all?: boolean;
  yes?: boolean;
}) {
  if (values.id) {
    const job = await store.get(values.id);
    if (!job) fail(`no job with id "${values.id}"`);
    if (!values.yes && !(await confirm(`Delete "${jobLabel(job!)}"?`))) return;
    console.log(`Removed ${await store.remove([values.id])} record(s).`);
    return;
  }
  if (values.source) {
    const count = (await store.load()).filter((job) => job.source === values.source).length;
    if (count === 0) fail(`no records with source "${values.source}"`);
    if (!values.yes && !(await confirm(`Delete all ${count} record(s) from "${values.source}"?`))) return;
    console.log(`Removed ${await store.removeBySource(values.source)} record(s).`);
    return;
  }
  if (values.all) {
    const count = (await store.load()).length;
    if (!values.yes) fail(`--all needs --yes as well (would delete all ${count} records)`);
    const jobs = await store.load();
    console.log(`Removed ${await store.remove(jobs.map((job) => job.id), { remember: false })} record(s).`);
    return;
  }
  fail("pass --id <id>, --source <name>, or --all --yes");
}

async function cmdStatus(values: { id?: string; set?: string }) {
  if (!values.id) fail("pass --id <id>");
  if (!values.set) fail(`pass --set <STATUS> (one of ${STATUSES.join(", ")})`);
  if (!isStatus(values.set)) fail(`unknown status "${values.set}"`);
  const updated = await store.update(values.id, { status: values.set });
  console.log(`${updated.id} → ${updated.status}`);
}

async function cmdDoctor() {
  const profile = await loadProfile();
  console.log("Profile");
  const gaps = profileGaps(profile);
  if (gaps.length === 0) console.log("  ok");
  else for (const gap of gaps) console.log(`  missing: ${gap}`);

  console.log("\nDrafting providers");
  const chain = await resolveChain();
  console.log(`  order: ${chain.join(" -> ")}`);
  console.log(
    `  generates: ${defaultFields().join(", ")}` +
      ` (~${await secondsPerDraft(defaultFields())}s per job${(await measuredSecondsPerDraft()) !== undefined ? " locally, measured" : " locally, estimated"})` +
      `${emailOnly() ? " — email-only mode; set EMAIL_ONLY=0 for WhatsApp too" : ""}`,
  );
  console.log("  cover letter: on demand only (never emailed) — `draft --id X --cover`");

  console.log("\n  Claude");
  console.log(`    model: ${MODEL}`);
  if (hasResolvableCredential()) {
    const source = process.env.ANTHROPIC_API_KEY
      ? "ANTHROPIC_API_KEY"
      : process.env.ANTHROPIC_AUTH_TOKEN
        ? "ANTHROPIC_AUTH_TOKEN"
        : "a stored `ant auth login` profile";
    console.log(`    credential: found (${source})`);
  } else {
    console.log("    credential: none — paid drafting unavailable");
  }
  const disabled = claudeDisabledReason();
  if (disabled) console.log(`    disabled this run: ${disabled}`);

  const ol = await ollama.status();
  console.log("\n  Ollama (free, local)");
  console.log(`    host: ${ol.host}`);
  if (!ol.reachable) {
    console.log(`    not reachable — start it with: ollama serve`);
    if (ol.error) console.log(`    (${ol.error})`);
  } else if (!ol.modelPresent) {
    console.log(`    running, but "${ol.model}" is not pulled — run: ollama pull ${ol.model}`);
    console.log(`    models present: ${ol.models.join(", ") || "none"}`);
  } else {
    console.log(`    ready — model ${ol.model}`);
  }

  console.log("\nMailboxes");
  const configured = mailboxes.resolveMailboxes(DEFAULT_PROFILE_ID);
  if (configured.length === 0) {
    console.log("  No mailbox configured — add a mailbox in Profile → Mailboxes.");
  } else {
    for (const box of configured) {
      const origin = box.source === "db" ? "db" : "env";
      const legacy = box.legacyIds?.length ? ` [aliases: ${box.legacyIds.join(", ")}]` : "";
      console.log(`  [${origin}] ${box.id}: ${box.from} via ${box.host}${legacy}`);
      if (box.problem) console.log(`    problem: ${box.problem}`);
    }
    const armed = configured.some(
      (b) => !b.problem && mail.sendingAllowed(process.env, b.id, DEFAULT_PROFILE_ID),
    );
    console.log(
      armed
        ? "  ALLOW_SEND=1 — sending is armed"
        : "  ALLOW_SEND is not 1 — `send` will refuse (this is the safe default)",
    );
  }

  console.log("\nWhatsApp");
  console.log("  click-to-chat link: always available (no setup, you press send)");
  console.log(
    whatsapp.apiSendingAvailable()
      ? "  Twilio API: configured — note free-form messages to a cold number are rejected by WhatsApp policy"
      : "  Twilio API: not configured (optional — set TWILIO_* to enable `whatsapp --send`)",
  );

  const jobs = await store.load();
  console.log(`\nTracker\n  ${jobs.length} job(s) in data/jobs.json`);
  const counts = new Map<string, number>();
  for (const job of jobs) counts.set(job.status, (counts.get(job.status) ?? 0) + 1);
  for (const [status, count] of counts) console.log(`  ${status}: ${count}`);
}

// ---------------------------------------------------------------- entry


/**
 * Fills profile/sender.json from the CV that is already on disk.
 *
 * The one file the tracker cannot work without and had no way to create. `doctor` has always
 * reported it missing — "letters would be unsigned", "nobody can reply to you" — and then left the
 * user to hand-write JSON, which is a strange thing to ask of somebody who has just handed over a
 * CV containing every field it needs.
 *
 * The web app's onboarding has done this since it was built: parse the CV, show what was read, let
 * the user correct it. This is the same extraction, from the same shared code, for the program that
 * needed it first.
 *
 * Nothing is invented. Every value comes out of the CV, and anything the parser could not find is
 * left empty and named — a wrong name in a sign-off is worse than a blank one.
 */
async function cmdSender(values: { force?: boolean }): Promise<void> {
  const { PROFILE_DIR } = await import("./paths.js");
  const { extractProfile, extractText, formatOf, PHONE_REGION } = await import("./resume.js");
  const { readdir, readFile, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");

  const target = join(PROFILE_DIR, "sender.json");
  const existing = await readFile(target, "utf8").catch(() => "");
  if (existing.trim() && !values.force) {
    console.log("\n  profile/sender.json already exists, so nothing was changed.");
    console.log("  It signs every letter — pass --force to replace it.\n");
    console.log(existing.trim().split("\n").map((line) => `    ${line}`).join("\n"));
    console.log("");
    return;
  }

  /** Whichever CV is there. The .pdf is preferred, because that is the one that gets attached. */
  const entries = await readdir(PROFILE_DIR).catch(() => [] as string[]);
  const file =
    entries.find((entry) => /^cv\.pdf$/i.test(entry)) ??
    entries.find((entry) => /^cv\.docx?$/i.test(entry)) ??
    entries.find((entry) => /^cv\.(md|txt)$/i.test(entry)) ??
    entries.find((entry) => /\.(pdf|docx?)$/i.test(entry));

  if (!file) fail("there is no CV in profile/ to read. Put your cv.pdf there and run this again.");

  const bytes = await readFile(join(PROFILE_DIR, file!));
  const extracted = /\.(md|txt)$/i.test(file!) || formatOf(file!, bytes) === "text"
    ? { text: bytes.toString("utf8"), links: [] as string[] }
    : await extractText(file!, bytes);

  const parsed = extractProfile(extracted.text, extracted.links, PHONE_REGION);

  const sender = {
    name: parsed.name,
    email: parsed.email,
    phone: parsed.phone,
    location: parsed.location,
    links: Object.fromEntries(parsed.links.map((link) => [link.label, link.value])),
  };

  console.log(`\n  Read ${file} — ${extracted.text.length.toLocaleString()} characters.\n`);
  const missing: string[] = [];
  for (const [field, value] of Object.entries(sender)) {
    const shown =
      typeof value === "string"
        ? value
        : Object.entries(value).map(([label, url]) => `${label}: ${url}`).join(", ");
    if (!shown) missing.push(field);
    console.log(`    ${field.padEnd(9)} ${shown || "— not found —"}`);
  }

  await writeFile(target, `${JSON.stringify(sender, null, 2)}\n`, "utf8");
  console.log("\n  Written to profile/sender.json.");

  /**
   * The two that block a send are named specifically. Doctor's wording for them is the consequence
   * ("letters would be unsigned") rather than the thing to do about it.
   */
  if (!sender.name || !sender.email) {
    const needs = [!sender.name && "a name to sign with", !sender.email && "an address to reply to"]
      .filter(Boolean)
      .join(" and ");
    console.log(`\n  Sending is still blocked: a letter needs ${needs}. Edit the file and fill it in.`);
  } else if (missing.length > 0) {
    console.log(`  ${missing.join(" and ")} could not be read — edit the file if you want them in your letters.`);
  } else {
    console.log("  Everything a letter needs is there. Confirm with: npm run cli -- doctor");
  }
  console.log("");
}

async function main() {
  // Its own options, so it parses its own arguments.
  if (process.argv[2] === "linkedin") return runLinkedIn(process.argv.slice(3));

  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      id: { type: "string" },
      all: { type: "boolean" },
      status: { type: "string" },
      set: { type: "string" },
      source: { type: "string" },
      force: { type: "boolean" },
      provider: { type: "string" },
      fields: { type: "string" },
      cover: { type: "boolean" },
      "dry-run": { type: "boolean" },
      "template-only": { type: "boolean" },
      send: { type: "boolean" },
      yes: { type: "boolean" },
      limit: { type: "string" },
      // `fetch` only.
      remote: { type: "boolean" },
      "email-only": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  const command = positionals[0];
  if (!command || values.help) {
    console.log(USAGE);
    return;
  }

  switch (command) {
    case "fetch":
      return cmdFetch(values);
    case "ingest":
      return cmdIngest(positionals[1], values);
    case "list":
      return cmdList(values);
    case "draft":
      return cmdDraft(values);
    case "show":
      return cmdShow(values);
    case "send":
      return cmdSend(values);
    case "whatsapp":
    case "wa":
      return cmdWhatsApp(values);
    case "remove":
    case "rm":
      return cmdRemove(values);
    case "status":
      return cmdStatus(values);
    case "sender":
      return cmdSender(values);
    case "doctor":
      return cmdDoctor();
    case "fix-emails": {
      const { checked, fixes } = await fixEmails(!values["dry-run"]);
      console.log(`checked ${checked} addresses; ${fixes.length} cannot receive mail${values["dry-run"] ? " (dry run: nothing changed)" : ""}`);
      for (const fix of fixes) {
        console.log(`  ${fix.status.padEnd(8)} ${fix.company.slice(0, 28).padEnd(28)} ${fix.from} → ${fix.to ?? "(removed, apply by link)"}  [${fix.reason}]`);
      }
      return;
    }
    default:
      console.log(USAGE);
      fail(`unknown command "${command}"`);
  }
}

main().catch((error: unknown) => {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
