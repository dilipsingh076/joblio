# Hosting Joblio so other people can use it with their own SMTP

Written for: the owner and the engineers (and Antigravity) who will build it.

## Goal
Anyone can sign up on a hosted Joblio, add **their own** SMTP (and IMAP) mailbox, and use the same flow as today:
fetch jobs → draft letters → send → track replies. Their data is stored in the server's database, isolated per user.
The local single-user mode (what runs on this Mac today) keeps working unchanged.

## What the pasted chat gets right, and where it does not fit
Right: keep the SMTP password on the **backend only**, never in browser storage or frontend JS; store it encrypted in the database;
keep an email log table; the user's own SMTP account is the sender (deliverability and spam complaints stay with that user).
Does not fit: "Vercel + Supabase" is for request/response sites. Joblio is a long-running Node server with schedulers
(daily fetch, link check, purge, reply scan) and send batches that run for minutes, so it needs one always-on Node service with a persistent disk.
The chat's "save the password in the browser" idea is rejected.

## What already exists in the repo (reuse, do not rebuild)
- `src/secrets.ts`: AES-256-GCM encryption of a mail password with `PORTAL_SECRET_KEY`.
- `src/usermail.ts`: provider presets, `verify()` (test login before saving), `saveVerified()`, `send()`.
- `src/users.ts`: token-only identity for the public board (no password). Stays for the public board only.
- Jobs are shared (`jobs` table); per-person state is already per profile (`applications`, `hidden_jobs`, `sent_addresses`, `suppressed_addresses`).
  So "one job pool, many users' applications" is already the model.

## Target architecture
```
Browser (React, same UI)  --HTTPS-->  ONE Node service (src/server.ts, HOSTED=1)
                                         |- auth: signup/login/session cookie
                                         |- every /api route scoped to the logged-in user's profiles
                                         |- schedulers (fetch jobs once for everyone, link check, purge, replies per user)
                                         |- SMTP/IMAP calls made server-side with the user's decrypted credentials
                                      SQLite on a persistent volume (Postgres later if it grows)
                                      Secrets only in host environment variables
AI drafting: hosted model API (not Ollama) with a per-user monthly quota
```
Host: Fly.io / Railway / Render (single service + volume, custom domain, HTTPS). Not serverless.

