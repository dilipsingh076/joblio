import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { loadProfile } from "../profile.js";
import * as store from "../store.js";
import * as client from "./client.js";
import * as guard from "./guard.js";
import * as session from "./session.js";

export const LINKEDIN_USAGE = `LinkedIn, through your own signed-in account.

Usage: npm run cli -- linkedin <command> [options]

  connect                    Store your session (paste li_at and JSESSIONID from your browser)
                               answer the prompts (flags --li-at/--jsessionid work too, but
                               then the cookies are saved in your shell history)
  status                     Session, today's usage and the limits
  disconnect                 Forget the stored session
  jobs                       Search LinkedIn jobs and print them (to add them to the tracker:
                             npm run fetch -- --source linkedin)
                               --keywords <q> [--location <place>] [--remote] [--limit <n>]
  people                     Find people
                               --company <name>  people who work there now
                               --preset <p>      recruiters (default) | hiring | founders
                               --keywords <q>    your own search instead of a preset
                               --location <place> [--limit <n>]
  for-job --id <jobId>       Recruiters at a tracked job's company, each with a ready invite note
                               [--preset <p>] [--limit <n>]
  invite --to <profile>      Send a connection request
                               --note <text>     optional; free accounts: 200 characters, few a month
                               --job <jobId>     record which job it was for
                               --dry-run         show it, send nothing    --yes   skip the confirmation
  message --to <profile> --text <text>
                             Message a connection (LinkedIn allows only connections on a free account)
                               --job <jobId>  --dry-run  --yes
  inbox                      Recent conversations; replies to your outreach are marked
  log                        What joblio has done on LinkedIn

<profile> is a profile URL (https://www.linkedin.com/in/jane-doe/), the jane-doe part, or a member id.
Sending is off until LINKEDIN_ALLOW_SEND=1 is in .env.
`;

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.error("  not a TTY — cannot confirm interactively. Re-run with --yes if you are sure.");
    return false;
  }
  return (await ask(`${question} [y/N] `)).toLowerCase() === "y";
}

function printPeople(people: client.Person[]) {
  if (!people.length) {
    console.log("  nobody found");
    return;
  }
  people.forEach((person, index) => {
    const degree = person.networkDistance ? ` · ${person.networkDistance.replace("DISTANCE_", "")}°` : "";
    console.log(`  ${String(index + 1).padStart(2)}. ${person.name}${degree}`);
    if (person.headline) console.log(`      ${person.headline}`);
    console.log(`      ${person.profileUrl}`);
  });
}

function printNotes(notes: string[]) {
  for (const note of notes) console.log(`  note: ${note}`);
}

async function cmdConnect(values: Record<string, string | boolean | undefined>) {
  let liAt = typeof values["li-at"] === "string" ? values["li-at"] : "";
  let jsessionId = typeof values.jsessionid === "string" ? values.jsessionid : "";
  let userAgent = typeof values["user-agent"] === "string" ? values["user-agent"] : "";
  if (!liAt || !jsessionId) {
    console.log(`
Copy two cookies from a browser where you are signed in to LinkedIn:
  Chrome: open linkedin.com → View → Developer → Developer Tools → Application → Cookies
          → https://www.linkedin.com → copy the Value of "li_at" and of "JSESSIONID".
Your LinkedIn password is never asked for. The cookies are stored encrypted on this machine.
`);
    if (!process.stdin.isTTY) throw new Error("not a TTY — pass --li-at and --jsessionid instead");
    liAt ||= await ask("li_at: ");
    jsessionId ||= await ask("JSESSIONID: ");
    userAgent ||= await ask("Your browser's user agent (optional; Enter to skip — DevTools console: navigator.userAgent): ");
  }
  const state = await session.connect({ liAt, jsessionId, userAgent });
  console.log(`connected as ${state.name ?? "you"}${state.headline ? ` — ${state.headline}` : ""}`);
  if (state.profileUrl) console.log(`  ${state.profileUrl}`);
}

async function cmdStatus() {
  const state = await session.status();
  const used = await guard.usage();
  if (state.connected) console.log(`connected as ${state.name ?? "?"} since ${state.connectedAt?.slice(0, 10)}`);
  else if (state.expired) console.log(`session ended: ${state.expiredReason ?? "signed out"} — connect again`);
  else console.log("not connected — npm run cli -- linkedin connect");
  if (state.problem) console.log(`  problem: ${state.problem}`);
  const l = used.limits;
  console.log(`
  sending          ${used.sendingAllowed ? "ON" : "off (set LINKEDIN_ALLOW_SEND=1 to allow)"}
  invites          ${used.invitesToday}/${l.invitesPerDay} today, ${used.invitesThisWeek}/${l.invitesPerWeek} this week
  messages         ${used.messagesToday}/${l.messagesPerDay} today
  searches         ${used.searchesToday}/${l.searchesPerDay} today
  profile views    ${used.profileViewsToday}/${l.profileViewsPerDay} today
  invite note max  ${l.noteMaxChars} characters`);
}

async function preview(kind: "invite" | "message", to: string, body: string | undefined) {
  console.log(`\n  ${kind} → ${to}`);
  console.log(body ? `  ┌\n${body.split("\n").map((line) => `  │ ${line}`).join("\n")}\n  └ ${body.length} characters` : "  (no note)");
}

