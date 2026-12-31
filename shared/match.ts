/**
 * How well one opening matches one CV, as a percentage a person can argue with.
 *
 * The old number added up every word the CV and the listing shared — "full", "stack", "part",
 * "time", "back", "end" — and the screen turned that into "98% match" with a curve. A posting for
 * "Product Engineers + Design Engineers + Technical Project Manager + Sales Engineer" scored 98%
 * for a full-stack developer, and so did a mentoring job at an online school.
 *
 * This counts *skills*, from a fixed list, so a shared word only counts when it is a technology:
 *
 *   percent = role fit (is this an engineering job at all?) + skill coverage (how many of the skills
 *             the listing asks for are on the CV) − seniority gap, capped when the location rules
 *             the person out.
 *
 * And it says why: which skills matched, which are missing, and what the location allows.
 */

export interface MatchPreferences {
  /** Where the person lives, e.g. "India". */
  country?: string;
  /** Cities they would work on site in. */
  cities?: string[];
  /** Open to remote roles (default true). */
  remote?: boolean;
  /** Willing to move country for an on-site role. */
  relocate?: boolean;
  /** Needs an employer's visa to work abroad (default true). */
  sponsorship?: boolean;
  /** Languages they can work in (default English). */
  languages?: string[];
}

export interface LocationVerdict {
  /** true: allowed · false: rules the person out · null: cannot tell. */
  ok: boolean | null;
  note: string;
}

export interface Match {
  percent: number;
  matched: string[];
  missing: string[];
  reasons: string[];
  location: LocationVerdict;
  inField: boolean;
  /** Rules that make applying pointless. Jobs with any are never written or bulk-sent automatically. */
  blockers: string[];
  /** The post names no skill, so the percentage is a placeholder rather than a match. */
  skillsUnknown: boolean;
}

/** What matching needs to know about a CV. A plain string is read into this. */
export interface MatchCv {
  skills: Set<string>;
  /** Total years of experience, when the CV gives them. */
  years?: number;
  engineering: boolean;
}

export function matchCvFromText(cv: string): MatchCv {
  const skills = jobSkillsIn(cv);
  const stated = /(\d{1,2})\+?\s*years?\s+of\s+experience/i.exec(cv)?.[1];
  return {
    skills,
    years: stated ? Number(stated) : undefined,
    engineering: ENGINEERING_TITLE.test(cv.slice(0, 600)) || skills.size >= 4,
  };
}

export interface MatchJob {
  role: string;
  location?: string;
  raw?: string;
  notes?: string;
}

/* ─────────────────────────────── skills ─────────────────────────────── */

