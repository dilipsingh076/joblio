/**
 * What would make this profile stronger — and only ever using words already in it.
 *
 * The review screen shows what was read from a CV. Showing is not enough: a parser misses things,
 * and the person looking at the screen knows what is missing but not what would matter. So this
 * turns "here is what we read" into "here is what to fix, and here is the line it came from".
 *
 * ── The one rule ──────────────────────────────────────────────────────────────
 *
 * Every suggestion is quoted from the user's own CV, or is a prompt to fill in something only
 * they can answer. Nothing is generated, rephrased, improved or inferred.
 *
 * That is not caution for its own sake. This app's entire promise is that a letter says only what
 * the CV says — enforced by shared/claims.ts and by a gate. A feature that wrote a better-sounding
 * bullet would put a sentence into someone's letter that they never wrote and cannot defend in an
 * interview. "Enhance my CV" is exactly the feature this product exists not to have.
 *
 * So a suggestion either:
 *   • offers text that appears verbatim in the CV (a skill, a measured sentence), or
 *   • points at an empty field and says what is lost by it.
 *
 * ── What each field is actually for ───────────────────────────────────────────
 *
 * Worth writing down because the UI got it wrong: the *skills* list is what openings are matched
 * and ranked against. It never reaches a letter — letters are built from the CV text and the four
 * standing answers, and `grep skills shared/letter.ts` finds nothing. Saying otherwise sends
 * somebody to edit the wrong field when a letter reads badly.
 */

export type SuggestionField =
  | "skills"
  | "summary"
  | "experience"
  | "projects"
  | "notice_period"
  | "visa_status"
  | "relocate"
  | "salary_expect"
  | "want_titles"
  | "links";

export interface Suggestion {
  /** Stable within a render, so applying one does not re-key the others. */
  id: string;
  field: SuggestionField;
  /** What to do, in the imperative. */
  title: string;
  /** What the letter or the matching loses without it. Concrete, never "best practice". */
  why: string;
  /**
   * The exact text on offer, lifted from the CV. Absent when only the user can supply it — those
   * cannot be applied with a click and are rendered as a prompt instead.
   */
  value?: string;
  /** Where in the CV it was found, shown so the user can see the words are theirs. */
  evidence?: string;
  /** Which entry it belongs to, for suggestions that attach to one job. */
  entryIndex?: number;
}

/** The parts of a profile this reads. Both the web app's row and the tracker's shape satisfy it. */
export interface EnhanceInput {
  cvText: string;
  summary: string;
  skills: string[];
  experience: Array<{ role: string; company: string; bullets: string[] }>;
  projects: Array<{ name: string; description: string }>;
  links: Array<{ label: string; value: string }>;
  wantTitles: string[];
  noticePeriod: string;
  visaStatus: string;
  relocate: string;
  salaryExpect: string;
}

/**
 * Technologies worth recognising, as a word list.
 *
 * Kept here rather than imported from resume.ts because the two lists answer different questions:
 * that one decides what a *parse* may claim, this one decides what to *offer* a person who is
 * looking at their own CV. A false positive there is a claim nobody made; a false positive here is
 * a suggestion they decline. So this one can afford to be broader.
 */
/**
 * Exported, because claims.ts needs the same list.
 *
 * A letter may not claim a technology the CV does not mention, and deciding that needs to know what
 * counts as a technology. Two lists would drift, and the direction of the drift matters: a name
 * missing from the claims list is a fabricated claim that goes out unflagged.
 */
