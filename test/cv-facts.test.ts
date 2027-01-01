import assert from "node:assert/strict";
import { test } from "node:test";
import { cvChangedSince, cvDetails, cvRecord, cvVersion, saveCvEdits } from "../src/cvdata.js";
import { database } from "../src/db.js";
import { generateFormAnswers } from "../src/draft/formanswers.js";
import { draftFromFacts } from "../src/draft/factual.js";
import { draftJob } from "../src/draft/index.js";
import { rankAll } from "../src/fit.js";
import { fillShortDescriptions, postingDescription, runLinkCheck } from "../src/linkcheck.js";
import { loadProfile } from "../src/profile.js";
import { addResume, removeResume } from "../src/resumes.js";
import { FEED_SPECS } from "../src/sources/feeds.js";
import * as store from "../src/store.js";
import type { JobRecord } from "../src/types.js";
import { findCvClaims } from "../shared/cv-claims.js";
import { applyEdits, noEdits, readCv } from "../shared/cv-data.js";
import { matchJob, requiredYears } from "../shared/match.js";

const CV = `# Asha Rao
Full Stack Developer with 4+ years of experience.

## Skills

- **Web**: React.js, Node.js, TypeScript, Hostinger
- **Tools**: Git, Python

## Experience

### Developer — Acme Pvt Ltd (Jan 2021 – Dec 2023)

- Built dashboards in React for 20 users
- Cut load time by 30%

### Intern — Globex (Jul 2023 – Jun 2024)

- Wrote Node.js services hosted on Hostinger

## Education

- Bachelor of Science, Pune University (2016 – 2019)
`;
const NOW = new Date("2027-01-15T00:00:00Z");

const job = (over: Partial<JobRecord> = {}): JobRecord => ({
  id: "j1", company: "Initech", role: "React Developer", status: "NEW", addedAt: "2026-12-01T00:00:00Z", ...over,
});

test("a CV is read into skills with evidence, jobs with dates, and education", () => {
  const record = applyEdits(CV, readCv(CV), noEdits(), NOW);
  const skill = (name: string) => record.skills.find((item) => item.name === name);
  assert.deepEqual([skill("React")?.where, skill("React")?.years, skill("React")?.evidence], ["work", 3, "Built dashboards in React for 20 users"]);
  assert.equal(skill("Hostinger")?.where, "work");
  assert.equal(skill("Python")?.where, "listed");
  assert.deepEqual(record.jobs.map((entry) => [entry.role, entry.company, entry.years]), [["Developer", "Acme Pvt Ltd", 3], ["Intern", "Globex", 1]]);
  assert.deepEqual(record.education, ["Bachelor of Science, Pune University (2016 – 2019)"]);
  // The stated figure is larger than the job dates, where overlapping months count once: 3.5 years.
  assert.deepEqual([record.years, record.yearsFrom], [4, "cv"]);
  assert.equal(applyEdits(CV, readCv(CV.replace("with 4+ years of experience", "")), noEdits(), NOW).years, 3.5);
});

test("corrections change the record, the text letters are checked against, and nothing else", () => {
  const edits = noEdits();
  edits.years = 6;
  edits.skills = { added: ["Docker"], removed: ["React"] };
  edits.jobs = { added: ["Lead — Hooli (Jan 2025 – Present)"], removed: ["Intern — Globex (Jul 2023 – Jun 2024)"] };
  const record = applyEdits(CV, readCv(CV), edits, NOW);
  assert.equal(record.years, 6);
  assert.deepEqual(record.jobs.map((entry) => entry.company), ["Acme Pvt Ltd", "Hooli"]);
  assert.ok(record.skills.some((skill) => skill.name === "Docker" && skill.where === "you"));
  assert.match(record.text, /Docker/);
  assert.match(record.text, /Hooli/);
  assert.doesNotMatch(record.text, /React|Globex/);
  assert.equal(applyEdits(CV, readCv(CV)).text, CV);
});