/** Display name → patterns. Patterns are case-insensitive. */
const SKILLS: Array<[string, RegExp]> = (
  [
    ["React", /\breact(?:\.?js)?\b(?!\s*native)/],
    ["React Native", /\breact[- ]native\b/],
    ["Next.js", /\bnext\.?js\b|\bnextjs\b/],
    ["Vue", /\bvue(?:\.?js)?\b/],
    ["Angular", /\bangular(?:js)?\b/],
    ["Svelte", /\bsvelte(?:kit)?\b/],
    ["Node.js", /\bnode(?:\.?js)?\b/],
    ["Express", /\bexpress(?:\.?js)?\b/],
    ["NestJS", /\bnest\.?js\b/],
    ["TypeScript", /\btypescript\b|\bts\b(?=[,/ )])/],
    ["JavaScript", /\bjavascript\b|\bes6\b/],
    ["HTML", /\bhtml5?\b/],
    ["CSS", /\bcss3?\b/],
    ["Tailwind", /\btailwind(?:css)?\b/],
    ["Sass", /\bs[ac]ss\b/],
    ["Redux", /\bredux\b/],
    ["GraphQL", /\bgraphql\b/],
    ["REST APIs", /\brest(?:ful)?\s*api|\brest\b(?=[,/ ])/],
    ["WebSockets", /\bweb\s?sockets?\b/],
    ["Python", /\bpython\b/],
    ["Django", /\bdjango\b/],
    ["Flask", /\bflask\b/],
    ["FastAPI", /\bfastapi\b/],
    ["Java", /\bjava\b(?!\s*script)/],
    ["Spring", /\bspring(?:\s?boot)?\b/],
    ["Kotlin", /\bkotlin\b/],
    ["Swift", /\bswift(?:ui)?\b/],
    ["iOS", /\bios\b/],
    ["Android", /\bandroid\b/],
    ["Flutter", /\bflutter\b|\bdart\b/],
    ["Go", /\bgolang\b|\bgo\b(?=\s*(?:,|\/|developer|engineer|backend|services|lang))/],
    ["Rust", /\brust\b/],
    ["C++", /\bc\+\+/],
    ["C#", /\bc#|\.net\b|\bdotnet\b/],
    ["PHP", /\bphp\b/],
    ["Laravel", /\blaravel\b/],
    ["Ruby", /\bruby\b/],
    ["Rails", /\brails\b/],
    ["Scala", /\bscala\b/],
    ["Elixir", /\belixir\b|\bphoenix\b/],
    ["SQL", /\bsql\b/],
    ["PostgreSQL", /\bpostgres(?:ql)?\b/],
    ["MySQL", /\bmysql\b|\bmariadb\b/],
    ["MongoDB", /\bmongo(?:db)?\b|\bmongoose\b/],
    ["Redis", /\bredis\b/],
    ["Elasticsearch", /\belastic\s?search\b|\bopensearch\b/],
    ["Kafka", /\bkafka\b/],
    ["RabbitMQ", /\brabbitmq\b/],
    ["AWS", /\baws\b|\bamazon web services\b|\blambda\b|\bs3\b|\bec2\b/],
    ["GCP", /\bgcp\b|\bgoogle cloud\b/],
    ["Azure", /\bazure\b/],
    ["Docker", /\bdocker\b|\bcontainers?\b/],
    ["Kubernetes", /\bkubernetes\b|\bk8s\b/],
    ["Terraform", /\bterraform\b/],
    ["CI/CD", /\bci\s?\/\s?cd\b|\bgithub actions\b|\bjenkins\b|\bgitlab ci\b/],
    ["Git", /\bgit\b(?!hub)/],
    ["Linux", /\blinux\b/],
    ["Supabase", /\bsupabase\b/],
    ["Firebase", /\bfirebase\b/],
    ["Prisma", /\bprisma\b/],
    ["Cloudflare", /\bcloudflare\b/],
    ["Vercel", /\bvercel\b/],
    ["Serverless", /\bserverless\b/],
    ["Microservices", /\bmicro-?services?\b/],
    ["LLMs", /\bllms?\b|\blarge language models?\b|\bgpt-?\d?\b|\bopenai\b|\banthropic\b|\bclaude\b/],
    ["RAG", /\brag\b|\bretrieval[- ]augmented\b/],
    ["LangChain", /\blangchain\b|\bllamaindex\b/],
    ["Machine Learning", /\bmachine learning\b|\bml\b(?!\s*ops)/],
    ["PyTorch", /\bpytorch\b/],
    ["TensorFlow", /\btensorflow\b/],
    ["Data Engineering", /\bdata engineer(?:ing)?\b|\betl\b|\belt\b/],
    ["Spark", /\bspark\b/],
    ["Airflow", /\bairflow\b/],
    ["dbt", /\bdbt\b/],
    ["Snowflake", /\bsnowflake\b/],
    ["Figma", /\bfigma\b/],
    ["Webpack", /\bwebpack\b/],
    ["Vite", /\bvite\b/],
    ["Jest", /\bjest\b|\bvitest\b/],
    ["Cypress", /\bcypress\b/],
    ["Playwright", /\bplaywright\b/],
    ["Selenium", /\bselenium\b/],
    ["Three.js", /\bthree\.?js\b|\bwebgl\b/],
    ["D3", /\bd3(?:\.js)?\b/],
    ["jQuery", /\bjquery\b/],
    ["WordPress", /\bwordpress\b/],
    ["Shopify", /\bshopify\b/],
    ["Stripe", /\bstripe api\b|\bstripe integration\b/],
    ["Web3", /\bweb3\b|\bsolidity\b|\bblockchain\b|\bethereum\b/],
    ["Zod", /\bzod\b/],
    ["tRPC", /\btrpc\b/],
    ["Electron", /\belectron\b/],
  ] as Array<[string, RegExp]>
).map(([name, pattern]) => [name, new RegExp(pattern.source, "i")]);

