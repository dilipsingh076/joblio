import { useEffect, useState } from "react";
import {
  api,
  type FollowUps,
  type Health,
  type InboxMatch,
  type Job,
  type ScanResult,
  type Started,
} from "../api";
import type { StepKey } from "../flow";
import { Blocked, Button, Icon, Nothing, PageHead, Panel, Pill, Problem, Stat } from "../ui";
import { BatchProgress } from "./BatchProgress";

/**
 * Step 5 — what came back.
 *
 * ── Why scanning reads envelopes only ─────────────────────────────────────────
 *
 * Finding replies means looking in a personal mailbox, which is the most invasive thing this app
 * could do. So it reads only what an envelope carries — who sent it, the subject, the date — matches
 * that against the addresses actually applied to, and stops. No message body is ever fetched unless
 * you open one deliberately, and nothing is written back to the mailbox.
 *
 * ── Why a follow-up rehearses first ───────────────────────────────────────────
 *
 * A follow-up is a second email to someone who did not answer the first, which is exactly the
 * message you least want sent by accident. It gets the same treatment as the first send: a rehearsal
 * that contacts nobody is the default, and the real thing takes a deliberate flip.
 */
export function Replies({
  jobs,
  health,
  onChanged,
  go,
}: {
  jobs: Job[];
  health?: Health;
  onChanged: () => void;
  go: (key: StepKey) => void;
}) {
  const [since, setSince] = useState(14);
  const [scan, setScan] = useState<ScanResult>();
  const [scanning, setScanning] = useState(false);
  const [follow, setFollow] = useState<FollowUps>();
  /**
    * Cleared when a run finishes, not just set when one starts.
    *
    * Leaving the finished panel up hid the controls that start the next run, so a second batch
    * needed a page reload — and the reload was the only hint that anything was still possible.
    */
  const [running, setRunning] = useState<Started>();
  const [armed, setArmed] = useState(false);
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState<string>();

  useEffect(() => {
    void api.followUps().then(setFollow).catch(() => undefined);
  }, [jobs]);

  const applied = jobs.filter((job) => job.status === "SENT" || job.status === "REPLIED");
  const replied = jobs.filter((job) => job.status === "REPLIED" || job.repliedAt);
  const byMail = applied.filter((job) => job.appliedVia !== "link");

  const run = async () => {
    setScanning(true);
    setFailure(undefined);
    try {
      const result = await api.scanInbox(since);
      setScan(result);
      if (result.updated.length > 0) onChanged();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not read the mailbox.");
    } finally {
      setScanning(false);
    }
  };

  const startFollowUps = async (dryRun: boolean) => {
    setStarting(true);
    setFailure(undefined);
    try {
      setRunning(await api.sendFollowUps(dryRun));
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not start the follow-ups.");
    } finally {
      setStarting(false);
    }
  };

  if (applied.length === 0) {
    return (
      <div className="space-y-6">
        <PageHead title="Replies">Nothing to hear back from yet.</PageHead>
        <Nothing title="No applications sent yet" icon="inbox">
          Once you have applied to something, this is where replies, bounces and follow-ups show up.
          <div className="mt-4 flex justify-center">
            <Button kind="primary" icon="arrow" onClick={() => go("apply")}>
              Go and apply
            </Button>
          </div>
        </Nothing>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHead title="Replies">
        What came back from the {applied.length} application{applied.length === 1 ? "" : "s"} you have
        sent, and who is worth a nudge.
      </PageHead>

      <div className="grid grid-cols-2 gap-3 sm:max-w-lg sm:grid-cols-3">
        <Stat value={applied.length} label="applied" />
        <Stat value={replied.length} label="replied" tone={replied.length > 0 ? "good" : "plain"} />
        <Stat
          value={follow?.due.length ?? 0}
          label="follow-ups due"
          tone={(follow?.due.length ?? 0) > 0 ? "warn" : "plain"}
        />
      </div>

      {failure ? <Problem why={failure} /> : null}

      {/* ── Checking the mailbox ─────────────────────────────────────────────── */}
      {health?.inbox === false ? (
        <Blocked why="No mailbox credentials in .env, so replies cannot be checked. SMTP_USER and SMTP_PASS are the same app password IMAP needs." />
      ) : (
        <Panel
          title="Check for replies"
          description={
            <>
              Reads only the envelope of each message — sender, subject, date — and matches it against
              the addresses you applied to. No message is opened, and nothing is written back.
            </>
          }
          actions={
            <Button kind="primary" icon="inbox" onClick={() => void run()} disabled={scanning}>
              {scanning ? "Reading…" : "Check now"}
            </Button>
          }
        >
          <label className="flex items-center gap-2 text-sm text-neutral-600 dark:text-neutral-400">
            Look back
            <select
              value={since}
              onChange={(event) => setSince(Number(event.target.value))}
              className="rounded-lg bg-white px-2.5 py-1.5 text-sm ring-1 ring-neutral-300 dark:bg-neutral-900 dark:ring-neutral-700"
            >
              {[7, 14, 30, 60].map((days) => (
                <option key={days} value={days}>
                  {days} days
                </option>
              ))}
            </select>
          </label>

          {scan ? (
            <div className="mt-4 border-t border-neutral-200 pt-4 dark:border-neutral-800">
              <p className="text-sm text-neutral-600 dark:text-neutral-400">
                Read {scan.scanned} message{scan.scanned === 1 ? "" : "s"}.{" "}
                {scan.replies.length === 0 && scan.bounces.length === 0
                  ? "Nothing matched an application — no news yet."
                  : `${scan.replies.length} repl${scan.replies.length === 1 ? "y" : "ies"}, ${scan.bounces.length} bounce${scan.bounces.length === 1 ? "" : "s"}.`}
                {scan.updated.length > 0 ? (
                  <span className="text-neutral-500"> {scan.updated.length} marked in your tracker.</span>
                ) : null}
              </p>

              {scan.replies.length > 0 ? <Matches title="Replies" tone="good" items={scan.replies} /> : null}
              {scan.bounces.length > 0 ? (
                <Matches title="Did not arrive" tone="danger" items={scan.bounces} />
              ) : null}
            </div>
          ) : null}
        </Panel>
      )}

      {/* ── Follow-ups ───────────────────────────────────────────────────────── */}
      {running ? (
        <BatchProgress started={running} onFinished={onChanged} onDismiss={() => setRunning(undefined)} />
      ) : follow && follow.due.length > 0 ? (
        <Panel
          title={`${follow.due.length} waiting longer than ${follow.waitDays} days`}
          description="A short nudge to the same address, only to the ones that never answered."
        >
          <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
            {follow.due.slice(0, 8).map((entry) => (
              <li key={entry.id} className="flex items-baseline gap-3 py-2 text-sm">
                <span className="min-w-0 flex-1 truncate">{entry.role}</span>
                <span className="shrink-0 text-xs text-neutral-500">
                  {entry.daysWaiting} days · {entry.address}
                </span>
              </li>
            ))}
          </ul>

          <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-neutral-200 pt-4 dark:border-neutral-800">
            <Button kind="primary" onClick={() => void startFollowUps(true)} disabled={starting}>
              Rehearse · nothing leaves
            </Button>
            <Button
              kind="danger"
              icon="mail"
              onClick={() => void startFollowUps(false)}
              disabled={starting || !armed || !health?.sendingArmed}
              title={health?.sendingArmed ? "Really emails these" : "The server refuses unless ALLOW_SEND=1"}
            >
              Send {follow.due.length} for real
            </Button>
            <label className="flex items-center gap-2 text-sm text-neutral-600 dark:text-neutral-400">
              <input
                type="checkbox"
                checked={armed}
                onChange={() => setArmed((value) => !value)}
                disabled={!health?.sendingArmed}
              />
              I mean it — really nudge these
            </label>
          </div>
        </Panel>
      ) : follow?.next ? (
        <Panel>
          <p className="flex items-center gap-2 text-sm text-neutral-600 dark:text-neutral-400">
            <Icon name="clock" className="size-4 text-neutral-400" />
            Nothing due yet. The next nudge would be {follow.next.role} in {follow.next.inDays} day
            {follow.next.inDays === 1 ? "" : "s"}.
          </p>
        </Panel>
      ) : null}

      {/* ── What has gone out ────────────────────────────────────────────────── */}
      <Panel title={`${applied.length} sent`} description="Every application, and how it went out.">
        <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
          {applied.slice(0, 25).map((job) => (
            <li key={job.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{job.role}</span>
                <span className="block truncate text-xs text-neutral-500">{job.company}</span>
              </span>
              {job.repliedAt ? <Pill tone="good" icon="check">Replied</Pill> : null}
              {job.bouncedAt ? <Pill tone="danger" icon="alert">Bounced</Pill> : null}
              <Pill tone="plain" icon={job.appliedVia === "link" ? "form" : "mail"}>
                {job.appliedVia === "link" ? "by form" : "by email"}
              </Pill>
            </li>
          ))}
        </ul>
        {applied.length > 25 ? (
          <p className="mt-3 text-xs text-neutral-500">…and {applied.length - 25} more.</p>
        ) : null}
        {byMail.length === 0 ? (
          <p className="mt-3 text-xs text-neutral-500">
            All of these went in by form, so there is no address to check for replies or to nudge.
          </p>
        ) : null}
      </Panel>
    </div>
  );
}

function Matches({
  title,
  tone,
  items,
}: {
  title: string;
  tone: "good" | "danger";
  items: InboxMatch[];
}) {
  return (
    <div className="mt-4">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-neutral-500">{title}</h3>
      <ul className="mt-1.5 divide-y divide-neutral-200 dark:divide-neutral-800">
        {items.map((match) => (
          <li key={`${match.jobId}-${match.uid}`} className="py-2">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <Pill tone={tone}>{match.role}</Pill>
              <span className="min-w-0 flex-1 truncate text-sm">{match.subject || "(no subject)"}</span>
              <span className="shrink-0 text-xs text-neutral-500">
                {new Date(match.date).toLocaleDateString()}
              </span>
            </div>
            <p className="mt-0.5 truncate text-xs text-neutral-500">from {match.from}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}
