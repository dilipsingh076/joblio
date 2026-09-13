# solo — job applications, on your own machine

The single-user version. It runs locally, keeps everything in files, and sends through your own SMTP.

**No backend. No database. No account.** Your CV, the openings and the drafted letters are files inside
this directory, and nothing leaves the machine except the applications you send.

```bash
cd solo && npm install
npm run fetch     # pull new openings, keep the ones your CV supports
npm run draft     # write a letter for each
npm run send      # send them, one at a time, with a confirmation
```

Or `npm start` for the same thing with a screen, at http://127.0.0.1:4321.

## What it does, in order

1. **Fetches** openings from Hacker News' monthly thread, company job boards (Greenhouse, Lever,
   Ashby, Workable), and the remote job feeds. `fetch` can run from cron — it needs no browser.
2. **Ranks them against your CV** and holds back the ones nothing in it supports. This is not a
   nicety: an early version sent applications to housekeeping, nursing and data-entry roles.
3. **Writes a letter per opening** from your CV, locally with Ollama, or with Claude if you have a
   key. It refuses to claim a technology your CV does not mention.
4. **Sends by email** where the listing published an address, one at a time with a pause, capped, and
   never twice to the same recruiter.

Roughly one opening in ten publishes an address — measured on this feed, and only Hacker News does it
at all. For the rest the letter is written and you paste it into the employer's form, which is the
part that was never slow.

## What this is not

This is not the multi-user product. The repository it currently sits in also holds a web app on
Supabase, with accounts and hosted sending, for other people to use. `solo/` is for you, and it does not
depend on any of it — no import climbs out of this directory, which is checked.

`shared/` is here as its own copy, under `solo/shared/`. That is what standing alone costs: the same
judgement — which roles fit, what a letter may claim, how a batch is allowed to behave — exists twice.
While both copies live in one repository a gate compares them. Once this directory becomes its own
repository, nothing can, and they are genuinely independent from that day.

## Setup

`solo/` is a whole program. Nothing above this directory is read, so you can copy it anywhere or lift it
into its own repository and it still runs.

```bash
cd solo
npm install
cp .env.example .env      # then fill in SMTP_HOST, SMTP_USER, SMTP_PASS
```

Then put your own things in `profile/` — this is where letter quality comes from:

| File | What goes in it |
| --- | --- |
| `profile/cv.md` | Your CV as markdown. A letter may use **only** facts that appear here |
| `profile/cv.pdf` | The file attached to every emailed application |
| `profile/sender.json` | Your name, email, phone, links — `npm run cli -- sender` fills it from the CV |
| `profile/answers.md` | Notice period, visa status, relocation, salary. Blank is safe; a letter simply will not mention them |

Check where you stand at any point:

```bash
npm run doctor
```

## Running it

```bash
npm start                      # the screen, at http://127.0.0.1:4321
```

Or without a browser, which is what a scheduled run uses:

```bash
npm run fetch                  # new openings, ranked against your CV
npm run draft                  # a letter for each
npm run send                   # send, one at a time, with a confirmation
npm run cli -- --help          # everything else
```

`npm run fetch` needs nothing but the network and your CV, so it can go in cron or launchd:

```
0 9 * * *  cd /path/to/solo && /usr/local/bin/npm run fetch
```

## What it needs, and what it does not

**Needs:** Node 20.19 or newer, an SMTP account, and a CV. That is all.