export const KNOWN_SKILLS = [
  "javascript", "typescript", "react", "react.js", "next.js", "vue", "angular", "svelte", "solid",
  "node", "node.js", "express", "nest.js", "deno", "bun",
  "python", "django", "flask", "fastapi", "celery",
  "java", "spring", "kotlin", "swift", "swiftui", "objective-c", "go", "golang", "rust", "ruby",
  "rails", "php", "laravel", "symfony", "c#", ".net", "asp.net", "c++", "scala", "elixir", "erlang",
  "html", "html5", "css", "css3", "sass", "scss", "less", "tailwind", "bootstrap", "material ui",
  "redux", "zustand", "graphql", "trpc", "rest", "grpc", "websocket", "socket.io",
  "mongodb", "postgresql", "postgres", "mysql", "mariadb", "redis", "sqlite", "elasticsearch",
  "cassandra", "dynamodb", "duckdb", "clickhouse", "neo4j", "supabase", "firebase", "prisma",
  "aws", "azure", "gcp", "digitalocean", "heroku", "vercel", "netlify", "cloudflare",
  "docker", "kubernetes", "helm", "terraform", "ansible", "pulumi", "jenkins", "github actions",
  "gitlab ci", "circleci", "argocd", "ci/cd", "linux", "nginx", "apache", "bash",
  "sql", "airflow", "dbt", "snowflake", "spark", "databricks", "bigquery", "redshift", "kafka",
  "hadoop", "flink", "dagster", "etl", "elt", "power bi", "tableau", "looker", "metabase",
  "pandas", "numpy", "scikit-learn", "tensorflow", "pytorch", "machine learning", "llm",
  "langchain", "openai", "hugging face", "nlp", "computer vision",
  "react native", "flutter", "dart", "android", "ios", "expo",
  "jest", "vitest", "cypress", "playwright", "selenium", "pytest", "junit", "storybook", "testing library",
  "git", "github", "gitlab", "bitbucket", "jira", "figma", "agile", "scrum", "kanban",
  "webpack", "vite", "rollup", "babel", "eslint", "prettier",
  "grafana", "prometheus", "datadog", "sentry", "opentelemetry", "rabbitmq", "sqs",
  "stripe", "twilio", "auth0", "oauth", "jwt", "microservices", "micro-frontends", "monorepo",
  "ros", "ros2", "llvm", "graphite", "accessibility", "wcag", "seo", "websockets", "serverless", "lambda",
];

/** A sentence carrying a measurement — the strongest thing in any CV. */
const MEASURED =
  /\b\d[\d,.]*\s*(?:%|x\b|k\b|m\b|ms\b|gb\b|tb\b|million|thousand|hours?|minutes?|seconds?|days?|weeks?|users?|customers?|requests?|records?|rows?|queries?|tests?|engineers?|people|teams?)|\bfrom\s+\S+\s+to\s+\S+|\breduc(?:ed|ing)\b|\bincreas(?:ed|ing)\b|\bcut\b|\bsaved\b|\bgrew\b/i;

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z][a-z0-9+#./-]*/g) ?? []);
}

/** Sentences in the CV, roughly. Bullets and lines count as sentences here. */
function sentencesOf(cvText: string): string[] {
  return cvText
    .split(/\n+|(?<=[.!?])\s+/)
    .map((line) => line.replace(/^[-*•\s]+/, "").replace(/\*\*/g, "").trim())
    .filter((line) => line.length >= 30 && line.length <= 240);
}

/* ─────────────────────────────────── the suggestions ─────────────────────────────────── */

