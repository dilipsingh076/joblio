# profile/

Everything here is about you, not about any one job. It is read once per run and
forms the cached prefix of the Claude prompt, so keeping it stable is what makes
drafting cheap.

| File | What it does |
| --- | --- |
| `sender.json` | Your name, email, phone, links. Fills the signature and the `From:` header. |
| `resumes.json` | Which resumes exist and which one is active. Managed from Setup → Resumes. |
| `resumes/<id>/cv.md` | A resume as markdown. **This is where draft quality comes from** — a letter may only use facts that appear in the active one. |
| `resumes/<id>/cv.pdf` | The document attached when that resume is the active one. |
| `answers.md` | Standing answers: notice period, visa status, salary expectation, relocation. |

Run `npm run cli -- doctor` to see what is still missing.

These files are gitignored — they hold your contact details and work history.
