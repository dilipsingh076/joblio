# Company profile: implementation plan

For the coding agent (Antigravity). Implement **one phase at a time**, then stop for review.

## Goal
Joblio has one profile: a person applying for jobs. Add a second kind: a **company**
(a software team in India) looking for foreign clients who want to hire an Indian
company or agency for projects. This is selling a service, not applying for a job.

## The code today
- Node + TypeScript (`tsx`), React/Vite UI in `web/`, server `src/server.ts` on 127.0.0.1:4321.
- Jobs, deleted ids and emailed addresses are in SQLite (`src/db.ts`, `data/joblio.db`).
  Only `src/store.ts` and `src/sentlog.ts` read or write them.
- A job's tracking state (status, sentAt, replies, stage) is inside the job record.
- Person data: `profile/`. Drafts: `out/<jobId>/`.
- Send checks: `src/sendguard.ts`, `src/mail.ts`. Extra mailboxes: `SMTP2_*`..`SMTP5_*`.
- Letters: `src/draft/factual.ts` (from CV facts, no AI). Matching: `shared/match.ts`.

## Rules for every phase
1. **Never send email.** Do not call `/send`, `/test`, batch or outreach send routes. Keep `ALLOW_SEND=0` while developing.
2. **Never open the real database for testing.** Copy `data/` elsewhere and set `SOLO_DATA_DIR` to the copy (tests already do this).
3. Do not edit `.env`, `data/`, `profile/` or `out/` by hand. Do not commit.
4. `npm run typecheck`, `npm test` and `npm run web:build` must pass. New logic gets tests in `test/`.
5. No new dependency without saying why. No rewrites of files outside the phase.
6. Finish by listing: files changed, what you verified, what you did not.

---

## Phase 1: profiles and per-profile tracking (no visible change)
**Why first:** today a job can have only one status. Two profiles need their own.

- Tables: `profiles(id, type CHECK('person','company'), name, created_at)`;
  `applications(profile_id, job_id, status, sent_at, data JSON, PRIMARY KEY(profile_id, job_id))`;
  `hidden_jobs(profile_id, job_id)` replacing `deleted_jobs`.
- Tracking fields that move to `applications`: status, sentAt, whatsappSentAt, lastError, repliedAt,
  bouncedAt, followUpSentAt, appliedVia, sentFrom, replyAt, replyText, replyKind, replyKindByUser,
  stage, nextAction, nextActionAt. Everything else stays on `jobs`.
- One migration, in a transaction, run once, creating profile `me` (person). Copy the database to
  `data/backups/pre-profiles.db` first. Delete nothing.
- `store.ts` keeps its function names and still returns `JobRecord`; add an optional `profileId`
  argument that defaults to `me`. Callers stay unchanged.
- `sent_addresses` stays shared between profiles on purpose.

**Accept when:** `GET /api/jobs`, `/api/stats` and `/api/insights` return the same data as before
on a copy of the real database; a test shows two profiles holding different status for one job;
running the migration twice changes nothing; a failure midway leaves the old schema intact.

## Phase 2: switcher and company profile
- Company data in `profile/companies/<id>/`: `company.json` (name, website, sender name and email,
  mailbox id, address), `facts.md` (services, tech, team size, projects, rates, only what is true).
- API: list/create/edit profiles. Every job route takes `?profile=<id>`, default `me`; unknown id is an error.
- UI: profile switcher in the header, remembered; a company profile form. CV, follow-up-as-candidate and
  LinkedIn screens are hidden for a company.
- Company drafts in `out/<profileId>/<jobId>/`; `me` stays where it is.

**Accept when:** switching never shows one profile's status, drafts or replies in the other.

## Phase 3: company leads
- `kind` on a job: `job` (default), `contract`, `project`, `lead`.
- Company view lists `contract`, `project`, `lead`. Mark fetched posts `contract` when they say contract or freelance.
- Add leads by hand and by CSV (reuse `src/outreach/contacts.ts`): company, contact, email, country, website, source, note.
- Company match uses services and tech from `facts.md`. Candidate rules (visa, on-site, seniority) do not apply to it.

**Accept when:** a CSV of 20 leads imports with duplicates merged; the person profile's lists are unchanged.

## Phase 4: pitch letters
- `src/draft/pitch.ts`: assembled from `company.json` and `facts.md`, like `factual.ts`. No model text.
- Sections: greeting, why writing (from the lead's note), relevant services, one or two real projects,
  a short call to action, signature with company name and address, one opt-out line.
- The claim guard checks a company letter against `facts.md`, not the CV.

**Accept when:** a test proves nothing absent from the facts file appears in a letter.

## Phase 5: sending, limits, replies
- Company mail goes only from its own mailbox; refuse if it is not configured.
- Daily limit per mailbox (record each send with its mailbox).
- Suppression list: anyone who asks to stop is never emailed again, by either profile.
- An address either profile has emailed recently is held for the other.
- Inbox scan attributes replies and bounces to the right profile; Pipeline and reports are per profile.

**Accept when:** all of the above have tests with a fake SMTP server. No real email.

## Later, only after a manual check: public tenders
UK Find a Tender, Contracts Finder and EU TED publish notices with APIs or feeds. Before building,
read five real software notices and confirm an Indian company may bid. If not, drop it.

## Not doing
Scraping LinkedIn or Upwork. Bulk email to bought lists. Automatic sending.
