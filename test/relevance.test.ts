import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  companyFactsCorpus,
  findCompanyUnsupportedClaims,
} from "../shared/company-claims.js";
import {
  classifyRelevance,
  filterCompanyJobs,
  matchCompanyIndustries,
  rankCompanyJobs,
} from "../shared/relevance.js";
import { buildIndustrySentence, draftCompanyPitch } from "../src/draft/pitch.js";
import {
  EMPTY_COMPANY_CONFIG,
  sanitizeCompanyConfig,
  type CompanyConfig,
} from "../src/profiles.js";
import { fetchFeeds, type FeedSpec } from "../src/sources/feeds.js";
import { fetchSources, partitionRelevantListings } from "../src/sources/registry.js";
import type { JobSource } from "../src/sources/types.js";
import * as store from "../src/store.js";
import type { JobRecord } from "../src/types.js";

const NO_OLLAMA = async () => {
  throw new Error("Ollama must not be called in tests");
};

const AGENCY_COMPANY: CompanyConfig = {
  name: "Apex Software Labs",
  website: "https://apexlabs.example",
  senderEmail: "hello@apexlabs.example",
  mailboxId: "2",
  address: "10 Tech Park, Bengaluru, India",
  services: [
    "Web application development",
    "Mobile app development",
    "AI engineering",
    "Cloud and DevOps",
    "IoT and embedded firmware",
    "Robotics software",
    "UI/UX design",
  ],
  industries: [
    "Fintech",
    "Insurance",
    "Legal",
    "Healthcare",
    "EdTech",
    "IoT",
    "Hospitality",
    "Real Estate",
    "HRMS",
  ],
  tech: ["React", "TypeScript", "Node.js", "Python", "PostgreSQL", "AWS", "MQTT", "FreeRTOS"],
  teamSize: "15 engineers",
  projects: [],
  targetCountries: ["United States", "United Kingdom"],
};

test("classifier marks software, AI/ML, cloud/DevOps, IoT, embedded/firmware, robotics software, and UI/UX roles as relevant", () => {
  const cases: Array<{ role: string; raw?: string; expectService: string }> = [
    { role: "Senior Full-Stack Engineer (React, Node.js, TypeScript)", expectService: "Software / Web / Mobile" },
    { role: "Backend Software Engineer - Python / FastAPI", expectService: "Software / Web / Mobile" },
    { role: "Staff iOS Developer (SwiftUI)", expectService: "Software / Web / Mobile" },
    { role: "Android Engineer (Kotlin)", expectService: "Software / Web / Mobile" },
    { role: "Flutter Mobile App Developer", expectService: "Software / Web / Mobile" },
    { role: "C# / .NET Backend Developer", expectService: "Software / Web / Mobile" },
    { role: "C++ Systems Software Engineer", expectService: "Software / Web / Mobile" },
    { role: "QA Automation Engineer (Playwright)", expectService: "Software / Web / Mobile" },
    { role: "Applied AI Engineer (LLMs & RAG)", expectService: "AI Engineering" },
    { role: "Senior AI/ML Engineer", expectService: "AI Engineering" },
    { role: "Machine Learning Engineer - Computer Vision", expectService: "AI Engineering" },
    { role: "Cloud DevOps Engineer (AWS, Kubernetes, Terraform)", expectService: "Cloud / DevOps" },
    { role: "Site Reliability Engineer (SRE)", expectService: "Cloud / DevOps" },
    { role: "Embedded Software Engineer (C++, RTOS)", expectService: "Embedded / Firmware" },
    { role: "Senior Firmware Engineer - STM32 / FreeRTOS", expectService: "Embedded / Firmware" },
    { role: "IoT Software Engineer (MQTT, Edge Gateways)", expectService: "IoT" },
    { role: "Robotics Software Engineer (ROS2, SLAM, LiDAR)", expectService: "Robotics Software" },
    { role: "Senior UI/UX Designer", expectService: "UI/UX" },
    { role: "Product Designer", expectService: "UI/UX" },
    {
      role: "Senior Engineer",
      raw: "Building web applications with React, TypeScript, Node.js, and PostgreSQL.",
      expectService: "Software / Web / Mobile",
    },
  ];

  for (const c of cases) {
    const res = classifyRelevance({ role: c.role, raw: c.raw });
    assert.equal(res.relevant, true, `expected relevant for "${c.role}", got reason: ${res.reason}`);
    assert.ok(
      res.services.includes(c.expectService as never),
      `expected service "${c.expectService}" for "${c.role}", got ${JSON.stringify(res.services)}`,
    );
  }

  // Secondary service keyword enrichment on an already-relevant title
  const hybrid = classifyRelevance({ role: "Software Engineer (AI/ML)" });
  assert.equal(hybrid.relevant, true);
  assert.ok(hybrid.services.includes("Software / Web / Mobile"));
  assert.ok(hybrid.services.includes("AI Engineering"));
});