export function skillsIn(text: string): Set<string> {
  const found = new Set<string>();
  for (const [name, pattern] of SKILLS) if (pattern.test(text)) found.add(name);
  return found;
}

/**
 * Specialist platforms, read only when matching a job to a person.
 *
 * Without them "Lead Salesforce Developer" named no skill but Git, and scored 65% on it. They are
 * kept out of `skillsIn` because company pitches are written from that list.
 */
const SPECIALIST_SKILLS: Array<[string, RegExp]> = [
  ["Salesforce", /\bsalesforce\b|\bvisualforce\b|\bapex (?:class|trigger|code|developer)/i],
  ["SAP", /\bSAP\b|\bABAP\b/],
  ["Mainframe", /\bcobol\b|\bmainframes?\b|\bz\/os\b/i],
  ["ServiceNow", /\bservicenow\b/i],
  ["Odoo", /\bodoo\b/i],
  ["Dynamics 365", /\bdynamics (?:365|crm|ax|nav)\b/i],
  ["SharePoint", /\bsharepoint\b/i],
  ["Embedded", /\bfirmware\b|\brtos\b|\bembedded (?:c\b|c\+\+|systems?|software|linux|engineer|developer)/i],
  ["FPGA", /\bfpgas?\b|\bverilog\b|\bvhdl\b/i],
  ["ROS", /\bROS ?2?\b/],
  ["PLC", /\bplcs?\b|\bscada\b/i],
  ["Unity", /\bunity ?3d\b|\bunity (?:developer|engineer|engine|games?)\b/i],
  ["Unreal Engine", /\bunreal\b/i],
  ["Drupal", /\bdrupal\b/i],
  ["Magento", /\bmagento\b/i],
  ["Perl", /\bperl\b/i],
  ["MATLAB", /\bmatlab\b|\bsimulink\b/i],
  ["Haskell", /\bhaskell\b/i],
  ["Clojure", /\bclojure\b/i],
  ["Objective-C", /\bobjective-c\b/i],
  ["Power BI", /\bpower ?bi\b/i],
  ["Tableau", /\btableau\b/i],
  ["Databricks", /\bdatabricks\b/i],
  ["SQL Server", /\bsql server\b|\bmssql\b|\bt-sql\b/i],
  ["Oracle Database", /\boracle (?:db|database|dba|ebs|developer|apex|fusion)\b|\bpl\/sql\b/i],
  ["Ansible", /\bansible\b/i],
  ["Cisco", /\bcisco\b|\bccn[ap]\b/i],
];

/** Every skill named in a job post or a CV, specialist platforms included. */
export function jobSkillsIn(text: string): Set<string> {
  const found = skillsIn(text);
  for (const [name, pattern] of SPECIALIST_SKILLS) if (pattern.test(text)) found.add(name);
  return found;
}

/** Where a sentence names a specialist platform, under any of its names: "ABAP" is SAP. */
export function specialistMentions(text: string): Array<{ name: string; written: string; index: number }> {
  return SPECIALIST_SKILLS.flatMap(([name, pattern]) => {
    const hit = pattern.exec(text);
    return hit ? [{ name, written: hit[0], index: hit.index }] : [];
  });
}

/** `text` with every mention of one skill taken out, for a skill the person says is not theirs. */
export function withoutSkill(text: string, name: string): string {
  const known = [...SKILLS, ...SPECIALIST_SKILLS].find(([label]) => label.toLowerCase() === name.toLowerCase());
  const pattern = known?.[1].source ?? `(?<![\\w+#.])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w+#])`;
  return text.replace(new RegExp(pattern, "gi"), " ");
}

/* ─────────────────────────────── years ─────────────────────────────── */