## Decisions (defaults chosen; the owner can change them)
1. Accounts: email + password (scrypt), server-side sessions, HttpOnly + Secure + SameSite=Lax cookie. Signup mode `SIGNUP=invite|open|closed`, default `invite`.
2. Database: keep SQLite on a persistent volume for the first users; move to Postgres only if concurrency demands it.
3. Credentials: one `smtp_accounts` / `imap_accounts` table per profile, password encrypted (secrets.ts), verified before saving, never returned to the browser (show host + masked user only).
4. AI: hosted API model with per-user quota (owner decision: platform pays vs user brings own key). Ollama stays for local mode only. **Privacy note:** when using Groq, Gemini, or Claude, the candidate's CV and the job text are sent to that third party.
5. Job fetching: central, once per day for everyone; each user sees matches for their profile. LinkedIn automation is **disabled** in hosted mode (it drives one person's browser session).
6. Sending safety (hosted): per-user daily cap (default 40), 30 s gap, mandatory opt-out line, suppression list per user plus a global one, sending only from the user's own mailbox, no shared sender.

## Phases (each ends with typecheck, tests, build, and a manual check)
**Phase 1 – Accounts and isolation (foundation, flag `HOSTED=1`; local mode unchanged)**
1a Backend: `users` + `sessions` tables, `profiles.owner_user_id`, `src/auth.ts`, routes `/api/auth/{signup,login,logout,me}`, route guard, ownership check on every `profileId`, login rate limit, tests.
1b Web: login/signup screen, logout, "not signed in" handling; server bind/Origin/cookie config via env (`HOST`, `PORT`, `SITE_ORIGIN`).
Acceptance: user A can never read or change user B's profile, jobs state, drafts, SMTP or sent log (test proves it); local mode needs no login.

**Phase 2 – Per-profile mailboxes in the database**
Move SMTP/IMAP settings from `.env` (`SMTP_*`, `SMTP2_*`…) to encrypted DB rows per profile; settings UI ("Add mailbox", provider presets, Test connection); `mail.ts`, `inbox.ts`, send paths read the profile's account. Local mode still reads `.env` as a fallback.

**Phase 3 – Per-user filesystem and schedulers**
Everything under `data/*.json`, `profile/`, `out/` becomes per profile (CV files, preferences, outreach list, autopilot); per-user reply scan and send queue with global concurrency limits.

#### Phase 3 Inventory (`path` -> owner scope)
Derived from reading source code only (no files in `data/`, `profile/`, or `out/` were opened):

| Path | Modules | Scope | Hosted location / notes |
|---|---|---|---|
| `profile/cv.md`, `profile/cv.{pdf,docx,doc,txt}` | `src/profile.ts`, `src/resumes.ts` | per-user | `<dataDir()>/users/<ownerUserId>/<profileId>/profile/` (legacy fallback) |
| `profile/sender.json` | `src/profile.ts` | per-user | `<dataDir()>/users/<ownerUserId>/<profileId>/profile/sender.json` |
| `profile/answers.md` | `src/answers.ts`, `src/profile.ts` | per-user | `<dataDir()>/users/<ownerUserId>/<profileId>/profile/answers.md` |
| `profile/preferences.json` | `src/preferences.ts` | per-user | `<dataDir()>/users/<ownerUserId>/<profileId>/profile/preferences.json` |
| `profile/resumes.json`, `profile/resumes/<id>/...` | `src/resumes.ts` | per-user | `<dataDir()>/users/<ownerUserId>/<profileId>/profile/resumes{,.json}` |
| `profile/companies/<id>/{company.json,facts.md}` | `src/profiles.ts` | per-user | `<dataDir()>/users/<ownerUserId>/<profileId>/profile/companies/<id>/` |
| `out/<jobId>/...` (`out/<profileId>/<jobId>/...`) | `src/paths.ts`, `src/draft/index.ts`, `src/store.ts` | per-user | `<dataDir()>/users/<ownerUserId>/<profileId>/out/<jobId>/` |
| `data/outreach.json` | `src/outreach/index.ts` | per-user | `<dataDir()>/users/<ownerUserId>/<profileId>/data/outreach.json` |
| `data/autopilot.json` | `src/autopilot.ts` | per-user | `<dataDir()>/users/<ownerUserId>/<profileId>/data/autopilot.json` |
| `data/batches.json` | `src/batch.ts` | per-user | `<dataDir()>/users/<ownerUserId>/<profileId>/data/batches.json` |
| `data/draft-speed.json` | `src/draft/throughput.ts` | per-user | `<dataDir()>/users/<ownerUserId>/<profileId>/data/draft-speed.json` |
| `data/alerts.json` | `src/sources/alerts.ts` | per-user | `<dataDir()>/users/<ownerUserId>/<profileId>/data/alerts.json` |
| `data/imported.json` | `src/sources/imported.ts` | per-user | `<dataDir()>/users/<ownerUserId>/<profileId>/data/imported.json` |
| `data/linkedin-session.json` (+ `.bak`), `data/linkedin-log.json` | `src/linkedin/session.ts`, `src/linkedin/guard.ts` | local-only | **Disabled in hosted mode** (403 on `/api/linkedin/*`, throws in `session.ts`/`guard.ts`, skipped by `registry.ts`) |
| `data/autofetch.json` | `src/sources/autofetch.ts` | global-shared | Central scheduler writes public listings only (no user CV/prefs); trigger/config return 403 in hosted mode |
| `data/feed.json` | `src/feed.ts` | global-shared | Public HN hiring feed, identical for everyone |
| `data/joblio.db` (`jobs`, `deleted_jobs`) | `src/db.ts`, `src/store.ts` | global-shared | Shared job pool; `applications`, `hidden_jobs`, `removed_sources`, `mailboxes`, `ai_usage`, `send_events` are keyed by `profile_id`; `suppressed_addresses` enforces globally (UI `GET` scoped per profile in hosted mode) |
| `data/users/<64-hex-token>/{profile.json,applications.json}` | `src/users.ts` | global-shared (public board) | Separate token-only portal (`npm run board`); 64-hex keys cannot collide with hosted UUID user directories |
| `config/employers.json` | `src/sources/ats.ts` | global-shared | Public employer ATS slugs |
| `templates/{email,cover,whatsapp,snippets}.md` | `src/templates.ts`, `src/snippets.ts` | global-shared | Read-only in hosted mode (`PUT /api/templates` returns 403) |

#### Phase 3 Decisions & Changes Completed
- **Central resolver (`src/paths.ts`)**: Added `userScope(profileId, ownerUserId?)`, `profileDirFor(profileId, ownerUserId?)`, `dataDirFor(profileId, ownerUserId?)`, `outDirFor(profileId, ownerUserId?)`, and updated `jobOutDir(id, profileId, ownerUserId?)`. Local mode returns the exact existing paths (including `SOLO_*` overrides). Hosted mode keys everything on `<dataDir()>/users/<ownerUserId>/<profileId>/{profile,data,out}` with strict regex and containment checks, so two users can even share the same profile id (e.g. `"me"`) without colliding. `src/db.ts` registers the `owner_user_id` lookup without introducing a module-load cycle.
- **LinkedIn**: Disabled completely in hosted mode (`HOSTED=1`) — safest option and matches the architecture decision above (never share or store third-party browser session cookies on a multi-user server).
- **Per-user caches & state**: Converted singleton caches/locks in `src/profile.ts`, `src/draft/throughput.ts`, `src/outreach/index.ts`, and `src/autopilot.ts` to maps keyed by resolved directory or `profileId`. Threaded `profileId` through `preferences.ts`, `resumes.ts`, `answers.ts`, `fit.ts`, `followup.ts`, `mail.ts`, `whatsapp.ts`, `reply-draft.ts`, `personal-reply.ts`, `draft/*`, `sources/{alerts,imported,registry,types}.ts`, `batch.ts`, `inbox.ts`, and `server.ts`.
- **Cross-user leak fixes**:
  - `POST /api/reply/draft` now loads jobs with `store.get(jobId, profileId)`.
  - `sentlog.all(profileId)`, `sentlog.lastSentTo(addr, profileId)`, `sendguard.lastSendEventAt(addr, profileId)`, `sendguard.sentToday(..., profileId)`, and `sendguard.reserveSend()` now scope cooldown/history to `profile_id` in hosted mode (while `suppressed_addresses` remains globally enforced).
  - `GET /api/suppression` returns only the current profile's entries in hosted mode.
  - `PUT /api/templates`, `POST /api/autofetch/trigger`, and `POST /api/autofetch/config` return 403 in hosted mode.
- **Schedulers & global concurrency limits (`src/limits.ts`)**: Added `Semaphore` and env-backed `MAX_CONCURRENT_BATCHES` (default `2`), `MAX_CONCURRENT_SENDS` (default `3`), and `MAX_CONCURRENT_REPLY_SCANS` (default `2`). Local mode uses large limits (`100`) to keep single-user behaviour unchanged.
  - `src/batch.ts`: In hosted mode, one running batch check is per-profile (not global) and execution uses `withBatchSlot`, so one user's long batch cannot block other users' sends.
  - `src/mail.ts`: Wraps actual SMTP `sendMail` calls in `withSendSlot`.
  - `src/inbox.ts`: `scanConfiguredProfiles()` runs hosted scans through `withReplyScanSlot`.
  - `src/autopilot.ts`: Iterates person profiles one at a time in hosted mode; never touches global `.env` mailboxes in hosted mode.
  - `src/sources/autofetch.ts`: Runs centrally in hosted mode without reading any user's CV/preferences or creating user `applications` rows, and skips per-user sources (`alerts`, `imported`, `linkedin`).
  - `src/company-enrich.ts` & `src/linkcheck.ts`: Iterate over `listProfiles()` in hosted mode instead of hardcoded `PROFILES`.
- **Tests**: Added `test/limits.test.ts` and `test/userfiles.test.ts` (temp dirs only, synthetic data).
- **Known limits left**:
  - `src/sources/ats.ts` (`config/employers.json`) and `templates/*.md` stay shared across hosted users (read-only).
  - `src/autopilot.ts` auto-send stays disabled in hosted mode (`!isHosted()`) until per-user background sending policy/consent is finalised.
  - `src/users.ts` (public board `npm run board`) still uses `DATA_DIR` for its separate token-only store under `data/users/<64-hex>/`.
  - `src/profiles.ts` `deleteProfile()` does not yet delete files under `<dataDir()>/users/<ownerUserId>/<profileId>/` (scheduled for Phase 6 delete-my-account).
  - `src/server.ts` link-check skips if `batch.runningBatch()` returns any active batch across hosted users.
  - Because terminal commands were not permitted during this run, `typecheck`, tests, and build should be run locally to verify.

**Phase 4 – AI behind a quota**
Pluggable draft model (hosted API), per-user usage counter and monthly limit, clear error when exhausted.

**Phase 5 – Deploy**
Dockerfile, volume, env var list, domain + HTTPS, health check, structured logs without secrets, **automatic daily backups of the hosted database** (other people's data: unlike your local copy, this must be backed up), admin page (users, usage, disable account).

**Phase 6 – Abuse and legal**
Terms and privacy page, unsubscribe handling, global suppression, per-user caps, cold-list import limits, delete-my-account (erase all data), GDPR basics (recruiters' emails are personal data).

## Risks to keep in view
- A compromised server can decrypt stored SMTP passwords (secrets.ts says so). Mitigation: key only in env, least privilege, offer Gmail app passwords, document it.
- Cold outreach at scale is spam-adjacent: caps and opt-out are mandatory, not optional.
- Hosted AI costs money per draft: quota before launch.
- Today every file path and JSON store assumes one person: Phase 3 is the largest piece.