test("classifier rejects off-field titles even when the post body is full of tech words", () => {
  const techFilledBody =
    "Our company uses React, TypeScript, Python, AI, LLMs, AWS, Kubernetes, IoT, MQTT, Node.js, and PostgreSQL across our SaaS platform.";

  const offFieldTitles = [
    "Senior Mechanical Engineer",
    "Mechanical Design Engineer - SolidWorks / CAD",
    "Robotics Mechanical Engineer",
    "Civil Engineer - Structural",
    "Electrical Engineer - Power Systems",
    "High Voltage Electrical Power Engineer",
    "HVAC Engineer",
    "MEP Engineer",
    "Senior Account Executive",
    "Sales Engineer - AI Platform",
    "Marketing Manager (Cloud / SaaS / AI)",
    "HR Business Partner",
    "Technical Recruiter",
    "Financial Analyst",
    "Senior Accountant",
    "Customer Support Specialist (IoT Devices)",
    "Technical Support Engineer",
    "Industrial Designer (Enclosure / Plastics)",
    "PCB Layout Designer",
    "Product Designer (Furniture & Lighting)",
    "Registered Nurse",
    "Housekeeping Supervisor",
    "Account Executive - AI Software",
    "Senior Mechanical Engineer - Robotics",
  ];

  for (const role of offFieldTitles) {
    const res = classifyRelevance({ role, raw: techFilledBody });
    assert.equal(res.relevant, false, `expected off-field for "${role}", got services=${JSON.stringify(res.services)} reason=${res.reason}`);
    assert.deepEqual(res.services, [], `expected empty services for "${role}"`);
  }
});

test("classifier keeps multi-role titles listing both a relevant and an off-field role", () => {
  const cases = [
    { role: "Software Engineer, Mechanical Engineer", expectService: "Software / Web / Mobile" },
    { role: "Mechanical Engineer / Firmware Engineer", expectService: "Embedded / Firmware" },
    { role: "HR Manager & Full-Stack Developer", expectService: "Software / Web / Mobile" },
    { role: "Software & Mechanical Engineer", expectService: "Software / Web / Mobile" },
    { role: "Marketing Lead, UI/UX Designer", expectService: "UI/UX" },
  ];

  for (const c of cases) {
    const res = classifyRelevance({ role: c.role });
    assert.equal(res.relevant, true, `expected relevant for multi-role "${c.role}", got ${res.reason}`);
    assert.ok(
      res.services.includes(c.expectService as never),
      `expected "${c.expectService}" for "${c.role}", got ${JSON.stringify(res.services)}`,
    );
  }
});

test("industry alone never makes a post relevant, and benefits/visa boilerplate does not trigger false industries", () => {
  const industryOnlyCases: Array<{ role: string; expectIndustry: string }> = [
    { role: "Fintech Account Executive", expectIndustry: "Fintech" },
    { role: "Insurance Underwriter", expectIndustry: "Insurance" },
    { role: "LegalTech Product Manager", expectIndustry: "Legal" },
    { role: "Healthcare Marketing Manager", expectIndustry: "Healthcare" },
    { role: "EdTech Sales Representative", expectIndustry: "EdTech" },
    { role: "IoT Sales Manager", expectIndustry: "IoT" },
    { role: "Hospitality Operations Manager", expectIndustry: "Hospitality" },
    { role: "Real Estate Broker", expectIndustry: "Real Estate" },
    { role: "HRMS Implementation Specialist", expectIndustry: "HRMS" },
  ];

  for (const c of industryOnlyCases) {
    const res = classifyRelevance({ role: c.role });
    assert.equal(res.relevant, false, `expected off-field for "${c.role}"`);
    assert.deepEqual(res.services, []);
    assert.ok(
      res.industries.includes(c.expectIndustry as never),
      `expected industry "${c.expectIndustry}" for "${c.role}", got ${JSON.stringify(res.industries)}`,
    );
  }

  // Benefits, visa, and SaaS boilerplate must not falsely trigger Healthcare, Insurance, Legal, Real Estate, EdTech, or HRMS.
  const boilerplateRes = classifyRelevance({
    role: "Senior Backend Engineer",
    raw: [
      "We build a multi-tenant SaaS developer tooling platform.",
      "Must be legally authorized to work in the US.",
      "Benefits: health insurance, medical, dental, and vision coverage, mental health days.",
      "University degree preferred. Structured employee onboarding and performance reviews.",
    ].join(" "),
  });
  assert.equal(boilerplateRes.relevant, true);
  assert.deepEqual(boilerplateRes.industries, []);
});