const YEARS_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15,
};

/**
 * The most years of experience the post requires, or undefined when it names none.
 *
 * "5+ years", "3-5 years" (counts as 3), "at least five years". A figure about the employer ("20 years in
 * business", "we have 10 years of experience") or one that is only preferred is not a requirement.
 */
export function requiredYears(post: string): number | undefined {
  const figure =
    /\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen)\s*(?:\(\d{1,2}\)\s*)?(?:\+|plus\b)?\s*(?:(?:-|–|—|to)\s*\d{1,2}\s*\+?\s*)?(?:years?|yrs?)\b/gi;
  let most: number | undefined;
  for (const sentence of post.split(/\n+|(?<=[.!?;])\s+/)) {
    const asked: number[] = [];
    for (const hit of sentence.matchAll(figure)) {
      const years = YEARS_WORDS[hit[1]!.toLowerCase()] ?? Number(hit[1]);
      if (years < 1 || years > 20) continue;
      const before = sentence.slice(Math.max(0, hit.index - 60), hit.index);
      const after = sentence.slice(hit.index + hit[0].length, hit.index + hit[0].length + 70);
      if (/\b(?:prefer(?:red|ably)?|nice[- ]to[- ]have|bonus|ideally|desirable)\b/i.test(before)) continue;
      if (/\b(?:preferred|nice[- ]to[- ]have|a bonus|a plus|desirable)\b/i.test(after)) continue;
      if (/^\s*(?:ago|old|in business|of (?:age|growth|history|innovation)|contract|degree|warranty)\b/i.test(after)) continue;
      // The employer's own years: "we have 10 years of experience", "our 20 years". Not "we're looking for 10".
      if (/\b(?:we(?:['’]ve| have| bring)|our|founded|firm|last|past|next|every|within)\b[^,;:]*$/i.test(before)) continue;
      const asksForExperience =
        /\b(?:experience|exp)\b/i.test(after) ||
        /\b(?:experience|minimum|min|at least|requires?|required)\b[^.]{0,30}$/i.test(before) ||
        /^['’]?\s*(?:in|with|as|working|building|developing|designing|writing|shipping|hands[- ]on)\b/i.test(after) ||
        // A bullet that opens with the figure: "3+ years, strong Python and SQL".
        (/^\W*$/.test(sentence.slice(0, hit.index)) && /^\s*,/.test(after));
      if (asksForExperience) asked.push(years);
    }
    if (asked.length === 0) continue;
    // "a Bachelor's and 8 years, or a Master's and 6": alternatives, and the first is the usual one.
    most = Math.max(most ?? 0, /\bor\b/i.test(sentence) ? asked[0]! : Math.max(...asked));
  }
  return most;
}

/* ─────────────────────────────── role ─────────────────────────────── */

const ENGINEERING_TITLE =
  /\b(engineer(?:ing)?|developer|programmer|sre|devops|architect|full[- ]?stack|front[- ]?end|back[- ]?end|software|web dev|mobile dev|swe|cto)\b/i;

/** Titles that are a different job even when a technology word sits next to them. */
const OTHER_JOB =
  /\b(product manager|project manager|program manager|technical program|tpm|product owner|scrum master|designer|ux researcher|recruit\w*|talent|sales|account executive|marketing|mentor|teacher|tutor|instructor|customer success|support specialist|analyst|data scientist|research scientist|scientist|writer|community manager|operations manager|office|hr\b|legal|counsel|finance|accountant)\b/i;

const LEADERSHIP =
  /\b(principal|staff|director|vp|vice president|head of|chief|cto|distinguished|(?:engineering|development|software) manager|manager,? engineering)\b/i;

/** "Engineer" titles that are sales, marketing or support work. */
const NON_ENGINEERING_ENGINEER =
  /\b(?:sales|pre-?sales|marketing|solutions?|support|customer|field|technical account|forward deployed)\s+engineers?\b/gi;

/* ─────────────────────────────── location ─────────────────────────────── */

const REGIONS: Array<[string, RegExp]> = [
  ["United States", /\(us\)|\bus\b(?=\s*(?:only|[- ]based|citizens?|time ?zones?|\)|,|\/|$))|\bremote[- ]us\b|\bu\.s\.(?:a\.)?|\b(?:usa|united states|america(?:s|n)?|north america|est|pst|cst|mst|eastern time|pacific time|nyc|new york|san francisco|sf\b|bay area|silicon valley|los angeles|seattle|austin|boston|chicago|denver|miami|atlanta|palo alto|mountain view|menlo park|san jose|san diego|portland|philadelphia|washington,? dc|dallas|houston|salt lake|tuscaloosa|frederick|irvine)\b/i],
  ["Canada", /\b(?:canada|canadian|toronto|vancouver|montreal|waterloo|ottawa|calgary)\b/i],
  ["United Kingdom", /\b(?:uk|u\.k\.|united kingdom|britain|england|london|manchester|edinburgh|cambridge|oxford|bst|gmt)\b/i],
  ["Europe", /\b(?:eu|europe|european|eea|emea|cet|cest|germany|berlin|munich|hamburg|france|paris|netherlands|amsterdam|utrecht|rotterdam|ireland|dublin|spain|madrid|barcelona|portugal|lisbon|italy|milan|sweden|stockholm|denmark|copenhagen|norway|oslo|finland|helsinki|switzerland|zurich|geneva|austria|vienna|poland|warsaw|krakow|czech|prague|belgium|brussels|freiburg|estonia|tallinn)\b/i],
  ["Latin America", /\b(?:latam|latin america|brazil|mexico|argentina|colombia|chile)\b/i],
  ["India", /\b(?:india|indian|ist|bangalore|bengaluru|mumbai|thane|navi mumbai|pune|hyderabad|delhi|new delhi|ncr|gurgaon|gurugram|noida|chennai|kolkata|ahmedabad|jaipur|kochi|indore|chandigarh|zirakpur)\b/i],
  ["UAE", /\b(?:uae|dubai|abu dhabi|sharjah|united arab emirates)\b/i],
  ["Singapore", /\bsingapore\b/i],
  ["Australia", /\b(?:australia|sydney|melbourne|brisbane|perth|aest)\b/i],
  ["Israel", /\b(?:israel|tel aviv)\b/i],
  ["China", /\b(?:china|beijing|shanghai|shenzhen)\b/i],
];

/** "Austin, TX" — a US state code after a comma. Case-sensitive, so "in" or "or" never match. */
const US_STATE =
  /,\s*(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)\b/;

const ASIA = new Set(["India", "UAE", "Singapore", "China"]);
const WORLDWIDE = /\b(?:anywhere|worldwide|world-wide|global(?:ly)?|any time ?zone|all time ?zones|fully distributed|remote[- ]first,? global|work from anywhere)\b/i;
const APAC = /\b(?:apac|asia|asia[- ]pacific)\b/i;
const REMOTE = /\b(?:remote|work from home|wfh|distributed)\b/i;
const ONSITE_ONLY = /\b(?:onsite|on-site|in[- ]office|in person|hybrid)\b/i;

const NO_SPONSOR =
  /\b(?:no|not able to|unable to|cannot|can'?t|can not|do(?:es)? not|don'?t|won'?t|will not)\b[^.;|]{0,30}\b(?:visa |immigration )?sponsor(?:ship|ing|ed)?\b|\bsponsorship is not\b|\bno visas?\b|\b(?:must|need to|should) (?:be |already )?(?:legally |currently )?(?:be )?(?:authori[sz]ed|eligible|have the right) to work\b|\b(?:US|U\.S\.) citizens?(?:hip)?(?: (?:or|\/) ?green card)?(?: holders?)? (?:only|required)\b|\bgreen card (?:holders? )?only\b|\bsecurity clearance\b/i;
const SPONSORS =
  /\bvisa sponsorship (?:is )?(?:available|offered|provided)\b|\b(?:can|do|will|happy to|able to) sponsor\b|\bsponsorship (?:is )?available\b|\brelocation and visa\b|\|\s*VISA\b/i;
const LANGUAGE =
  /\b(?:fluent|fluency in|business[- ]fluent(?: in)?|native|working proficiency in)\s+(german|french|dutch|spanish|japanese|italian|portuguese|mandarin|chinese|hebrew|polish|swedish)\b|\b(german|french|dutch|spanish|japanese)\s+(?:C1|C2|(?:language )?(?:is )?(?:strictly )?required)/gi;

/** Employers here normally arrange the visa, so silence about it is not a refusal. */
const VISA_IS_ROUTINE = new Set(["UAE"]);

/** Languages the post insists on that the person has not listed. */
function missingLanguages(text: string, prefs: MatchPreferences): string[] {
  const spoken = new Set((prefs.languages?.length ? prefs.languages : ["English"]).map((l) => l.toLowerCase()));
  const asked = [...text.matchAll(LANGUAGE)].map((m) => (m[1] ?? m[2])!.toLowerCase());
  return [...new Set(asked)].filter((l) => !spoken.has(l)).map((l) => l[0]!.toUpperCase() + l.slice(1));
}

export function locationVerdict(job: MatchJob, prefs: MatchPreferences): LocationVerdict {
  const home = prefs.country?.trim();
  // The location field, plus the first line of the post: HN puts "Acme | Remote (US) | …" there.
  const firstLine = (job.raw ?? "").split("\n")[0] ?? "";
  const text = `${job.location ?? ""} ${firstLine}`.slice(0, 400);
  if (!home) return { ok: null, note: "Set your country to check locations" };

  const remote = REMOTE.test(text);
  const onsite = ONSITE_ONLY.test(text) && !/\bremote\b/i.test(job.location ?? "");
  const regions = REGIONS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
  if (US_STATE.test(text) && !regions.includes("United States")) regions.unshift("United States");
  const includesHome =
    regions.includes(home) || (APAC.test(text) && ASIA.has(home)) || (WORLDWIDE.test(text) && prefs.remote !== false);
  const where = regions.length ? regions.join(", ") : "";

  if (includesHome) return { ok: true, note: regions.includes(home) ? `Open to ${home}` : "Remote, worldwide" };
  const needsVisa = prefs.sponsorship !== false;
  const post = `${job.raw ?? ""}\n${job.notes ?? ""}`;
  if (needsVisa && NO_SPONSOR.test(post)) {
    return { ok: false, note: `No visa sponsorship${where ? ` (${where})` : ""}` };
  }
  if (remote && !onsite) {
    if (prefs.remote === false) return { ok: false, note: "Remote role; you asked for on-site only" };
    if (!regions.length) return { ok: null, note: "Remote; region not stated" };
    // A preference is not a rule.
    if (/\b(?:preferred|ideally)\b/i.test(text)) return { ok: null, note: `Remote, ${where} preferred` };
    return { ok: false, note: `Remote, ${where} only` };
  }
  if (regions.length) {
    if (prefs.relocate) {
      if (!needsVisa || regions.some((r) => VISA_IS_ROUTINE.has(r))) {
        return { ok: null, note: `On site in ${where} — needs relocation` };
      }
      if (SPONSORS.test(post)) return { ok: null, note: `On site in ${where}; the post mentions sponsorship` };
      return { ok: false, note: `On site in ${where}, and no visa sponsorship offered` };
    }
    return { ok: false, note: `On site in ${where}` };
  }
  return { ok: null, note: "Location not stated" };
}

/* ─────────────────────────────── score ─────────────────────────────── */

/** An engineering job whose post names no skill: below every real match, above a poor one. */
const UNKNOWN_SKILLS_PERCENT = 40;
/** The most a job can score when its title skill, or its years, are far from the CV. */
const FAR_OFF_PERCENT = 30;

const plain = (years: number) => String(Math.floor(years * 10) / 10);

export function matchJob(job: MatchJob, cv: string | MatchCv, prefs: MatchPreferences = {}): Match {
  const title = job.role ?? "";
  const body = `${job.raw ?? ""}\n${job.notes ?? ""}`;
  const { skills: cvSkills, years, engineering: cvIsEngineering } = typeof cv === "string" ? matchCvFromText(cv) : cv;
  const titleSkills = jobSkillsIn(title);
  const jdSkills = new Set([...titleSkills, ...jobSkillsIn(body)]);

  const matched = [...jdSkills].filter((skill) => cvSkills.has(skill));
  const missing = [...jdSkills].filter((skill) => !cvSkills.has(skill));
  const reasons: string[] = [];

  // Role: an engineering title, and not one of the other jobs that share its words.
  const coreTitle = title.replace(NON_ENGINEERING_ENGINEER, " ");
  const engineering = ENGINEERING_TITLE.test(coreTitle);
  const otherJob = OTHER_JOB.test(title) || coreTitle !== title;
  const inField =
    engineering && !(otherJob && !/\b(?:engineers?|developers?)\b/i.test(coreTitle.replace(OTHER_JOB, " ")));

  // Coverage: skills in the title count twice. Damped toward 50% when the listing names few skills,
  // so "React developer" alone is not a 100% match on one word.
  let weightAll = 0;
  let weightHit = 0;
  for (const skill of jdSkills) {
    const weight = titleSkills.has(skill) ? 2 : 1;
    weightAll += weight;
    if (cvSkills.has(skill)) weightHit += weight;
  }
  const coverage = (weightHit + 1) / (weightAll + 3);

  let percent: number;
  if (!cvIsEngineering) {
    percent = Math.round(20 + 70 * coverage);
  } else if (inField) {
    percent = jdSkills.size === 0 ? UNKNOWN_SKILLS_PERCENT : Math.round(30 + 70 * coverage);
  } else {
    percent = Math.round(5 + 25 * coverage);
    reasons.push(otherJob ? "A different kind of role" : "Not an engineering role");
  }

  // The skill a job is named after is the job: Git does not make up for Salesforce.
  const mainSkillMissing =
    cvIsEngineering && titleSkills.size > 0 && ![...titleSkills].some((skill) => cvSkills.has(skill));
  if (mainSkillMissing) {
    percent = Math.min(percent, FAR_OFF_PERCENT);
    reasons.push(`The main skill is not on your CV: ${[...titleSkills].slice(0, 3).join(", ")}`);
  }

  const asked = requiredYears(`${title}\n${body}`);
  if (asked !== undefined && years !== undefined) {
    const gap = asked - years;
    if (gap <= 0) {
      reasons.push(`Asks for ${asked}+ years, you have ${plain(years)}`);
    } else {
      reasons.push(`Asks for ${asked}+ years, your CV shows ${plain(years)}`);
      if (gap >= 4 || asked >= years * 2) percent = Math.min(percent, FAR_OFF_PERCENT);
      else percent -= gap > 1 ? 15 : 5;
    }
  }

  if (LEADERSHIP.test(title)) {
    percent -= 10;
    reasons.push("Leadership-level title");
  }

  if (matched.length) reasons.unshift(`Matches ${matched.slice(0, 5).join(", ")}`);
  else if (jdSkills.size === 0) reasons.unshift("The post does not name any skills, so this is not a real match score");
  const alsoMissing = missing.filter((skill) => !mainSkillMissing || !titleSkills.has(skill));
  if (alsoMissing.length) reasons.push(`Not on your CV: ${alsoMissing.slice(0, 4).join(", ")}`);

  const location = locationVerdict(job, prefs);
  const blockers = [
    ...(location.ok === false ? [location.note] : []),
    ...missingLanguages(`${title}\n${body}`, prefs).map((language) => `Requires ${language}`),
    ...(cvIsEngineering && !inField ? [otherJob ? "A different kind of role" : "Not an engineering role"] : []),
  ];
  if (blockers.length) {
    percent = Math.min(percent, 25);
    reasons.push(...blockers.filter((b) => !reasons.includes(b)));
  }

  return {
    percent: Math.max(0, Math.min(99, percent)),
    matched,
    missing,
    reasons,
    location,
    inField,
    blockers,
    skillsUnknown: jdSkills.size === 0,
  };
}