export function suggestImprovements(input: EnhanceInput): Suggestion[] {
  const suggestions: Suggestion[] = [];
  const cvWords = words(input.cvText);
  const listed = new Set(input.skills.map((skill) => skill.toLowerCase()));

  /**
   * 1 · Skills the CV mentions and the list does not.
   *
   * The most useful of these by a distance, because it is the parser's own miss handed back as a
   * one-tap fix. A multi-word skill is matched as a phrase; a single word against the word set, so
   * "go" does not match "going".
   */
  const missingSkills = KNOWN_SKILLS.filter((skill) => {
    if (listed.has(skill)) return false;
    return skill.includes(" ")
      ? input.cvText.toLowerCase().includes(skill)
      : cvWords.has(skill);
  });

  for (const skill of missingSkills.slice(0, 24)) {
    suggestions.push({
      id: `skill:${skill}`,
      field: "skills",
      title: `Add “${skill}” to your skills`,
      why: "Your CV mentions it, but it is not saved — and saved skills are what openings get matched against, so roles asking for it are ranked lower than they should be.",
      value: skill,
      evidence: lineContaining(input.cvText, skill),
    });
  }

  /**
   * 2 · A measured sentence that is not being used as evidence.
   *
   * "Reduced the nightly load from 4 hours to 35 minutes" says more than any list of technologies,
   * and it is the kind of line a parser drops because it sits under a heading it did not recognise.
   */
  const usedText = [
    ...input.experience.flatMap((entry) => entry.bullets),
    ...input.projects.map((project) => project.description),
    input.summary,
  ]
    .join(" ")
    .toLowerCase();

  const unusedMeasured = sentencesOf(input.cvText).filter(
    (sentence) => MEASURED.test(sentence) && !usedText.includes(sentence.toLowerCase().slice(0, 40)),
  );

  for (const [index, sentence] of unusedMeasured.slice(0, 4).entries()) {
    suggestions.push({
      id: `measured:${index}`,
      field: "experience",
      title: "Use this line as evidence",
      why: "A sentence with a number in it is the strongest thing in any CV, and letters quote your bullet points. This one is in your CV but not in any of them.",
      value: sentence,
      // The first job, because that is where a recent achievement almost always belongs. The user
      // moves it if not.
      entryIndex: 0,
    });
  }

  /* 3 · A job with nothing under it. Letters cite bullets; a job with none contributes nothing. */
  for (const [index, entry] of input.experience.entries()) {
    if (entry.bullets.length > 0) continue;
    suggestions.push({
      id: `bullets:${index}`,
      field: "experience",
      title: `Say what you did at ${entry.company || entry.role || "this job"}`,
      why: "Letters quote your bullet points as evidence. With none, this job is a job title and a date and nothing a letter can use.",
      entryIndex: index,
    });
  }

  /* 4 · No summary, or one too short to open a letter with. */
  if (input.summary.trim().length < 40) {
    const opening = sentencesOf(input.cvText)[0];
    suggestions.push({
      id: "summary",
      field: "summary",
      title: input.summary.trim() ? "Your summary is very short" : "You have no summary",
      why: "Letters open with it. Without one the first thing an employer reads is a bare job title.",
      value: opening,
      evidence: opening ? "the first full line of your CV" : undefined,
    });
  }

  /**
   * 5 · The four standing answers.
   *
   * These cannot be lifted from anywhere — only the person knows them — so they are prompts, not
   * offers. A letter may not mention any of them until it is filled in, which is the rule that
   * exists because a draft once told an employer the sender was "available to start as soon as
   * possible" when they had never said so.
   */
  const answers: Array<[SuggestionField, string, string, string]> = [
    ["notice_period", input.noticePeriod, "Add your notice period", "It is the first thing a recruiter asks, and a letter may not state it until you have."],
    ["visa_status", input.visaStatus, "Add your work authorisation", "For any role abroad it is the question that decides whether they read further, and the letter cannot answer it for you."],
    ["relocate", input.relocate, "Say whether you would relocate", "Openings in other cities are worth applying to only if this is answered, and the letter stays silent until it is."],
    ["salary_expect", input.salaryExpect, "Add a salary expectation", "Being asked for it later costs a round of email; the letter mentions it only if you put it here."],
  ];
  for (const [field, value, title, why] of answers) {
    if (value.trim()) continue;
    suggestions.push({ id: `answer:${field}`, field, title, why });
  }

  /* 6 · No links, when the CV has one in it. */
  const urls = [...new Set(input.cvText.match(/https?:\/\/[^\s)>\]]+/gi) ?? [])].filter(
    (url) => !input.links.some((link) => link.value.includes(url.replace(/^https?:\/\//, ""))),
  );
  for (const [index, url] of urls.slice(0, 4).entries()) {
    suggestions.push({
      id: `link:${index}`,
      field: "links",
      title: "Add this link",
      why: "It is in your CV, and links appear under your sign-off where an employer will actually click them.",
      value: url.replace(/[.,;]$/, ""),
    });
  }

  /* 7 · Nothing saying what kind of role is wanted. */
  if (input.wantTitles.length === 0) {
    suggestions.push({
      id: "want",
      field: "want_titles",
      title: "Say what you are looking for",
      why: "Openings are ordered against it. With nothing here the list is ranked on your CV alone, which describes what you have done rather than what you want next.",
    });
  }

  return suggestions;
}

/** The line a term appears on, trimmed, so the user can see the suggestion is their own words. */
function lineContaining(cvText: string, term: string): string | undefined {
  const line = cvText
    .split("\n")
    .map((raw) => raw.trim())
    .find((raw) => raw.toLowerCase().includes(term.toLowerCase()));
  if (!line) return undefined;
  return line.length > 150 ? `${line.slice(0, 147)}…` : line;
}