test("company config sanitizes industries and claim-guard corpus includes them", () => {
  const sanitized = sanitizeCompanyConfig(EMPTY_COMPANY_CONFIG, {
    name: "Acme Dev",
    industries: ["  Fintech ", "fintech", "Healthcare", "  ", "EdTech"],
  });
  assert.deepEqual(sanitized.industries, ["Fintech", "Healthcare", "EdTech"]);

  // Omitting industries on patch preserves existing values.
  const kept = sanitizeCompanyConfig(sanitized, { website: "https://acme.example" });
  assert.deepEqual(kept.industries, ["Fintech", "Healthcare", "EdTech"]);

  const corpus = companyFactsCorpus(sanitized, "");
  assert.ok(corpus.includes("Fintech"));
  assert.ok(corpus.includes("Healthcare"));
  assert.ok(corpus.includes("EdTech"));
});

test("company filter defaults to matching services, always keeps manual leads, and ranks industry matches first", () => {
  const items = [
    {
      id: "sw-no-ind",
      kind: "job",
      fit: { score: 95 },
      relevance: { relevant: true, services: ["Software / Web / Mobile"], industries: [], companyIndustries: [], reason: "ok" },
    },
    {
      id: "sw-fintech",
      kind: "job",
      fit: { score: 60 },
      relevance: { relevant: true, services: ["Software / Web / Mobile"], industries: ["Fintech"], companyIndustries: ["Fintech"], reason: "ok" },
    },
    {
      id: "sw-multi-ind",
      kind: "job",
      fit: { score: 50 },
      relevance: { relevant: true, services: ["AI Engineering"], industries: ["Healthcare", "Insurance"], companyIndustries: ["Healthcare", "Insurance"], reason: "ok" },
    },
    {
      id: "off-field",
      kind: "job",
      fit: { score: 80 },
      relevance: { relevant: false, services: [], industries: [], companyIndustries: [], reason: "off" },
    },
    {
      id: "manual-lead",
      kind: "lead",
      fit: undefined,
      relevance: { relevant: false, services: [], industries: [], companyIndustries: [], reason: "bare lead" },
    },
  ];

  const matching = filterCompanyJobs(items, "matching");
  assert.deepEqual(
    matching.map((x) => x.id),
    ["sw-no-ind", "sw-fintech", "sw-multi-ind", "manual-lead"],
  );
  assert.equal(filterCompanyJobs(items, "all").length, 5);

  const ranked = rankCompanyJobs(matching);
  assert.deepEqual(
    ranked.map((x) => x.id),
    ["sw-multi-ind", "sw-fintech", "sw-no-ind", "manual-lead"],
  );

  assert.deepEqual(matchCompanyIndustries(["Fintech", "Gaming", "Healthcare"], ["fintech", "HEALTHCARE"]), [
    "Fintech",
    "Healthcare",
  ]);
});