**Does not need:** a database, a server, an account, an API key, or a network service of any kind beyond
your own mail host. Drafting runs locally against [Ollama](https://ollama.com) if you have it; without
it, letters come from the templates in `templates/`. An Anthropic key is optional and only changes who
writes the prose.

## Two programs

| | `npm start` | `npm run board` |
| --- | --- | --- |
| For | you | anyone |
| Binds | `127.0.0.1` only | `0.0.0.0` |
| Can send email | yes | **no** |
| Can read a mailbox | yes | **no** |
| Can read your tracker | yes | **no** |
| Stores about a visitor | — | **nothing** |

The board is a separate program, and that separation *is* the security model rather
than tidiness. [src/public-server.ts](src/public-server.ts) imports `feed`,
`draft/template`, `profile`, `paths` and `types` — and transitively never reaches
`mail`, `inbox`, `store`, `batch` or `followup`. So no route there, however
carelessly written later, can send mail, read a mailbox or touch anyone's
applications. Checked: `/api/send`, `/api/inbox/scan`, `/api/health`,
`/api/followups` all return 404 on the board, because those routes do not exist in
that program.

### The public board

A visitor gets the shared feed of openings and a letter written from a CV they
paste. Nothing about them is stored: the CV lives in their own browser
(`localStorage`), arrives in the request that needs it, and is gone with the
response. There are no accounts.

Applying never goes through the server. For a listing with an address the page
builds a `mailto:` link — their own mail app opens with the address, subject and
letter filled in, and they press send. For a link-only listing it opens the
listing. So there is no credential to store, no deliverability to ruin, and no way
for this to become a bulk mailer.

**A visitor's letter uses only their own words.** This took two fixes worth
recording. `templates/snippets.md` is hand-written first-person prose — "*Micro-frontend
architecture taught me most of what I know*" — and rendering it for a stranger put a
claim about React work into the letter of a Python engineer who had never touched it.
Likewise the letter said "my CV is attached" when a `mailto:` carries no attachment.
For anyone but the owner, the letter now draws on sentences lifted from the CV they
pasted, and claims an attachment only when there is one.

Letters come from templates, not the model: a shared model manages **9.4 letters a
minute for all visitors put together**, where a template render is instant and
unlimited. Rate limited at 40 letters a minute per address — enough that clicking
through a page of roles never hits it, low enough to stop a script.

## The web UI

```bash
npm start           # then open http://127.0.0.1:4321
```

This is the main way to use it. Five places, each named after the question it answers:

| Where | What it is for |
| --- | --- |
| **Jobs** | Home. Where everything stands, then your full list with editable cells. The badge counts what still needs a letter |
| **Find jobs** | Job sources, paste, CSV, manual entry. Everything is previewed before it is saved |
| **Send** | Choose what to send → watch it go → read how it went. One screen that advances |
| **Replies** | Who answered, what bounced, what is due a nudge, and every past run |
| **Settings** | What your letters may say about you, your CV's state, and the letter templates |

This replaced eight numbered steps with tick marks. The numbering implied a one-time
setup wizard for something you use daily, and worse, "Dashboard" and "Data preview" both
showed your jobs — two homes with no way to guess which one you wanted. The dashboard
also offered eight equal buttons, three of which ("Draft what you can send", "Draft all
23 undrafted", "Redraft everything") were the same verb at different scopes, which is not
a decision anyone can make from a label. There is now one recommended action, one
alternative, and a line saying why; the scoped variants live on the jobs table next to
the rows they act on, where the scope is visible instead of described.

**Settings → About you** is the one worth filling in first. Four standing answers —
notice period, visa status, relocation, salary — and until at least one is there, letters
are forbidden from mentioning any of them and reply-drafting stays off. It was previously
only reachable by hand-editing `solo/profile/answers.md`, which is why that file sat empty
through the first 56 applications.

Deep links: `?step=<name>` opens a step, `?batch=<id>` reopens a run — rejoining
the live progress if it is still going — and `?id=<job-id>` selects a job.

**Drafting from the UI.** "Draft the undrafted" and "Redraft everything" on the
Dashboard run as a batch with the same progress screen, estimate and stop button
that sending has. A run of 55 jobs takes about 17 minutes, so it is built to be
left alone and checked back on; closing the tab does not stop it.

**Select all** applies to the rows currently shown, not the whole list, and skips
jobs already applied to — selecting hidden rows used to queue jobs with no draft
(which then fail) and re-mail recruiters who had already replied.

The header strip always shows which drafting provider is live (Claude, the local
Ollama model, or templates), whether SMTP is configured, and whether real sending
is armed. In email-only mode the WhatsApp indicator is hidden rather than sitting
there permanently warning about something you are not using.

A tick on a step in the nav means you have actually done it — data loaded, drafts
written, a run finished — not merely that you clicked past it. The Dashboard leads
with the one action that follows from where you are: add data, draft what is
undrafted, or choose what to send.

Columns that hold nothing collapse. A pasted list often gives only a role and a
contact, and a column of 55 dashes for Company and Location was harder to read
than no column at all. Cells in Data preview read as text until you click into
one, so the list looks like data rather than a 275-box form.

**Rehearse first.** A dry run walks the whole selection, reports exactly what
would happen per item, and connects to nothing. It is paced like a real run (up
to a second per item) so you can watch it unfold, and it records to History like
any other run.

It binds to `127.0.0.1` only and refuses requests whose `Host` header isn't
localhost — it reads your CV and can send email, so it is not something to expose.
The **Send** button is disabled unless `ALLOW_SEND=1`, and still asks for
confirmation; **Preview send** always works and connects to nothing.

Set a different port with `UI_PORT`.

## Using it from the CLI

```bash
# 1. Load the job list (a file, or piped on stdin)
npm run cli -- ingest jobs.txt
npm run cli -- ingest --dry-run jobs.txt     # preview the parse, write nothing

# 2. See the tracker
npm run cli -- list
npm run cli -- list --status DRAFTED

# 3. Draft applications into out/<id>/
npm run cli -- draft --all
npm run cli -- draft --id acme-llc-devops-engineer --force
npm run cli -- draft --all --template-only   # skip Claude entirely

# 4. Read one exactly as it would be sent
npm run cli -- show --id acme-llc-devops-engineer

# 5. Send by email
npm run cli -- send --all --dry-run          # preview, connects to nothing
npm run cli -- send --id acme-llc-devops-engineer
npm run cli -- send --all --limit 5

# 6. WhatsApp — prints the message and a click-to-chat link you open
npm run cli -- whatsapp --all
npm run cli -- whatsapp --id acme-llc-devops-engineer --send   # via Twilio, if configured

# 7. Record what came back
npm run cli -- status --id acme-llc-devops-engineer --set REPLIED

# 8. Clean up a bad parse — ingest only ever adds, so removal is explicit
npm run cli -- remove --id some-wrong-record
npm run cli -- remove --source pasted-list --yes   # drop a whole batch and re-paste
```

Statuses: `NEW` → `DRAFTED` → `SENT` → `REPLIED` / `REJECTED` / `GHOSTED`.

## After the send

The app used to stop at the send. 42 applications had gone out and the tracker
recorded zero replies, because nothing ever looked — the only way to know was to
read the inbox by hand every day, matching senders against 40 addresses.

**Check for replies** (Dashboard) reads the mailbox over IMAP using the SMTP
credentials already in `.env` — a Gmail app password works for reading too, so
there is nothing extra to set up. It:

- moves a job to **REPLIED** when mail arrives from an address you applied to,
  ignoring out-of-office and "application received" auto-acknowledgements, and
  ignoring anything that predates the application;
- records a **bounce**, which is the more useful half. A dead address looks exactly
  like silence, so without this you wait on an inbox that never received anything —
  and the queue behind that address stays blocked. A bounced address is never used
  again.

**Scanning reads envelopes only**: who wrote, when, and the subject. No message
body is read. A body is fetched only when you press **Draft an answer** on one
reply, and only that message. Nothing is marked, moved, deleted or sent.

### Follow-ups

An application with no answer is not a closed door, and a nudge is the cheapest
thing in a job hunt. Anything sent more than `FOLLOW_UP_AFTER_DAYS` ago (default 7)
with no reply appears on the Dashboard, ready to rehearse or send. One per
application ever, one per address per run, never to an address that replied or
bounced.

The nudge is written from a template, not by the model. A 60-word "is this still
open?" note is formulaic, and `qwen2.5:3b` wrote 34-41 words against a 60-word ask
on every attempt — three wasted generations per nudge, about 14 minutes across 42
applications, to arrive back at the template. `FOLLOW_UP_MODEL=1` tries the model
first and keeps the template as the floor.

### Answering what they ask back

The reply to an application is nearly always the same questions: notice period,
visa status, salary, availability for a call. **Draft an answer** writes the reply
from `solo/profile/answers.md` — which is what that file was always for; until now it
only ever stopped the letters inventing things.

If the question asks something the file does not answer, it refuses and says which
line to fill in. It does not guess your notice period on your behalf. Editing
`answers.md` takes effect immediately — the profile cache is keyed on the file's
modification time, so you do not have to restart anything.

## Where the openings come from

Pasting a list works, but the interesting question is which automated source suits
this app. The constraint is narrow: it applies **by email**, so a source has to
carry a contact address. Everything below was checked rather than assumed.

| Source | Works keyless? | Carries an address? |
| --- | --- | --- |
| **HN "Who is hiring"** | yes — Algolia, no key, no account | **yes** |
| Your own inbox (job alerts) | yes — the IMAP credentials already set | no, apply links |
| Greenhouse / Lever per company | yes | no |
| RemoteOK, Remotive, Himalayas, Jobicy | yes | no |
| Arbeitnow | yes, but returned Berlin and München — EU only | no |
| **Your Indeed / LinkedIn alert emails** | yes — already in your inbox | no, apply links |
| **Adzuna** | needs one free key, no card | no |
| Careerjet, Jooble | needs a free key and signup | no |
| **LinkedIn, Indeed via the browser extension** | yes — your own browser, your own login | no, apply links |
| Scraping LinkedIn / Indeed from a server | against their terms, and gets accounts banned | — |

So **Hacker News is the only free, global, keyless source this app can send to**,
and it is what the Add data screen imports. Everything else arrives in
**apply-by-link** mode: the app writes the letter and tracks the application, and you
submit it through the listing's own form.

### The browser extension — LinkedIn and Indeed

These two hold most of the market and neither publishes a free API. The extension in
[extension/](extension/) reads job pages **you** open, in **your** browser, under a
session **you** established, and posts the rows to `/api/sources/import` on this
machine. Install it by loading `extension/` at `chrome://extensions` with Developer
mode on — see [extension/README.md](extension/README.md).

The browser is on your machine rather than on a server on purpose. A server-side
browser means users typing their LinkedIn password into something the operator
controls, with session cookies on the operator's disk — one breach hands over every
account, and there is no way to design that risk away. It is also the version that
gets accounts locked: LinkedIn challenges logins from datacenter IPs almost every
time, and repeated challenges lock the account. Traffic from your own browser looks
like what it is.

The trade is that it only sees pages you actually visit. It will not crawl the site
overnight, and nothing here tries to look like a human to avoid detection.

Two safety properties worth knowing:

- **An imported row can never become an email target.** The server drops
  `contactEmail` even when a row carries one — every field came out of a page's
  markup, which is employer-written text nobody vetted. See `IncomingRow` in
  [src/sources/imported.ts](src/sources/imported.ts).
- **The import route is closed to web pages.** It requires
  `content-type: application/json` (which forces a CORS preflight), never answers
  that preflight, sends no CORS headers, and refuses any `Origin` that is a website.
  Without the content-type requirement any site you had open could POST fabricated
  listings into your tracker.

Captured roles expire after 21 days. `DELETE /api/sources/import` forgets them, as
does "Clear captured" in the extension popup.

### Your job alert emails

The largest source here, and nothing is scraped: roughly 1,800 Indeed and 150 LinkedIn
alerts a month, each already a list of roles matching a search you saved.

Because it is also the most invasive thing in this codebase, the limits are structural
rather than a matter of care — see [src/sources/alerts.ts](src/sources/alerts.ts):

- **Only the allowlisted senders are ever fetched.** The IMAP search is constrained to
  From addresses at `indeed.*` and `linkedin.com`, so a message from anyone else is
  never requested, let alone read.
- **Bodies are parsed and discarded.** What persists is company, role and link. No
  message text, subject, sender or message id is written to disk.
- **It only runs when you ask.** `POST /api/sources/alerts` refuses without
  `consent: true`, and the button says exactly what will be opened. There is no timer.
- **Read-only.** Messages stay unread, the same guarantee `inbox.ts` gives.

### Adzuna

The one source needing a key, and the only one worth the exception: it indexes the
general market across 20 countries including UAE and India, which is the gap the others
leave. The key is free with no card — sign up at developer.adzuna.com, then set
`ADZUNA_APP_ID`, `ADZUNA_APP_KEY` and `ADZUNA_COUNTRY` in `.env`. Without a key the
source is inert and reports why; nothing else breaks.

## Not writing to the same recruiter twice

The duplicate-send guard reads a standalone ledger,
[data/sent-addresses.json](src/sentlog.ts), as well as the job rows.

It used to read only the rows, which tied a safety property to whether a row still
existed. Deleting a batch of out-of-field jobs — an ordinary tidy-up — silently removed
the app's memory of having applied, and 15 recruiters became eligible for a second letter
about a job they had already been written to about. Tidying your job list is not the same
as saying "write to these people again".

The ledger holds only an address, a timestamp and a count. Nothing removes an entry, so
deleting a job now loses the job and keeps the promise.

### Importing from Hacker News

Two requests, no key: one finds the newest thread, one fetches every comment. Then
each top-level post is parsed into an opening. Filters for *has an address* and
*remote only*, plus a term the post must mention.

Measured on two threads, because the yield differs: the occasional "who is hiring
right now?" thread gave 480 posts, 149 with an address (31%) and 248 remote (52%);
the regular monthly thread gave 183 posts, 108 parsed, 25 with an address, 62
remote. The addresses belong to hiring managers rather than a `careers@` inbox.

**Roughly half these roles are remote**, which matters more than the count: a
remote role needs no visa and no relocation, so a CV from India competes on the
work rather than on paperwork.

Two details worth knowing. The post convention is a pipe-delimited first line, but
the field *order* is not fixed — real posts include `ngrok | San Francisco |
ONSITE | Full-time | url` and `Sequoia Capital | Full Time | Platform Engineer |
url` — so the company is taken first and the rest classified by what they look
like. And a thread more than 45 days old is refused: Algolia's relevance-ordered
search returned the **August 2020** thread as its top hit, and importing that
would have added six-year-old listings to the tracker.

### Applying by link

Most free sources give an apply URL and no address — 45 of the 62 listings imported
from one Hacker News thread. Those cannot be emailed, but the letter is still worth
writing and the application still worth tracking.

Open the row in Data preview and press **Copy letter & open the listing**. The
letter goes to the clipboard, the listing opens, and the application is recorded as
`appliedVia: "link"`. From there the tracker behaves sensibly: it counts as sent,
the address cooldown does not apply because there is no address, and no follow-up
is offered because there is nobody to follow up with.

The letter has to exist first — pressing it without a draft is refused rather than
recording an application you have not made.

## Sending is gated on purpose

Eight things stand between a draft and a stranger's inbox:

1. `ALLOW_SEND=1` must be set in `.env`. Without it `send` refuses outright.
2. `--dry-run` renders the full message and never opens a connection.
3. Otherwise each send prints the message and waits for a typed `y`. `--yes`
   skips that only when you pass it deliberately.
4. Sends are spaced by `SEND_DELAY_SECONDS` (default 20) and can be capped with
   `--limit`.
5. A draft carrying an unfilled placeholder, or a claim `solo/profile/answers.md` does
   not support, is refused — see "What the letters may not claim".
6. **A role outside your CV's field is refused.** 13 of the first 40 applications
   went to ?FIT roles — housekeeping, nursing, accountancy — from a React and Node
   CV, with the warning on screen the whole time. A warning was not the right
   control, so those are now skipped; click the **?FIT** tag on a job in Final
   review to allow that one deliberately.
7. **An address that bounced is never written to again.**
8. **One application per recipient address per run.** Your list had 10 different
   roles all pointing at `jobs@latinumhr.com`; ten applications arriving together
   reads as spam and costs you a recruiter who posts often. The best-matching role
   goes out, the rest are held back with the reason recorded and stay selected for
   a later batch. Final review tells you this before you start, not after.

   The cooldown now spans runs, not just one batch. Two runs an hour apart each
   sent to addresses the other had already used, and two recruiters received
   duplicates that way. `ADDRESS_COOLDOWN_DAYS` (default 7) is how long an address
   rests before it can be written to again.

Recipient addresses come out of a transcribed list, i.e. untrusted text, so
addresses are validated strictly before use — anything with a line break, a
second address, or a malformed domain is refused rather than sent.

A send failure is recorded per job in `lastError` and the batch continues; one
stale address does not stop the rest.

## WhatsApp — read this before wiring up an API

There are two paths, and the difference is a platform rule, not a limitation of
this code.

**Click-to-chat link (default, works now).** The app builds a `wa.me` link with
the message pre-filled. WhatsApp opens, you press send. No account, no
credentials, no approval — and it is the only way to message someone who has not
messaged you first. In the UI this is **Open WhatsApp**; on the CLI it is what
`whatsapp` prints. Because the send happens inside WhatsApp, the app can only
record *that you opened it*, which is what the `WA` tag turning solid means.

**API send (optional, narrow).** With `TWILIO_*` set, `Send via API` /
`whatsapp --send` posts through Twilio. Be clear about what this can and cannot
do: WhatsApp only permits a business-initiated message to a number that has not
messaged you within 24 hours **if it uses a template pre-approved by Meta**. A
free-form application message to a cold recruiter number is rejected — Twilio
error `63016`, which the app surfaces with that explanation. It is genuinely
useful once a recruiter has replied to you, or with an approved template. For
cold outreach, use the link.

Phone numbers are normalised to E.164, so `050 123 4567`, `+971 50 123 4567`,
`00971501234567` and `(050) 123-4567` all resolve to the same number. Local
formats assume `DEFAULT_COUNTRY_CODE` (971). Anything that cannot be resolved
confidently is rejected rather than guessed — a wrong number means messaging a
stranger.

## Ingest

The parser handles three layouts and picks by inspection:

```text
| Company | Position | Email |          <- pipe / markdown table
|---------|----------|-------|

Company: Acme LLC                       <- labeled blocks
Role: DevOps Engineer
Email: jobs@acme.ae

1. Acme LLC - DevOps Engineer - jobs@acme.ae     <- one per line
```

A fourth shape is common and handled specially: **no company at all**, just a role
and a contact —

```text
Data Entry Operator — careers@ontimeuae.ae
System Administrator — Whatsapp: +971509562357
```

When a line starts with something that reads like a job title, the whole line is
taken as the role and the company is left empty. Drafts then address "the hiring
team" instead of inventing an employer name, and the list shows `—` in the company
column.

Emails, phone numbers and URLs are pulled out by pattern wherever they appear,
along with any label in front of them, so `Whatsapp: 050…` does not leave
"Whatsapp" stuck in the role. Every email is kept — the first becomes the contact,
the rest go into notes. Layout detection is proportional: a few lines containing a
`|` (two emails, or several titles in one entry) will not make the whole list look
like a table.

Preview first and read the warnings — anything it could not parse confidently is
reported rather than silently dropped, including a phone number that does not look
valid for `DEFAULT_COUNTRY_CODE`. The original text is kept in each record's `raw`
field, so a mis-parse is always recoverable.

Re-ingesting the same list is safe: existing records keep their status and only
gain newly-known fields. Ingest never deletes, so if a parse went wrong use
`remove --source <name>` and paste again.

## Drafting

A draft is generated one field at a time, and by default only the field you are
going to send:

| Field | Generated | Cost on a local model |
| --- | --- | --- |
| **email** (subject + body, 120–180 words) | always | ~13 s |
| **WhatsApp message** (40–70 words, written like a chat message) | unless `EMAIL_ONLY=1` | ~5 s |
| **cover letter** (250–350 words) | only on request — it is never emailed | ~21 s |

`EMAIL_ONLY=1` is the default. It hides the WhatsApp column and skips generating
that message, which is most of the reason a 55-job run takes about 17 minutes
rather than an hour and a half. Set `EMAIL_ONLY=0` to bring WhatsApp back.

Pick fields explicitly with `npm run cli -- draft --fields email,whatsapp`, and
add a cover letter to an existing draft with `npm run cli -- draft --id <id>
--cover` (or the button on the job in Final review).

**Why one field per call.** Asking for all four at once produced 1333 tokens in
92 s and a 389-word email against a 120–180 word spec. Asking for the email alone
produced 161 words in 225 tokens. Generation is the entire cost — warm prompt
evaluation is 0.22 s — so several small focused calls are both faster and more
accurate than one large one. Concurrency was measured too and does not help:
Ollama serialises requests.

Three providers, tried in order — whichever is available wins, and every draft
records which one produced it:

| Provider | Cost | Quality | Setup |
| --- | --- | --- | --- |
| **Claude** (`claude-opus-5`) | ~$0.05/job | Best; follows length and tone instructions closely | `ANTHROPIC_API_KEY` |
| **Ollama** (local) | Free | Genuinely tailored — picks the relevant CV experience — but follows instructions loosely | `ollama serve` + `ollama pull qwen2.5:7b` |
| **Templates** | Free | Fixed wording with a role-matched paragraph | Always available |

Pin one with `DRAFT_PROVIDER=claude|ollama|template`, or per-run with
`npm run cli -- draft --provider ollama`.

### Free local drafting with Ollama

```bash
brew install ollama
ollama serve                 # leave running (or: brew services start ollama)
ollama pull qwen2.5:3b       # ~1.9 GB disk — the default
npm run cli -- doctor        # confirms it is picked up
```

**Which model.** Measured on an M3 against the real prompts, five drafts each:

| Model | Per email, tidied and in spec | Delivered words |
| --- | --- | --- |
| `qwen2.5:3b` (default) | **11.8 s** | 133 mean |
| `qwen2.5:7b` | 52.3 s | 154 mean |

Neither breaks a claim rule. The gap is bigger than the parameter count suggests
because a 3B model needs a longer ask to hit the target, and a 7B pays for every
extra word at half the token rate — so the requested length follows the model size.
`OLLAMA_MODEL=qwen2.5:7b` if you prefer its prose and do not mind the wait.

**The length is checked after tidying, not before.** Measuring the model's raw
reply let 74-word letters through: the floor passed, and then the empty sentences
that had been making up the difference were removed. A draft that comes out short
is regenerated with the shortfall named and told to spend the extra words on a
second concrete example rather than on saying it is confident.

**What does not help**, both measured rather than assumed: request concurrency
(4 concurrent drafts gave 17.1 tok/s against 16.6 sequential — a single decode
stream already saturates this machine's memory bandwidth, and `OLLAMA_NUM_PARALLEL`
changes nothing), and trimming the prompt (warm prompt evaluation is 0.2 s).
Generation is the whole cost, so the only levers are a smaller model and fewer
words.

Expect 13–30 s per email draft on a laptop, measured at 17.5 tokens/s on an
M3 (the first call also loads the model into RAM, and `OLLAMA_KEEP_ALIVE`,
default `10m`, keeps it there between jobs so a batch pays that once).
`OLLAMA_MODEL=llama3.2:3b` is roughly half the size and faster if RAM or disk is
tight.

Drafting a batch from the UI shows live progress, a running estimate and a stop
button, and you can close the tab and come back — the progress URL rejoins the
run. Starting the UI loads the model in the background, so the first draft does
not pay the 21 s that loading costs.

**Draft what you can send** drafts one letter per recipient address and skips roles
marked ?FIT. Sending only takes one application per address per run, so drafting
ten letters to one recruiter spends minutes on nine that stay on disk. On a 55-job
list that is 23 drafts instead of 43 — about two minutes instead of five.

Only one run happens at a time. A second request while a run is going is refused
and points at the run in progress, because two runs over the same jobs each drafted
everything, each overwrote the other, and both crawled — Ollama serves one request
at a time.

**What to expect from a local model.** It uses only what is in your CV — in
testing it correctly reached for the sysadmin experience on a System
Administrator role rather than the DevOps material. But it follows negative
instructions loosely: it will occasionally use the "I am writing to express my
interest" phrasing the prompt forbids, and run shorter than the target length.
**Read what it wrote before sending.** That is what step 5 is for.

### The template path is the fast one

Templates render instantly and free for every job, where a model costs 13-25s each
and has to be re-run when the CV changes. That makes them worth getting right, so
the Templates screen is built for it:

- **Live preview** — the template rendered against a real listing as you type,
  with a word count. Substitution happens server-side, so the preview cannot
  disagree with what actually gets sent.
- **Example listing** — none of a pasted list's rows may carry a company, which
  hides exactly the clauses most likely to read wrong. The example has every field
  filled, so `{{companyClause}}` and `{{locationClause}}` are visible.
- **Variable reference** — every `{{variable}}` with its real value for that job,
  including the ones that are empty. Click one to insert it.
- **Rewrite with Ollama** — the local model rewrites the prose while keeping the
  structure and variables. Nothing is saved until you read it and press save,
  because a bad template goes out fifty times.

A rewrite is validated harder than a draft: it is rendered and the *output* is
checked for unknown variables, leftover placeholders, unsupported claims and
length. Two faults are repaired rather than rejected — a missing `Subject:` line
and `at {{companyOrTeam}}` (which renders "at your team") — because both are
mechanical. Faults that need judgement are rejected and regenerated: a hardcoded
project name, for instance, would put the same project in all fifty letters.

Role snippets are hand-edited only. Their `## name: keywords` headers decide which
paragraph matches which role, so a rewrite would silently change the matching.

### Letters lead with projects, not employers

A letter saying "on the PDMI project I built scalable micro-frontends" beats one
saying "at Declone Labs I was a Front-end Developer" — the work is the evidence.
Both the model prompts and the template's `{{projects}}` variable read the project
list out of `solo/profile/cv.md`, pick the two closest to the role being applied for,
and cite those, naming the employer in parentheses after the project.

Nothing here is invented: if cv.md does not name a project, none is cited.

### The experience figure lives in one place

`solo/profile/cv.md`'s summary line is the single source. The template quotes it, the
prompts state it as a fact, and a draft that gives a *different* number is
rejected at draft time and blocked at send time.

That last part matters after you edit the CV. Raising the summary from "4+" to
"7+" left nine already-generated drafts saying "four years" — which would have
gone out alongside a CV saying otherwise. The check catches that instead of you
having to remember. Redraft after changing the figure.

### How the letters are kept readable

Auditing 53 generated drafts turned up habits rather than one-off mistakes, so each
one is handled where it belongs — repaired if the fix is mechanical, regenerated if
it needs different content.

| What the drafts did | Before | After | Handled by |
| --- | --- | --- | --- |
| "at your company" when the listing named no employer | 51/53 | 0 | removed |
| "aligns perfectly with", "a wealth of experience" | 47/53 | 0 | replaced with the plain form |
| Asserted what the employer wanted, from a listing that said nothing | 27/53 | 0 | sentence dropped |
| No sign-off | 28/53 | 0 | added |
| "I believe my experience…", "I am confident…" carrying no fact | 22/53 | 0 | sentence dropped |
| No greeting | 9/53 | 0 | added |
| Admired the candidate's own work — "impressed by my experience…" | 7/53 | 0 | **rejected, regenerated** |
| "a wealth of experience" | 5/53 | 0 | replaced |
| "over 7+ years" (hedged twice) | 2/53 | 0 | fixed |
| One unbroken paragraph | 2/53 | 0 | — |
| Claimed a tool the CV never mentions — "my expertise with Odoo" | 1 | 0 | **rejected, regenerated** |

Two conventional closings are left alone — "Please find my CV attached" and "I look
forward to discussing…" appear in most letters and are ordinary business English.
Each recruiter sees one letter, so sameness across the batch costs nothing.

`notes` is not a job description. For these listings the parser had put a second
contact address there — "also: hrdesk@example.com" — and counting that as a
description licensed two letters to reference "your requirements" for an opening
that was a job title and two email addresses. A description now has to read like
one: 25+ characters of prose once addresses, URLs and phone numbers are stripped.

Subject lines are normalised too. The 53 used six shapes, and stray tails like
`- cv attached` and `- Relevant Projects`; one appended the candidate's *own*
employer to the job title. A subject is kept if it names the role and carries no
junk, and replaced with `<Role> — <Name>` otherwise.

**Why repair rather than reject.** Rejecting all of it cost two regenerations on
nearly every draft — 21.8 s each against a 6.4 s floor — and changed nothing about
what the letters said, because the offending sentences carried no information.
Only the two faults that need different *content* are rejected.

**Why the prompt says almost none of this.** Four style rules in the user turn made
the 3B model start leaving `[Your Name]` placeholders: its instruction-following
budget is finite, and spending it on style costs correctness elsewhere. One line
survives in the prompt — name only tools in the CV, never admire your own work —
and everything repairable is repaired after the fact.

### What the letters may not claim

`solo/profile/answers.md` is the list of things a recruiter will ask that your CV
cannot answer: notice period, visa status, willingness to relocate, salary. Until
you fill a line in, the letters are not allowed to mention that topic at all —
the prompt does not ask for it, and a draft that states it anyway is rejected and
regenerated.

This is not hypothetical. With that file blank, 10 of 11 drafts wrote "I am
available to start as soon as possible and am willing to relocate" — a
commitment to move country that you never made, in an application a recruiter may
hold you to. One had already been emailed before the check existed.

Fill the lines in and the same letters will use them: an answered topic is a
licensed topic, with no code change. Sending is blocked while a draft carries an
unsupported claim, so if `send` refuses, either answer the line or redraft.

### The ?FIT warning

A pasted list often mixes fields — yours had Housekeeping Supervisor and
Registered Nurse alongside the IT roles. A model asked to write those letters
will not invent experience, but it will reach: one local draft argued that
Terraform could help "automate cleaning schedules". Jobs whose role has nothing
to do with your CV are marked **?FIT** in Data preview and Final review, and
counted on the Dashboard. It is advisory — review or remove them rather than
sending.

Claude is instructed to use only facts present in `solo/profile/cv.md` and never to
leave a placeholder. Read what it wrote before sending it; that is what `show` is
for.

Drafts are cached in `out/<id>/`, so re-running `draft` costs nothing unless you
pass `--force`.

**Cost:** roughly $0.05 per job. Your CV and instructions are sent as a cached
prompt prefix, so only the first job in a run pays full price for them — the
`cache read` figure printed per job is how you confirm that is working. If it
stays at 0 across a run, something volatile has leaked into the prompt prefix.

## Layout

```text
data/jobs.json     the tracker (gitignored)
profile/           you: CV, answers, contact details (gitignored)
templates/         fallback email, cover letter, role snippets
out/<id>/          generated draft.json, email.txt, cover.md (gitignored)
data/batches.json  every send run, for the History step (gitignored)
templates/         fallback email, cover letter, WhatsApp message, role snippets
web/                the web UI — React, built with `npm run web:build`, served by `npm start`
src/
  cli.ts           commands
  server.ts        local HTTP server + JSON API behind the UI
  ingest.ts        pasted list / CSV -> records
  store.ts         the only thing that touches data/jobs.json
  batch.ts         sequential send runner, live snapshots, run history
  templates.ts     read/write the templates from the UI (allowlisted paths)
  phone.ts         phone normalisation + wa.me link building
  draft/claude.ts  Claude call, cached prefix, structured output
  draft/template.ts  no-API fallback
  mail.ts          SMTP, address validation, send guards
  whatsapp.ts      click-to-chat link + optional Twilio send
```

## The portal — anyone can use it

```bash
npm run portal        # then open http://127.0.0.1:4400
```

A third program, beside `npm start` (yours) and `npm run board` (the read-only list).
Someone arrives, hands over a resume, and gets the openings that match it with a letter
already written for each.

### The flow

| Step | What happens |
| --- | --- |
| **1 Resume** | Upload a PDF or `.docx`, or paste the text. See [src/resume.ts](src/resume.ts) |
| **2 Check** | Every extracted field is shown with the line it came from and how much to trust it, and is editable. **Not optional** — a mis-read address sends a letter nowhere and a mis-read name addresses a stranger wrongly |
| **3 About you** | Notice period, visa, relocation, salary. Blank means letters may not mention it |
| **4 Preferences** | City or remote, and the roles they want |
| **5 Their jobs** | Matched against their own CV, in-field first, with a letter per job |

### Why it cannot send mail

For a listing with an address the page opens **their** mail client with everything filled
in; for the rest it opens the employer's form. So there is no credential to store, one
user cannot damage another's deliverability, and this cannot become a bulk mailer. The
cost is honest: the portal cannot detect replies or send follow-ups for them, because it
has no access to their mailbox. They mark an application themselves.

### What is stored, and what is not

A random token lives in the visitor's browser; the server keeps their profile under a
**SHA-256 of it** — see [src/users.ts](src/users.ts). No password, no email address
required, no verification mail. What is on disk is the resume text they uploaded, the
fields they confirmed, their four answers, and what they applied to. Untouched for 90 days
and it is deleted; "Delete my data" removes it immediately.

The token is hashed rather than stored for the same reason a password would be: reading
the data directory must not let anyone act as somebody.

### The isolation is structural

[src/portal.ts](src/portal.ts) imports **no** `mail`, `inbox`, `store`, `batch`,
`followup` or `whatsapp` — checked by walking its import graph: 16 modules reached, none
of them those. So no route here, however carelessly added later, can send email, read a
mailbox or touch your tracker. `/api/send`, `/api/inbox/scan` and `/api/batches` all 404
because they do not exist in this program.

### Deploying it

```bash
PORTAL_PORT=4400 PORTAL_HOST=0.0.0.0 npm run portal
```

- **Put a TLS terminator in front of it.** Caddy or nginx. This server speaks HTTP only,
  and resumes should not cross the internet in clear text. Caddy gets a certificate
  automatically from a domain name.
- **`X-Forwarded-For` is trusted** for rate limiting, so it must sit behind exactly one
  proxy that sets it. Exposed directly, a client could forge it and evade the limits.
- **Rate limits are per process and in memory.** Fine for one instance; run two and each
  keeps its own count.
- Restart on boot with systemd, or `docker run --restart=always`. `SIGTERM` is handled:
  in-flight requests finish before it exits.
- `data/` is the whole database. Back it up; it holds every profile.

**Honestly not done:** no CAPTCHA, so a determined script can still burn upload quota from
many addresses. No abuse reporting, no audit log, no per-user email verification — none of
which matter until real traffic arrives, and all of which are easier to add once it has.

## Three programs, and what each may touch

| | `npm start` | `npm run portal` | `npm run board` |
| --- | --- | --- | --- |
| For | you | anyone, with a dashboard | anyone, read-only |
| Binds | `127.0.0.1` | `0.0.0.0` | `0.0.0.0` |
| Sends email | yes | **no** | **no** |
| Reads a mailbox | yes | **no** | **no** |
| Reads your tracker | yes | **no** | **no** |
| Stores per person | your data | resume + what they applied to | **nothing** |

### Sending from a user's own mailbox

Off by default. A user who does nothing still gets every letter and sends it from their own
mail app — no credential involved. This is the opt-in alternative, under **Your email**.

Set `PORTAL_SECRET_KEY` to enable it. Without one the feature is not offered at all and the
UI says so, rather than accepting a password it cannot store properly.

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

**What the encryption buys, precisely** — see [src/secrets.ts](src/secrets.ts):

- **It protects a stolen copy of the data.** A leaked backup, a disk snapshot, someone
  reading `data/` — none yield a usable password, because the key is not in `data/`.
- **It does not protect a compromised host.** Anything that can run code as this process
  can read the key from its environment and decrypt everything. There is no way around that
  for a server that must use the credential to send. Only the user's own machine holding it,
  or OAuth with a revocable scoped token, avoids it.

That is the honest cost, and it is why this is a choice rather than the default.

**How it is made as safe as it can be:**

| | |
| --- | --- |
| Verified before stored | The credentials must authenticate against the real server first. Storing unverified details means the user finds out it was wrong when an application silently fails |
| AES-256-GCM, fresh nonce per value | Authenticated, so a value altered on disk fails closed instead of decrypting into something that gets used as a password |
| Never returned | `smtpStatus()` is handed the profile and returns a shape with no field for a password. The route that could leak it has no access to it |
| App passwords urged | The UI tells Gmail, Yahoo and iCloud users to create an app password — revocable on its own, without touching the account |
| One message per request | No batch, no queue. A loop that sends fifty is a bulk mailer however carefully written |
| 30 a day per user | Plus 20 a minute per address. A person applying for jobs, not a mailer |
| Each user sends as themselves | There is no shared sending identity, so one person's spam complaint reaches nobody else — a genuinely better property than a shared mailer |
| Recipients strictly validated | The address comes from a job listing, which is text this app did not write. A newline would let a crafted listing append its own `Bcc:` — so anything but one plain address is refused, not sanitised |
| Deleted on request | "Remove my email" erases it; "Delete my data" erases everything |

Your own tracker (`npm start`) still reads SMTP from `.env`, which is right for a
single-user tool on your own machine — there is nobody else's credential involved.