/** The CV as someone would upload it: plain text with capital headings. */
const upload = () =>
  addResume("cv.txt", Buffer.from(CV.replace(/^#+ |\*\*/gm, "").replace(/^(Skills|Experience|Education)$/gm, (s) => s.toUpperCase())));

test("the CV record is stored, corrections survive a changed CV, and go with the resume", async () => {
  const { entry } = await upload();
  const read = await cvDetails(entry.id);
  assert.ok(read.record.skills.some((skill) => skill.name === "React"));

  await saveCvEdits(entry.id, { skills: { added: ["Docker", " Docker "], removed: [] }, years: 5 });
  database().prepare("UPDATE cv_data SET cv_hash = 'old', data = '{}'").run();
  const record = await cvRecord();
  assert.equal(record.years, 5);
  assert.deepEqual(record.skills.filter((skill) => skill.where === "you").map((skill) => skill.name), ["Docker"]);

  const scores = await rankAll([job({ role: "Docker Developer", raw: "Docker." })]);
  assert.deepEqual(scores.get("j1")?.matched, ["Docker"]);
  await assert.rejects(saveCvEdits(entry.id, { jobs: { added: ["somewhere"] } }), /Role — Company/);
  await assert.rejects(saveCvEdits(entry.id, { years: "many" }), /between 0 and 60/);
  await assert.rejects(cvDetails("nobody"), /no resume/);

  await removeResume(entry.id);
  assert.equal(database().prepare("SELECT count(*) AS n FROM cv_data").get()?.n, 0);
});

test("the years a post requires, and not the employer's own", () => {
  const cases: Array<[number | undefined, string]> = [
    [12, "12+ years of experience required."],
    [3, "3-5 years of experience"],
    [5, "At least five years of React"],
    [10, "We're looking for 10+ years of software engineering experience"],
    [8, "Bachelor's and 8 years of experience, or a Master's and 6 years of experience"],
    [undefined, "We have 15 years of experience in fintech."],
    [undefined, "For over 20 years, Acme has led the market"],
    [undefined, "5+ years of experience preferred."],
  ];
  for (const [years, post] of cases) assert.equal(requiredYears(post), years, post);
});

test("a match score reflects years, the title's skill, and posts that name no skill", () => {
  const score = (role: string, raw: string) => matchJob({ role, raw, location: "Remote worldwide" }, CV, { country: "India" });
  const fair = score("React Developer", "2+ years of experience. React, TypeScript.");
  const senior = score("React Developer", "12+ years of experience. React, TypeScript.");
  assert.ok(fair.percent >= 70);
  assert.ok(senior.percent <= 30);
  assert.ok(senior.reasons.includes("Asks for 12+ years, your CV shows 4"));
  const salesforce = score("Lead Salesforce Developer", "Visualforce, Git.");
  assert.ok(salesforce.percent <= 30);
  assert.ok(salesforce.reasons.includes("The main skill is not on your CV: Salesforce"));
  const vague = score("Software Engineer", "Join a great team.");
  assert.deepEqual([vague.skillsUnknown, vague.percent], [true, 40]);
});

test("a letter may claim only what the CV shows", () => {
  const record = applyEdits(CV, readCv(CV), noEdits(), NOW);
  const claims = (letter: string) => findCvClaims(letter, { ...record, answers: "- Salary: $15k" }, { company: "Initech Inc" }).map((claim) => claim.kind);
  const invented: Array<[string, string]> = [
    ["I built backend services in Rust.", "skill"],
    ["At Acme I deployed Terraform modules.", "skill"],
    ["I use Go daily.", "skill"],
    ["I have deep experience with Salesforce.", "skill"],
    ["I wrote ABAP reports.", "skill"],
    ["I worked at Google as a developer.", "employer"],
    ["I led a team at Google.", "employer"],
    ["I worked at Acme and Stripe Labs.", "employer"],
    ["At Microsoft, I built dashboards.", "employer"],
    ["I hold a Master's degree.", "degree"],
    ["I have a degree in Computer Science.", "degree"],
    ["I am a certified architect.", "certificate"],
    ["I led a team of 12 engineers.", "figure"],
    ["Led a team of five developers.", "figure"],
    ["I reduced costs by 40%.", "figure"],
    ["My app serves 10,000 users.", "figure"],
    ["I have 10 years with React.", "years"],
  ];
  for (const [letter, kind] of invented) assert.ok(claims(letter).includes(kind as never), letter);
  for (const letter of [
    "I built dashboards in React for 20 users.",
    "At Acme I cut load time by 30%.",
    "I worked at Globex as an intern.",
    "In my roles at Acme Pvt Ltd and Globex, I built dashboards.",
    "A problem I solved: at Acme I cut load time by 30%.",
    "I am good at Problem Solving and available at Monday noon.",
    "I hold a Bachelor of Science from Pune University.",
    "I would love to work with Rust at Initech.",
    "I am keen to learn Go.",
    "I saw that you use Kubernetes.",
    "With your focus on Rust, I bring strong React experience.",
    "I do not have deep iOS experience.",
    "My work has been in TypeScript, not Rails.",
    "I am excited to join your team of 50 engineers.",
    "I am 100% committed and go the extra mile.",
    "My salary expectation is $15k.",
    "I am applying for the Rust Developer position at Initech.",
  ]) assert.deepEqual(claims(letter), [], letter);
});

test("a skill taken off the record is neither named nor quoted in the letter", async () => {
  const cv = "## Skills\nReact.js, Node.js\n## Projects\n- **Chat** — I built a chat app with React.js. I wrote its Node.js server.";
  const profile = { cv, answers: "", sender: { name: "Sam Lee", email: "s@x.com" } };
  const edits = noEdits();
  edits.skills.removed = ["React"];
  const letter = draftFromFacts(job({ role: "Engineer", raw: "React and Node.js." }), profile, applyEdits(cv, readCv(cv), edits)).emailBody;
  assert.doesNotMatch(letter, /React/);
  assert.match(letter, /Node\.js/);
});

test("form answers never fill in what the person has not answered", async () => {
  process.env.OLLAMA_HOST = "http://127.0.0.1:9";
  const { entry } = await addResume("cv.txt", Buffer.from(CV));
  try {
    const answers = await generateFormAnswers(job({ raw: "React and Kubernetes." }));
    assert.deepEqual([answers.quickFacts.noticePeriod, answers.quickFacts.visaStatus, answers.quickFacts.salaryExpectation], ["", "", ""]);
    const text = `${answers.whyJoin}\n${answers.relevantExperience}\n${answers.coverNote}`;
    assert.match(text, /React/);
    assert.deepEqual(findCvClaims(text, await cvRecord(), job()), []);
    assert.equal((await loadProfile()).resumeId, entry.id);
  } finally {
    await removeResume(entry.id);
  }
});

test("feeds save the full description, and a longer one replaces a summary", async () => {
  const jobicy = FEED_SPECS.find((spec) => spec.key === "jobicy")!;
  const listing = jobicy.map({
    jobTitle: "Engineer", companyName: "Initech", jobExcerpt: "Short.", url: "https://x.test/1",
    jobDescription: "<p>React and Go. Need help? accommodations@initech.com</p>",
  });
  assert.match(listing!.excerpt, /React and Go/);
  assert.equal(listing!.contactEmail, undefined);

  await store.upsertMany([job({ id: "s1", raw: "Short.", source: "feed:jobicy" })]);
  await store.upsertMany([job({ id: "s1", raw: "Another source, longer.", source: "hn" })]);
  assert.equal((await store.get("s1"))?.raw, "Short.");
  await store.upsertMany([job({ id: "s1", raw: "A longer post naming React.", source: "feed:jobicy" })]);
  assert.equal((await store.get("s1"))?.raw, "A longer post naming React.");
});

test("the link check fills in a summary from the page it already loads", async () => {
  const full = `Build things with React. ${"More about the work. ".repeat(40)}`;
  const page = (count: number) =>
    `<script type="application/ld+json">${JSON.stringify(Array.from({ length: count }, () => ({ "@type": "JobPosting", description: full })))}</script>`;
  assert.equal(postingDescription(page(2)), undefined);
  await store.upsertMany([job({ id: "l1", raw: "Short.", applyUrl: "https://x.test/l1" })]);
  await runLinkCheck({
    apply: true, delayMs: 0, retryDelayMs: 0,
    fetchPage: async () => ({ status: 200, contentType: "text/html", body: page(1) }),
  });
  assert.equal((await store.get("l1"))?.raw, full.trim());
});

test("a letter knows when the CV it was written from has changed", async () => {
  const { entry } = await upload();
  const { draft } = await draftJob(job({ id: "cv-changed", raw: "We need React." }), { force: true });
  const current = async () => ({ version: cvVersion(await cvRecord()), resumeId: (await loadProfile()).resumeId });
  assert.equal(cvChangedSince(draft, await current()), false);
  await saveCvEdits(entry.id, { skills: { added: ["Docker"] } });
  assert.equal(cvChangedSince(draft, await current()), true);
  await saveCvEdits(entry.id, {});
  assert.equal(cvChangedSince(draft, await current()), false, "undoing the correction settles it");

  // A letter from before versions were kept: only a different resume is known to be a change.
  assert.equal(cvChangedSince({ resumeId: draft.resumeId }, await current()), false);
  assert.equal(cvChangedSince({ resumeId: "older" }, await current()), true);
  assert.equal(cvChangedSince({}, await current()), false);
  await removeResume(entry.id);
});

test("short posts are filled in one run, and a site that refuses is left alone", async () => {
  const full = `${"Build things with React. ".repeat(40)}`.trim();
  const body = `<script type="application/ld+json">${JSON.stringify({ "@type": "JobPosting", description: full })}</script>`;
  const at = new Date().toISOString();
  const short = (id: string, host: string, over: Partial<JobRecord> = {}) =>
    job({ id, company: id, raw: "Two lines.", applyUrl: `https://${host}/${id}`, linkCheckedAt: at, ...over });
  await store.upsertMany([
    short("fill-1", "open.example"),
    short("fill-gone", "open.example"),
    short("fill-long", "open.example", { raw: full }),
    ...[1, 2, 3, 4, 5].map((n) => short(`fill-no-${n}`, "refuses.example")),
  ]);
  const asked: string[] = [];
  const result = await fillShortDescriptions({
    delayMs: 0,
    fetchPage: async (url) => {
      asked.push(url);
      if (url.includes("refuses")) return { status: 429 };
      return url.includes("gone") ? { status: 404 } : { status: 200, contentType: "text/html", body };
    },
  });
  assert.deepEqual([result.filled, asked.filter((url) => url.includes("refuses")).length], [1, 3]);
  assert.equal(asked.some((url) => url.includes("fill-long")), false);
  assert.equal((await store.get("fill-1"))?.raw, full);
  assert.equal((await store.get("fill-gone"))?.raw, "Two lines.", "a dead page is for the link check to judge");
});