test("pitch adds one short natural industry sentence only when post industry matches company.industries", async () => {
  const fintechLead: JobRecord = {
    id: "lead-fintech",
    kind: "job",
    company: "LedgerPay",
    role: "Senior Backend Engineer",
    raw: "We are building a real-time payments platform with Node.js and PostgreSQL.",
    contactEmail: "hiring@ledgerpay.example",
    status: "NEW",
    addedAt: "2026-03-01T00:00:00Z",
  };
  const fintechDraft = await draftCompanyPitch(fintechLead, AGENCY_COMPANY, "", { chatJson: NO_OLLAMA });
  assert.ok(fintechDraft.emailBody.includes("We build software for the fintech industry."));
  // Never claim past projects, clients, compliance, or certifications for the industry.
  for (const forbidden of [
    /HIPAA/i,
    /PCI[- ]DSS/i,
    /SOC\s*2/i,
    /ISO\s*\d+/i,
    /certified/i,
    /compliant/i,
    /built .* for .* fintech/i,
    /clients? in fintech/i,
  ]) {
    assert.equal(forbidden.test(fintechDraft.emailBody), false, `did not expect ${forbidden}`);
  }
  assert.deepEqual(
    findCompanyUnsupportedClaims(`${fintechDraft.subject}\n\n${fintechDraft.emailBody}`, AGENCY_COMPANY, "", fintechLead),
    [],
  );

  // Two matching industries stay one concise sentence.
  const twoSentence = buildIndustrySentence(
    { role: "Full-Stack Developer", company: "CareShield", raw: "Healthcare EHR and insurance claims platform." },
    ["Fintech", "Healthcare", "Insurance"],
  );
  assert.equal(twoSentence, "We build software for the insurance and healthcare industries.");

  // Non-matching industry adds no sentence.
  const gamingLead: JobRecord = {
    id: "lead-gaming",
    kind: "job",
    company: "PixelForge",
    role: "Frontend Developer",
    raw: "We are building a multiplayer game portal with React and TypeScript.",
    status: "NEW",
    addedAt: "2026-03-01T00:00:00Z",
  };
  const gamingDraft = await draftCompanyPitch(gamingLead, AGENCY_COMPANY, "", { chatJson: NO_OLLAMA });
  assert.equal(/We build software for the .* industr/i.test(gamingDraft.emailBody), false);

  // Empty company.industries adds no sentence.
  const noIndCompany: CompanyConfig = { ...AGENCY_COMPANY, industries: [] };
  const noIndDraft = await draftCompanyPitch(fintechLead, noIndCompany, "", { chatJson: NO_OLLAMA });
  assert.equal(/We build software for the .* industr/i.test(noIndDraft.emailBody), false);

  // Benefits boilerplate alone adds no industry sentence.
  const boilerplateLead: JobRecord = {
    id: "lead-boilerplate",
    kind: "job",
    company: "DevToolCo",
    role: "Backend Engineer",
    raw: "We build CLI tools. Benefits include health insurance, medical, dental, and vision coverage.",
    status: "NEW",
    addedAt: "2026-03-01T00:00:00Z",
  };
  assert.equal(buildIndustrySentence(boilerplateLead, AGENCY_COMPANY.industries), "");
});