export async function runLinkedIn(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "li-at": { type: "string" },
      jsessionid: { type: "string" },
      "user-agent": { type: "string" },
      keywords: { type: "string" },
      company: { type: "string" },
      location: { type: "string" },
      preset: { type: "string" },
      limit: { type: "string" },
      remote: { type: "boolean" },
      id: { type: "string" },
      to: { type: "string" },
      note: { type: "string" },
      text: { type: "string" },
      job: { type: "string" },
      "dry-run": { type: "boolean" },
      yes: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const command = positionals[0];
  const limit = values.limit ? Number(values.limit) : undefined;
  const preset = (values.preset ?? "recruiters") as client.Preset;
  if (!(preset in client.PRESETS)) throw new Error(`--preset must be one of: ${Object.keys(client.PRESETS).join(", ")}`);

  switch (command) {
    case "connect":
      return cmdConnect(values);
    case "status":
      return cmdStatus();
    case "disconnect":
      await session.disconnect();
      console.log("disconnected; the stored cookies are deleted");
      return;

    case "jobs": {
      const keywords = values.keywords ?? process.env.LINKEDIN_JOB_KEYWORDS;
      if (!keywords) throw new Error("--keywords is required (or set LINKEDIN_JOB_KEYWORDS)");
      const { jobs, notes } = await client.searchJobs({
        keywords,
        location: values.location ?? process.env.LINKEDIN_JOB_LOCATION,
        remote: values.remote,
        limit,
      });
      jobs.forEach((job, index) => {
        console.log(`  ${String(index + 1).padStart(2)}. ${job.title}${job.company ? ` — ${job.company}` : ""}${job.location ? ` · ${job.location}` : ""}`);
        console.log(`      ${job.url}`);
      });
      if (!jobs.length) console.log("  no jobs");
      printNotes(notes);
      return;
    }

    case "people": {
      if (!values.company && !values.keywords) throw new Error("give --company, --keywords, or both");
      const { people, company, notes } = await client.searchPeople({
        keywords: values.keywords ?? client.PRESETS[preset],
        company: values.company,
        location: values.location,
        limit,
      });
      if (company) console.log(`at ${company}:`);
      printPeople(people);
      printNotes(notes);
      return;
    }

    case "for-job": {
      if (!values.id) throw new Error("--id <jobId> is required (npm run cli -- list shows ids)");
      const job = await store.get(values.id);
      if (!job) throw new Error(`no tracked job "${values.id}"`);
      const profile = await loadProfile();
      const { people, company, notes } = await client.findAtCompany(job.company, preset, limit ?? 8);
      console.log(`${job.role} at ${company ?? job.company}\n`);
      printPeople(people);
      printNotes(notes);
      if (people.length) {
        const first = people[0]!;
        const note = client.inviteNote({
          firstName: first.name.split(/\s+/)[0],
          role: job.role,
          company: job.company,
          senderName: profile.sender.name || "",
        });
        console.log(`\nA note for ${first.name} (${note.length} characters):\n  ${note}`);
        console.log(`\nSend it:\n  npm run cli -- linkedin invite --to ${first.profileUrl} --job ${job.id} --note "${note.replace(/"/g, '\\"')}"`);
      }
      return;
    }

    case "invite": {
      if (!values.to) throw new Error("--to <profile> is required");
      await preview("invite", values.to, values.note);
      if (values["dry-run"]) {
        console.log("\n  dry run: nothing sent");
        return;
      }
      if (!values.yes && !(await confirm("\nSend this invite?"))) {
        console.log("  not sent");
        return;
      }
      const { person } = await client.invite(values.to, values.note, { jobId: values.job });
      console.log(`  ✓ invite sent to ${person.name || values.to}`);
      return;
    }

    case "message": {
      if (!values.to || !values.text) throw new Error("--to <profile> and --text <text> are required");
      await preview("message", values.to, values.text);
      if (values["dry-run"]) {
        console.log("\n  dry run: nothing sent");
        return;
      }
      if (!values.yes && !(await confirm("\nSend this message?"))) {
        console.log("  not sent");
        return;
      }
      const { person } = await client.message(values.to, values.text, { jobId: values.job });
      console.log(`  ✓ message sent to ${person.name || values.to}`);
      return;
    }

    case "inbox": {
      const threads = await client.inbox();
      if (!threads.length) console.log("  no conversations");
      for (const thread of threads) {
        const mark = thread.fromOutreach && thread.lastFromThem ? "★ reply " : thread.lastFromThem ? "  them  " : "  you   ";
        console.log(`${mark}${thread.with}${thread.unread ? ` (${thread.unread} unread)` : ""} · ${thread.at?.slice(0, 10) ?? ""}`);
        if (thread.lastMessage) console.log(`         ${thread.lastMessage.replace(/\s+/g, " ").slice(0, 140)}`);
      }
      return;
    }

    case "log": {
      const entries = (await guard.history()).filter((entry) => entry.kind === "invite" || entry.kind === "message");
      if (!entries.length) console.log("  nothing sent yet");
      for (const entry of entries.slice(0, 50)) {
        console.log(`  ${entry.at.slice(0, 16).replace("T", " ")}  ${entry.kind.padEnd(7)} ${entry.name ?? entry.memberId ?? ""}${entry.outcome === "uncertain" ? "  (unconfirmed)" : ""}${entry.jobId ? `  [${entry.jobId}]` : ""}`);
      }
      return;
    }

    default:
      console.log(LINKEDIN_USAGE);
      if (command && !values.help) throw new Error(`unknown linkedin command "${command}"`);
  }
}