test("fetchFeeds queries multiple category/tag URLs politely, tolerates partial errors, interleaves, and deduplicates", async () => {
  const calls: string[] = [];
  const fakeSpec: FeedSpec = {
    key: "fake",
    name: "FakeFeed",
    urls: [
      "https://example.test/api?tag=dev",
      "https://example.test/api?tag=ai",
      "https://example.test/api?tag=embedded",
      "https://example.test/api?tag=broken",
    ],
    pick: (d) => (d as { jobs: Array<Record<string, unknown>> }).jobs,
    map: (row) => ({
      company: String(row.company),
      role: String(row.role),
      location: "Remote",
      remote: true,
      applyUrl: String(row.url),
      sourceUrl: String(row.url),
      excerpt: String(row.excerpt),
    }),
  };

  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("tag=broken")) {
      return new Response("error", { status: 500 });
    }
    if (url.includes("tag=dev")) {
      return new Response(
        JSON.stringify({
          jobs: [
            { company: "Acme", role: "Software Engineer", url: "https://example.test/j/1", excerpt: "Short" },
            { company: "Beta", role: "Mechanical Engineer", url: "https://example.test/j/mech", excerpt: "CAD" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("tag=ai")) {
      return new Response(
        JSON.stringify({
          jobs: [
            {
              company: "Acme",
              role: "Software Engineer",
              url: "https://example.test/j/1?utm_source=ai",
              excerpt: "Much richer excerpt with Python and LLM details",
            },
            { company: "Gamma", role: "AI Engineer", url: "https://example.test/j/ai", excerpt: "LLMs" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        jobs: [
          { company: "Delta", role: "Embedded Firmware Engineer", url: "https://example.test/j/fw", excerpt: "STM32" },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const result = await fetchFeeds({ limit: 15 }, { specs: [fakeSpec], fetchImpl: mockFetch, delayMs: 0 });
  assert.deepEqual(calls, fakeSpec.urls);
  // Deduplicated Acme Software Engineer (keeps richer excerpt), includes AI and Embedded ahead of Mechanical.
  assert.equal(result.listings.length, 4);
  const acme = result.listings.find((l) => l.company === "Acme");
  assert.ok(acme?.excerpt.includes("Much richer excerpt"));
  assert.equal(result.listings[result.listings.length - 1]?.role, "Mechanical Engineer");
  assert.ok(result.notes.some((n) => n.includes("1 of 4 queries failed")));
});

test("fetchSources skips clearly off-field listings when partitioning, reports count, and keeps already stored jobs", async () => {
  process.env.SOLO_DATA_DIR = await mkdtemp(join(tmpdir(), "joblio-fetch-skip-"));

  // Pre-existing stored job must never be deleted by fetching.
  await store.upsertMany([
    {
      id: "existing-mech-job",
      company: "LegacyCo",
      role: "Mechanical Engineer",
      status: "NEW",
      addedAt: "2026-01-01T00:00:00Z",
    },
  ]);

  const mockSource: JobSource = {
    key: "mock",
    label: "Mock source",
    description: "Offline test source",
    carriesEmail: false,
    freshDays: 30,
    async fetch() {
      return {
        listings: [
          {
            id: "mock-sw-1",
            company: "Northwind",
            role: "Senior Full-Stack Engineer",
            remote: true,
            sourceKey: "mock",
            sourceName: "Mock",
            sourceUrl: "https://mock.test/1",
            excerpt: "React and Node.js fintech payments platform.",
          },
          {
            id: "mock-fw-1",
            company: "EdgeLab",
            role: "Firmware Engineer",
            remote: true,
            sourceKey: "mock",
            sourceName: "Mock",
            sourceUrl: "https://mock.test/2",
            excerpt: "ESP32 FreeRTOS IoT gateway firmware.",
          },
          {
            id: "mock-mech-1",
            company: "HeavyCo",
            role: "Mechanical Engineer",
            remote: false,
            sourceKey: "mock",
            sourceName: "Mock",
            sourceUrl: "https://mock.test/3",
            excerpt: "Uses Python and React internally for reporting.",
          },
          {
            id: "mock-sales-1",
            company: "SaaSCo",
            role: "Account Executive",
            remote: true,
            sourceKey: "mock",
            sourceName: "Mock",
            sourceUrl: "https://mock.test/4",
            excerpt: "Sell AI and cloud software.",
          },
        ],
        notes: [],
      };
    },
  };

  const result = await fetchSources(["mock"], { sources: [mockSource] });
  assert.equal(result.skippedOffField, 2);
  assert.ok(result.notes.some((n) => n.includes("Skipped 2 clearly off-field")));

  const { savable, skippedOffField } = partitionRelevantListings(result.listings, { includeCvMismatch: true });
  assert.equal(skippedOffField, 2);
  assert.deepEqual(savable.map((l) => l.id).sort(), ["mock-fw-1", "mock-sw-1"]);

  // Save only savable listings; previously stored job stays intact.
  await store.upsertMany(
    savable.map((l) => ({
      id: l.id,
      company: l.company,
      role: l.role,
      source: l.sourceKey,
      status: "NEW" as const,
      addedAt: "2026-03-01T00:00:00Z",
    })),
  );

  const storedIds = (await store.load()).map((j) => j.id).sort();
  assert.deepEqual(storedIds, ["existing-mech-job", "mock-fw-1", "mock-sw-1"]);
});

test("generic engineer titles with software signals in parentheses, suffix, or post body are relevant", () => {
  // Software signals in parentheses or dash suffix (even with no post body)
  const titleSignalCases: Array<{ role: string; expectService: string }> = [
    { role: "Sr. Staff Engineer (Backend)", expectService: "Software / Web / Mobile" },
    { role: "Senior Engineer (Frontend)", expectService: "Software / Web / Mobile" },
    { role: "Principal Engineer (Distributed Systems)", expectService: "Software / Web / Mobile" },
    { role: "Staff Engineer (AI/ML)", expectService: "AI Engineering" },
    { role: "Staff Engineer (C++)", expectService: "Software / Web / Mobile" },
    { role: "Principal Engineer (Go / Rust)", expectService: "Software / Web / Mobile" },
    { role: "Senior Engineer (iOS)", expectService: "Software / Web / Mobile" },
    { role: "Staff Engineer (Cloud Infrastructure)", expectService: "Cloud / DevOps" },
    { role: "Founding Engineer (Full-Stack)", expectService: "Software / Web / Mobile" },
    { role: "Member of Technical Staff (AI)", expectService: "AI Engineering" },
    { role: "Sr. Staff Engineer (Backend / Distributed Systems)", expectService: "Cloud / DevOps" },
    { role: "Staff Engineer (Data)", expectService: "Software / Web / Mobile" },
    { role: "Staff Engineer (Data Platform)", expectService: "Software / Web / Mobile" },
    { role: "Staff Engineer (Platform)", expectService: "Cloud / DevOps" },
    { role: "Senior Engineer (Embedded / Firmware)", expectService: "Embedded / Firmware" },
    { role: "Senior Engineer (Backend) - Remote", expectService: "Software / Web / Mobile" },
    { role: "[Remote] Staff Engineer (Go)", expectService: "Software / Web / Mobile" },
    { role: "Staff Engineer - Backend", expectService: "Software / Web / Mobile" },
    { role: "Senior Engineer - Core API", expectService: "Software / Web / Mobile" },
    { role: "Principal Engineer - Core Platform", expectService: "Cloud / DevOps" },
    { role: "Clinical Software Engineer", expectService: "Software / Web / Mobile" },
  ];

  for (const c of titleSignalCases) {
    const res = classifyRelevance({ role: c.role });
    assert.equal(res.relevant, true, `expected relevant for "${c.role}", got reason: ${res.reason}`);
    assert.ok(
      res.services.includes(c.expectService as never),
      `expected service "${c.expectService}" for "${c.role}", got ${JSON.stringify(res.services)}`,
    );
  }

  // Generic engineer titles with software signals in post body (including single strong signal)
  const bodySignalCases: Array<{ role: string; raw: string; expectService: string }> = [
    {
      role: "Staff Engineer - Business Spend",
      raw: "Lead architecture for our backend services, REST APIs, and PostgreSQL databases.",
      expectService: "Software / Web / Mobile",
    },
    {
      role: "Staff Engineer - Business Spend",
      raw: "Build software applications for corporate spend management.",
      expectService: "Software / Web / Mobile",
    },
    {
      role: "Forward Deployed Engineer (All Levels)",
      raw: "Deploy production software systems and Python integrations for enterprise customers.",
      expectService: "Software / Web / Mobile",
    },
    {
      role: "Forward Deployed Engineer (All Levels)",
      raw: "Build customer deployments in TypeScript.",
      expectService: "Software / Web / Mobile",
    },
    {
      role: "Forward-Deployed Engineer",
      raw: "Ship LLM workflows and AI agents with enterprise partners.",
      expectService: "AI Engineering",
    },
    {
      role: "Member of Technical Staff",
      raw: "Own our Kubernetes infrastructure and observability pipelines.",
      expectService: "Cloud / DevOps",
    },
    {
      role: "Senior Engineer - Growth",
      raw: "Develop experiments across our React and Node.js web application.",
      expectService: "Software / Web / Mobile",
    },
  ];

  for (const c of bodySignalCases) {
    const res = classifyRelevance({ role: c.role, raw: c.raw });
    assert.equal(res.relevant, true, `expected relevant for "${c.role}", got reason: ${res.reason}`);
    assert.ok(
      res.services.includes(c.expectService as never),
      `expected service "${c.expectService}" for "${c.role}", got ${JSON.stringify(res.services)}`,
    );
  }

  // Generic engineer titles with NO software signals stay rejected
  const ambiguousWithoutSignal: Array<{ role: string; raw?: string }> = [
    { role: "Staff Engineer - Business Spend" },
    { role: "Staff Engineer - Business Spend", raw: "Manage vendor contracts and budget forecasts." },
    { role: "Forward Deployed Engineer (All Levels)" },
    { role: "Forward Deployed Engineer (All Levels)", raw: "Install physical sensors and cabling at customer sites." },
    { role: "Senior Engineer - Data Centers", raw: "Manage power distribution and cooling systems." },
    { role: "Staff Engineer - Go to Market", raw: "Partner with GTM leadership on territory planning." },
    {
      role: "Senior Engineer",
      raw: "Design mechanical enclosures in SolidWorks and CAD; occasional Python scripts.",
    },
  ];

  for (const c of ambiguousWithoutSignal) {
    const res = classifyRelevance({ role: c.role, raw: c.raw });
    assert.equal(res.relevant, false, `expected rejected for "${c.role}", got services=${JSON.stringify(res.services)} reason=${res.reason}`);
    assert.deepEqual(res.services, []);
  }
});

test("calibration, electrical data center, clinical, chemical, sales, PM, and support roles stay rejected", () => {
  const techFilledBody =
    "Our stack uses React, TypeScript, Python, Go, AI, LLMs, AWS, Kubernetes, PostgreSQL, REST APIs, and microservices.";

  const mustReject = [
    "Calibration Engineer",
    "Senior Calibration Engineer",
    "Senior Engineer - Calibration",
    "Electrical Engineer - Data Centers",
    "Senior Electrical Engineer (Data Centers)",
    "Data Center Electrical Engineer",
    "Senior Engineer (Electrical)",
    "Staff Engineer - Electrical",
    "Senior Engineer (Mechanical)",
    "Staff Engineer - Civil",
    "Chemical Engineer",
    "Staff Engineer - Chemical",
    "Clinical Engineer",
    "Senior Engineer (Clinical)",
    "Biomedical Engineer",
    "Staff Engineer (Sales)",
    "Sales Representative",
    "Product Manager",
    "Technical Product Manager (AI)",
    "Project Manager",
    "Technical Project Manager - Software Engineering",
    "Engineering Project Manager",
    "Program Manager",
    "Support Engineer",
    "Customer Support Specialist",
    "Product Support Engineer",
    "Product Support Specialist",
    "Support Lead",
    "Senior Engineer (Physical Security)",
  ];

  for (const role of mustReject) {
    const res = classifyRelevance({ role, raw: techFilledBody });
    assert.equal(res.relevant, false, `expected rejected for "${role}", got services=${JSON.stringify(res.services)} reason=${res.reason}`);
    assert.deepEqual(res.services, [], `expected empty services for "${role}"`);
  }
});

test("title-only developer posts are relevant while management, analyst, tutoring, and support titles stay rejected", () => {
  const mustBeRelevant: Array<{ role: string; expectService: string }> = [
    { role: "Developer - Software Engineering", expectService: "Software / Web / Mobile" },
    { role: "ReactJS (Redux), NodeJS (Backend), & Typescript", expectService: "Software / Web / Mobile" },
    { role: "AI Agent Development Engineer", expectService: "AI Engineering" },
    { role: "Full Stack GenAi", expectService: "AI Engineering" },
    { role: "Junior AI Driven Engineer", expectService: "AI Engineering" },
    { role: "Developer (Web & Analytics)", expectService: "Software / Web / Mobile" },
    { role: "Associate Forward Deployed Engineer - India", expectService: "Software / Web / Mobile" },
    { role: "AI Automation Specialist (Fresher)", expectService: "AI Engineering" },
    { role: "Agentic AI Multiple Roles", expectService: "AI Engineering" },
  ];

  for (const c of mustBeRelevant) {
    const res = classifyRelevance({ role: c.role });
    assert.equal(res.relevant, true, `expected relevant for "${c.role}", got reason: ${res.reason}`);
    assert.ok(
      res.services.includes(c.expectService as never),
      `expected service "${c.expectService}" for "${c.role}", got ${JSON.stringify(res.services)}`,
    );
  }

  const fullStackGenAi = classifyRelevance({ role: "Full Stack GenAi" });
  assert.ok(fullStackGenAi.services.includes("Software / Web / Mobile"));

  const mustStayRejected = [
    "Assistant Manager",
    "Assistant Manager - Information Technology",
    "Assistant Manager PR - Galeries Lafayette",
    "Product Manager – AI, Software Engineering & Cloud Infrastructure",
    "Junior Project Manager",
    "Trainee Security Analyst",
    "Online Tutor",
    "Kannada Emotional Support Listener (Part-time, WFH job)",
    "Call Center Agent – Indian Languages (AI Speech-Data Project)",
  ];

  for (const role of mustStayRejected) {
    const res = classifyRelevance({ role });
    assert.equal(
      res.relevant,
      false,
      `expected rejected for "${role}", got services=${JSON.stringify(res.services)} reason=${res.reason}`,
    );
    assert.deepEqual(res.services, [], `expected empty services for "${role}"`);
  }
});
