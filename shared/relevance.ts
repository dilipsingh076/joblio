/**
 * Deterministic relevance and industry classifier for the company's service lines.
 *
 * Works in both Node and the browser (zero Node imports).
 *
 * Judgement priority:
 *   1. Role title is primary. A title listing multiple roles (e.g.
 *      "Software Engineer, Mechanical Engineer") is relevant if any listed role
 *      matches an offered engineering/design service.
 *   2. Clearly off-field titles (mechanical, civil, electrical-power, HVAC,
 *      sales, marketing, HR, finance, support, design of physical parts, etc.)
 *      are rejected even if the post body is full of tech words.
 *   3. Industry keywords alone NEVER make a post relevant.
 *   4. Only generic/ambiguous titles (not clearly off-field and naming no service)
 *      fall back to strong technical/service signals in the post text.
 */

export const SERVICE_AREAS = [
  "Software / Web / Mobile",
  "AI Engineering",
  "Cloud / DevOps",
  "IoT",
  "Embedded / Firmware",
  "Robotics Software",
  "UI/UX",
] as const;

export type ServiceArea = (typeof SERVICE_AREAS)[number];

export const KNOWN_INDUSTRIES = [
  "Fintech",
  "Insurance",
  "Legal",
  "Healthcare",
  "EdTech",
  "IoT",
  "Hospitality",
  "Real Estate",
  "HRMS",
] as const;

export type KnownIndustry = (typeof KNOWN_INDUSTRIES)[number];

export interface RelevanceInput {
  role?: string;
  company?: string;
  notes?: string;
  raw?: string;
  excerpt?: string;
}

export interface RelevanceResult {
  relevant: boolean;
  /** Matched service areas in canonical order. Empty when not relevant. */
  services: ServiceArea[];
  /** Matched industries in canonical order (industry alone never makes a post relevant). */
  industries: KnownIndustry[];
  /** Short explanation of the classification verdict. */
  reason: string;
}

export interface RelevanceAnnotated {
  kind?: string;
  fit?: { score?: number };
  relevance?: {
    relevant: boolean;
    services: string[];
    industries: string[];
    companyIndustries?: string[];
    reason: string;
  };
}

const SERVICE_ORDER = new Map<string, number>(SERVICE_AREAS.map((s, i) => [s, i]));
const INDUSTRY_ORDER = new Map<string, number>(KNOWN_INDUSTRIES.map((s, i) => [s, i]));

/* ─────────────────────────────── helpers ─────────────────────────────── */

function decodeBasicEntities(text: string): string {
  return text
    .replace(/&amp;/gi, "&")
    .replace(/&#x2F;/gi, "/")
    .replace(/&#x27;|&apos;|&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&nbsp;/gi, " ")
    .replace(/<[^>]+>/g, " ");
}

function cleanText(raw: string | undefined): string {
  if (!raw) return "";
  return decodeBasicEntities(raw).replace(/\s+/g, " ").trim();
}

function stripUrls(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\bwww\.\S+/gi, " ")
    .replace(/\S+@\S+\.\S+/g, " ");
}

/**
 * Strips common job-post boilerplate so words like "health insurance",
 * "medical, dental, and vision", "legally authorized to work", or "multi-tenant"
 * do not trigger false Insurance, Healthcare, Legal, or Real Estate matches.
 */
function stripIndustryBoilerplate(text: string): string {
  return stripUrls(text)
    .replace(/\b(?:health(?:care)?|medical|dental|vision|life|disability|pet|travel|accident|critical\s+illness|malpractice)\s*(?:&|\/|and|,)?\s*(?:dental|vision|life|disability)?\s*(?:insurance|coverage|benefits?|plans?|stipends?)\b/gi, " ")
    .replace(/\bmedical\s*,\s*dental(?:\s*,?\s*(?:and\s+)?vision)?\b/gi, " ")
    .replace(/\bdental\s*(?:,|\/|and)\s*vision\b/gi, " ")
    .replace(/\bhealth(?:care)?\s+(?:benefits?|stipend|plan|plans|coverage|allowance|perks?)\b/gi, " ")
    .replace(/\bmental\s+health\s+(?:days?|stipend|benefits?|resources?|allowance|support|leave)\b/gi, " ")
    .replace(/\binsurance\s+(?:coverage|benefits?|plans?|stipend|provided|options?|premiums?)\b/gi, " ")
    .replace(/\blegally\s+(?:authorized|eligible|permitted|able|entitled)\b/gi, " ")
    .replace(/\blegal\s+(?:right\s+to\s+work|work\s+authorization|notice|disclaimer|entity|entities|status|name|requirements?)\b/gi, " ")
    .replace(/\b(?:equal\s+opportunity|affirmative\s+action)\b[^.\n]{0,120}/gi, " ")
    .replace(/\b(?:multi|single)[- ]?tenant\b/gi, " ")
    .replace(/\bfinancial\s+(?:reward|compensation|package|incentive|freedom|stability)\b/gi, " ")
    .replace(/\b(?:food|blood|memory|data|test|power)\s+bank\b/gi, " ")
    .replace(/\btax\s+credit\b/gi, " ")
    .replace(/\buniversity\s+(?:degree|diploma|graduate|grad|education)\b/gi, " ")
    .replace(/\b(?:bs|ba|ms|ma|phd)\s+(?:in\s+)?[^.\n]{0,40}\b(?:university|college|school)\b/gi, " ")
    .replace(/\b(?:high\s+)?school\s+(?:diploma|degree|equivalent)\b/gi, " ")
    .replace(/\breal\s+estate\s+investment\s+trust\b/gi, "real estate")
    .replace(/\bpatient\s+with\b|\bbe\s+patient\b/gi, " ")
    .replace(/\bclinic(?:al)?ly\s+proven\b/gi, " ")
    .replace(/\b(?:employee|team|staff)\s+(?:benefits?|onboarding|perks?|discounts?|wellness)\b/gi, " ")
    .replace(/\bperformance\s+reviews?\b/gi, " ")
    .replace(/\bapplicant\s+tracking\s+system\s+notice\b/gi, " ");
}

function normalizeCompoundTerms(text: string): string {
  return text
    .replace(/\bui\s*\/\s*ux\b/gi, "ui-ux")
    .replace(/\bux\s*\/\s*ui\b/gi, "ux-ui")
    .replace(/\bai\s*\/\s*ml\b/gi, "ai-ml")
    .replace(/\bml\s*\/\s*ai\b/gi, "ml-ai")
    .replace(/\bci\s*\/\s*cd\b/gi, "ci-cd")
    .replace(/\br\s*&\s*d\b/gi, "r-and-d")
    .replace(/\bc\s*\/\s*c\+\+\b/gi, "c-cpp")
    .replace(/\bi\s*\/\s*o\b/gi, "i-o");
}

function sortServices(services: Set<ServiceArea>): ServiceArea[] {
  return [...services].sort((a, b) => (SERVICE_ORDER.get(a) ?? 99) - (SERVICE_ORDER.get(b) ?? 99));
}

function sortIndustries(industries: Set<KnownIndustry>): KnownIndustry[] {
  return [...industries].sort((a, b) => (INDUSTRY_ORDER.get(a) ?? 99) - (INDUSTRY_ORDER.get(b) ?? 99));
}

/* ─────────────────────────────── off-field title rules ─────────────────────────────── */

/**
 * Physical-engineering, trades, business, operations, finance, HR, legal, clinical,
 * support, sales, marketing, and physical-part-design titles that are NOT offered services.
 */
const OFF_FIELD_ROLE_RE =
  /\b(?:mechanical|mech|civil|structural|geotechnical|transportation|highway|bridge|hydraulic|hydrology|environmental|water\s+resources|wastewater|coastal|surveyor|quantity\s+surveyor|building\s+services|mep|hvac|plumbing|fire\s+protection|piping|pipeline\s+integrity|thermal|heat\s+transfer|acoustical?|vibration|fatigue|stress\s+analysis|calibration|chemical|petrochemical|process(?!\s+automation\s+software)|petroleum|reservoir|drilling|mining|metallurg\w*|materials?\s+engineer|plastics?|polymer|injection\s+molding|sheet\s+metal|welding|casting|tooling|manufacturing\s+engineer|industrial\s+engineer|assembly\s+engineer|packaging\s+engineer|biomedical\s+(?:engineer(?:ing)?|technician|scientist)|reliability\s+(?:engineer\s+-\s+mechanical|maintenance)|plant\s+engineer|facilities?\s+engineer|maintenance\s+engineer|power\s+systems?|power\s+electronics?|high\s+voltage|substation|transmission\s+line|grid\s+connection|switchgear|renewable\s+energy\s+civil|solar\s+civil|electrical|electrician|plumber|carpenter|mason|welder|machinist|millwright|fabricator|rigger|foreman|site\s+supervisor|construction\s+(?:engineer|manager|supervisor|superintendent)|architectural\s+drafter|draftsman|draftsperson|cad\s+(?:engineer|designer|technician|drafter)|autocad|solidworks|catia|creo|nx\s+cad|revit|bim\s+(?:engineer|coordinator|modeler)|pcb\s+(?:layout|design|engineer|designer)|enclosure\s+(?:engineer|designer)|chassis\s+engineer|mechanical\s+designer|industrial\s+designer|packaging\s+designer|tooling\s+designer|mold\s+designer|hardware\s+design\s+engineer|hardware\s+engineer|analog\s+(?:design\s+)?engineer|rf\s+(?:design\s+)?engineer|building\s+architect|landscape\s+architect|interior\s+architect|naval\s+architect|project\s+architect|sales\s+engineer|pre-?sales(?:\s+engineer)?|solutions?\s+engineer|solution\s+sales|customer\s+(?:success|support|service)\s*(?:engineer|specialist|representative|manager|agent|associate|lead)?|technical\s+support(?:\s+engineer|\s+specialist)?|product\s+support(?:\s+(?:engineer|specialist|representative|manager|lead|associate|analyst))?|operations?\s+support|support\s+(?:engineer|specialist|representative|rep|manager|lead|agent|associate|analyst|coordinator|technician)|it\s+support(?:\s+specialist|\s+engineer|\s+technician)?|help\s*desk|service\s+desk|desktop\s+support|field\s+(?:service|application|support|engineer|technician)|application\s+support|technical\s+account\s+manager|account\s+(?:executive|manager|director|representative|coordinator)|sales(?:\s+(?:manager|representative|rep|director|lead|specialist|associate|development|ops|operations|coordinator))?|inside\s+sales|outside\s+sales|territory\s+manager|channel\s+manager|business\s+development|bizdev|bdr|sdr|partnerships?\s+(?:manager|lead|director)|revenue\s+operations|revops|marketing(?:\s+(?:manager|director|lead|specialist|coordinator|analyst|associate|ops|operations))?|growth\s+(?:marketer|manager|lead|hacker)|digital\s+marketing|performance\s+marketing|seo\s+(?:specialist|manager|analyst)|sem\s+specialist|paid\s+(?:media|search|social)|social\s+media|content\s+(?:writer|creator|strategist|marketing|moderator|moderation)|copywriter|editor(?:ial)?|journalist|communications?\s+(?:manager|specialist|lead)|public\s+relations|pr\s+manager|community\s+manager|brand\s+(?:manager|designer|strategist)|graphic\s+designer|visual\s+merchandiser|illustrator|motion\s+designer|animator|video\s+editor|photographer|interior\s+designer|fashion\s+designer|textile\s+designer|jewelry\s+designer|furniture\s+designer|footwear\s+designer|apparel\s+designer|automotive\s+designer|lighting\s+designer|print\s+designer|3d\s+artist|hr\b|hrbp|human\s+resources?|people\s+(?:ops|operations|partner|manager)|recruit\w*|talent\s+(?:acquisition|partner|specialist|sourcer|manager)|sourcer|compensation\s+and\s+benefits|payroll\s+(?:specialist|manager|clerk|coordinator)|finance(?:\s+(?:manager|director|analyst|lead|partner|bp|controller))?|financial\s+(?:analyst|planner|advisor|controller|manager)|accountant|accounting\s+(?:manager|clerk|specialist|associate)|bookkeep\w*|auditor|tax\s+(?:manager|analyst|specialist|associate)|treasury\s+(?:analyst|manager)|fp&a|controller|credit\s+analyst|underwriter|actuary|claims\s+(?:adjuster|specialist|handler|manager)|loan\s+officer|mortgage\s+(?:broker|officer|underwriter)|real\s+estate\s+(?:agent|broker|analyst|manager)|realtor|property\s+manager|leasing\s+(?:agent|manager|consultant)|legal\s+(?:counsel|advisor|analyst|assistant|ops|operations|manager|director|intern)|general\s+counsel|attorney|lawyer|paralegal|compliance\s+(?:officer|manager|analyst|specialist)|contracts?\s+(?:manager|specialist|administrator)|nurse|nursing|physician|doctor|surgeon|dentist|pharmacist|therapist|psychologist|radiologist|paramedic|caregiver|medical\s+assistant|lab\s+(?:technician|assistant)|clinical|housekeep\w*|janitor|cleaner|custodian|driver|courier|delivery|truck\s+driver|chauffeur|warehouse|forklift|picker|packer|storekeeper|inventory\s+clerk|cashier|barista|waiter|waitress|chef|cook|bartender|concierge|front\s+desk|hotel\s+manager|receptionist|secretary|executive\s+assistant|admin(?:istrative)?\s+assistant|office\s+(?:manager|assistant|administrator|coordinator)|clerk|data\s+entry|data\s+label\w*|data\s+annotat\w*|annotator|transcriber|transcription|call\s+cent(?:er|re)|telecaller|telesales|procurement|buyer|purchasing|supply\s+chain|logistics\s+(?:coordinator|manager|specialist|analyst)|freight\s+broker|merchandiser|store\s+manager|retail\s+associate|teacher|tutor|instructor|lecturer|professor|mentor|coach|training\s+specialist|translator|interpreter|event\s+(?:manager|planner|coordinator)|travel\s+agent|security\s+guard|physical\s+security|tailor|carpenter|plumber|mason|operations\s+(?:manager|coordinator|specialist|associate|analyst|director)|project\s+manager|program\s+manager|product\s+manager|product\s+owner|scrum\s+master|agile\s+coach|business\s+analyst|strategy\s+(?:manager|analyst|director)|chief\s+of\s+staff|management\s+consultant)\b/i;

/** Off-field discipline modifiers that cancel otherwise-technical words like "Robotics" or "Design". */
const PHYSICAL_DISCIPLINE_RE =
  /\b(?:mechanical|mech|civil|structural|hvac|mep|plumbing|piping|thermal|chemical|petroleum|aerospace\s+structures?|metallurg\w*|materials?|packaging|tooling|mold(?:ing)?|sheet\s+metal|plastics?|enclosure|chassis|pcb\s+layout|hardware\s+enclosure|furniture|footwear|apparel|fashion|textile|jewelry|interior|landscape|lighting|ceramic|industrial\s+design|cad|solidworks|autocad|catia|creo|revit|bim|power\s+systems?|high\s+voltage|substation|switchgear|electrical\s+power|electrical\s+design|manufacturing|assembly\s+line|physical\s+product)\b/i;

const SOFTWARE_QUALIFIER_RE =
  /\b(?:software|firmware|embedded|rtos|freertos|zephyr|mcu|microcontroller|ros\s*2?|slam|lidar|perception|autonomy|autonomous\s+software|navigation\s+stack|motion\s+planning|path\s+planning|computer\s+vision|control\s+software|c\+\+|python|rust|linux|bsp|device\s+driver)\b/i;

const DIGITAL_DESIGN_RE =
  /\b(?:ui-ux|ux-ui|\bui\b|\bux\b|user\s+interface|user\s+experience|digital\s+product|web\s+design|mobile\s+app\s+design|app\s+design|design\s+systems?|interaction\s+design|figma|saas|software)\b/i;

/**
 * Shared role noun at the end of a title (e.g. "Software & Mechanical Engineer"
 * lets segment "Software" inherit "Engineer").
 */
const SHARED_ENGINEER_HEAD_RE = /\b(?:engineers?|developers?|programmers?|architects?)\s*$/i;

const INHERITABLE_DISCIPLINE_RE =
  /^(?:senior|sr\.?|junior|jr\.?|staff|principal|lead|associate|founding)?\s*(?:software|web|full[- ]?stack|front[- ]?end|back[- ]?end|mobile|ios|android|flutter|react[- ]?native|react|next\.?js|node\.?js|typescript|javascript|python|golang|go|rust|java|dotnet|\.net|php|ruby|rails|api|platform|ai|ai-ml|ml-ai|ml|machine\s+learning|deep\s+learning|genai|llm|nlp|computer\s+vision|mlops|aiops|data|analytics|database|cloud|devops|sre|infrastructure|security|appsec|devsecops|qa\s+automation|test\s+automation|iot|iiot|embedded|firmware|rtos|embedded\s+linux|embedded\s+software|embedded\s+systems?|robotics|robotics\s+software|autonomy|perception|slam|ros\s*2?)$/i;

/**
 * Generic software-style engineer heads whose specialty lives in parentheses,
 * after a dash/comma/pipe/colon, or in the post body (e.g.
 * "Sr. Staff Engineer (Backend)", "Staff Engineer - Business Spend",
 * "Forward Deployed Engineer (All Levels)", "Member of Technical Staff").
 * Discipline-specific titles like "Calibration Engineer" or
 * "Electrical Engineer - Data Centers" intentionally do NOT match.
 */
const GENERIC_ENGINEER_TITLE_RE =
  /^(?:(?:sr\.?|senior|jr\.?|junior|staff|principal|distinguished|fellow|lead|associate|founding|chief|executive|consulting|advisory|entry[- ]?level|mid[- ]?level|early[- ]?career|new\s+grad|graduate|intern|forward[- ]?deployed|l[1-9]|ic[1-9]|e[1-9])\s+)*(?:(?:forward[- ]?deployed\s+)?engineers?(?:\s+(?:i{1,3}|iv|v|[1-6]|l[1-9]|ic[1-9]|e[1-9]))?|developers?(?:\s+(?:i{1,3}|iv|v|[1-6]|l[1-9]|ic[1-9]|e[1-9]))?|(?:member\s+of\s+(?:the\s+)?technical\s+staff|mts))$/i;

/** Core software/web/mobile stack tokens for tech-stack-only titles (requires 2+ distinct hits). */
const CORE_DEV_STACK_RE =
  /\b(?:react(?:js)?|next\.?js|vue(?:js)?|angular|svelte|redux|node\.?js|nodejs|express(?:\.?js)?|nest\.?js|typescript|javascript|python|django|flask|fastapi|golang|rust|java|spring(?:\s+boot)?|kotlin|swift(?:ui)?|flutter|react[- ]?native|php|laravel|ruby(?:\s+on\s+rails)?|graphql|postgres(?:ql)?|mongodb)\b/gi;

/**
 * Software/service signals recognized inside parentheses or title suffixes of
 * generic engineer titles (when the title contains no off-field discipline).
 */
const SERVICE_TITLE_SIGNAL_RULES: Array<[ServiceArea, RegExp]> = [
  [
    "Robotics Software",
    /\b(?:ros\s*2?|slam|lidar|moveit|gazebo|navigation\s+stack|motion\s+planning|path\s+planning|autonom(?:y|ous)|perception|robotics?\s+software)\b/i,
  ],
  [
    "Embedded / Firmware",
    /\b(?:embedded|firmware|rtos|freertos|zephyr|stm32|esp32|nrf52|cortex-m|microcontroller|mcu|bare[- ]metal|bootloader|bsp|device\s+driver|linux\s+kernel|kernel|yocto|embedded\s+linux)\b/i,
  ],
  [
    "IoT",
    /\b(?:i?iot|internet\s+of\s+things|connected\s+devices?|edge\s+gateway|mqtt|lorawan|zigbee|ble)\b/i,
  ],
  [
    "AI Engineering",
    /\b(?:ai-ml|ml-ai|ai|ml|machine\s+learning|deep\s+learning|genai|gen\s+ai|generative\s+ai|llms?|agentic|ai\s+agents?|applied\s+ai|conversational\s+ai|voice\s+ai|nlp|computer\s+vision|mlops|aiops|rag|reinforcement\s+learning|data\s+science)\b/i,
  ],
  [
    "Cloud / DevOps",
    /\b(?:cloud|devops|devsecops|site\s+reliability|sre|infra(?:structure)?|kubernetes|k8s|terraform|aws|gcp|google\s+cloud|azure|ci-cd|observability|distributed\s+systems?|production\s+engineering|release\s+engineering|appsec|cloud\s+security|cyber\s*security|infosec|security|linux|platform|systems?\s+reliability|containers?|docker|networking|service\s+mesh)\b/i,
  ],
  [
    "UI/UX",
    /\b(?:ui-ux|ux-ui|ui|ux|user\s+interface|user\s+experience|interaction\s+design|design\s+systems?|figma|accessibility|wcag)\b/i,
  ],
  [
    "Software / Web / Mobile",
    /(?:\b(?:software|web|full[- ]?stack|fullstack|front[- ]?end|frontend|back[- ]?end|backend|mobile|ios|android|flutter|react[- ]?native|react|next\.?js|vue(?:\.?js)?|angular|svelte|node\.?js|node|typescript|javascript|python|django|flask|fastapi|golang|rust|java|spring(?:\s+boot)?|kotlin|swift|swiftui|php|laravel|symfony|ruby|rails|scala|elixir|phoenix|graphql|rest(?:ful)?\s+apis?|apis?|grpc|sdk|microservices?|distributed\s+systems?|postgres(?:ql)?|mysql|mongodb|redis|kafka|sql|nosql|databases?|data\s+(?:platform|infra(?:structure)?|pipelines?|engineering|systems?|warehouse|lakehouse|streaming)|saas|qa\s+automation|test\s+automation|sdet|playwright|cypress|selenium|web3|blockchain|solidity|compiler|graphics|game|electron|developer\s+(?:experience|tools|tooling|platform)|devex|swe|c-cpp)\b|(?:^|[\s,/(])(?:c\+\+|c#|\.net|dotnet)(?=$|[\s,/);:\]])|(?:^|[\s,/(])(?:data|go)(?=\s*(?:$|[,/);:\]]))|\bgo\s+(?:services?|backend|microservices?|apis?)\b)/i,
  ],
];

/* ─────────────────────────────── service area rules ─────────────────────────────── */

interface ServiceRoleRule {
  service: ServiceArea;
  /** Must match a role segment (not just a domain buzzword). */
  roleRe: RegExp;
  /** Strong technical signals usable in body fallback (only for generic titles). */
  bodyRe: RegExp;
}

const SERVICE_RULES: ServiceRoleRule[] = [
  {
    service: "Robotics Software",
    roleRe:
      /\b(?:robotics?\s+(?:software|systems?|perception|navigation|autonomy|controls?\s+software|ai|ml|platform|simulation|firmware)?\s*(?:engineers?|developers?|architects?|leads?|programmers?|scientists?)|ros\s*2?\s*(?:engineers?|developers?)|slam\s*(?:engineers?|developers?)|motion\s+planning\s*(?:engineers?|developers?)|path\s+planning\s*(?:engineers?|developers?)|autonom(?:y|ous)\s+(?:systems?\s+|vehicle\s+|robot(?:ics?)?\s+|navigation\s+|driving\s+)?(?:software\s+)?(?:engineers?|developers?|architects?)|perception\s+(?:software\s+)?(?:engineers?|developers?)|navigation\s+(?:stack\s+)?(?:engineers?|developers?)|robot\s+(?:software|control|navigation|autonomy)\s*(?:engineers?|developers?))\b/i,
    bodyRe:
      /\b(?:ros\s*2?|slam|lidar|moveit|gazebo|navigation\s+stack|motion\s+planning|path\s+planning|robotics?\s+software|autonomous\s+mobile\s+robot|amr|cobot|robot\s+operating\s+system|sensor\s+fusion)\b/i,
  },
  {
    service: "Embedded / Firmware",
    roleRe:
      /\b(?:embedded(?:\s+(?:software|systems?|linux|c|c\+\+|rust|android|platform|control|device|security|ai|ml|hardware\s*&\s*firmware))?\s*(?:engineers?|developers?|architects?|programmers?|leads?|specialists?)|firmware(?:\s+(?:software|systems?|security|test|validation))?\s*(?:engineers?|developers?|architects?|programmers?|leads?|specialists?)|rtos\s*(?:engineers?|developers?)|freertos\s*(?:engineers?|developers?)|zephyr\s*(?:engineers?|developers?)|bsp\s*(?:engineers?|developers?)|bootloader\s*(?:engineers?|developers?)|device\s+driver\s*(?:engineers?|developers?)|linux\s+kernel\s*(?:engineers?|developers?)|kernel\s+(?:engineers?|developers?)|mcu\s*(?:engineers?|developers?)|microcontroller\s*(?:engineers?|developers?)|fpga\s+(?:firmware|software)\s*(?:engineers?|developers?)|edge\s+(?:software|firmware)\s*(?:engineers?|developers?))\b/i,
    bodyRe:
      /\b(?:firmware|freertos|zephyr|rtos|stm32|esp32|nrf52|cortex-m|arm\s+cortex|microcontroller|mcu|bare[- ]metal|bootloader|bsp|device\s+driver|embedded\s+linux|yocto|embedded\s+c|i2c|spi|uart|can\s*bus|jtag)\b/i,
  },
  {
    service: "IoT",
    roleRe:
      /\b(?:i?iot(?:\s+(?:software|cloud|platform|backend|embedded|firmware|edge|systems?|solutions?))?\s*(?:engineers?|developers?|architects?|programmers?|leads?)|connected\s+devices?\s*(?:software\s+)?(?:engineers?|developers?|architects?)|edge\s+iot\s*(?:engineers?|developers?))\b/i,
    bodyRe:
      /\b(?:internet\s+of\s+things|iiot|mqtt|lorawan|lora\b|zigbee|ble\b|connected\s+devices?|edge\s+gateway|sensor\s+telemetry|device\s+fleet|ota\s+updates?|aws\s+iot|azure\s+iot)\b/i,
  },
  {
    service: "AI Engineering",
    roleRe:
      /\b(?:ai|ai-ml|ml-ai|ml|machine\s+learning|deep\s+learning|genai|gen\s+ai|generative\s+ai|llm|agentic|applied\s+ai|conversational\s+ai|voice\s+ai|nlp|natural\s+language|computer\s+vision|cv|reinforcement\s+learning|mlops|aiops|edge\s+ai|rag|ai\s+agents?|ai\s+platform|ai\s+systems?|ai\s+workflow|ai\s+automation|ai[- ]driven)\s*(?:(?:software|development)\s+)?(?:engineers?|developers?|architects?|researchers?|leads?|programmers?|builders?|research\s+engineers?)\b|\bai\s+automation\s+specialists?\b|\b(?:machine\s+learning|applied|ai|ml|llm|genai|nlp|computer\s+vision)\s+research\s+scientists?\b|\bdata\s+scientists?\b|\bprompt\s+engineers?\b/i,
    bodyRe:
      /\b(?:llms?|large\s+language\s+models?|rag\b|retrieval[- ]augmented|langchain|llamaindex|openai|anthropic|claude|pytorch|tensorflow|scikit-learn|hugging\s*face|transformers|fine[- ]tuning|vector\s+(?:db|database)|embeddings|ai\s+agents?|agentic|genai|gen\s+ai|generative\s+ai|applied\s+ai|computer\s+vision|nlp\b|machine\s+learning|deep\s+learning|mlops)\b/i,
  },
  {
    service: "Cloud / DevOps",
    roleRe:
      /\b(?:cloud(?:\s+(?:platform|infrastructure|systems?|security|native|automation|data|network|migration|ops))?|devops|devsecops|site\s+reliability|sre|platform\s+(?:infrastructure\s+)?|infrastructure|kubernetes|k8s|terraform|aws|gcp|azure|ci-cd|release|build(?:\s+and\s+release)?|systems?\s+reliability|observability|production\s+(?:reliability\s+)?|appsec|application\s+security|cloud\s+security|cyber\s*security|infosec|security|mlops|network\s+(?:software|automation)|linux\s+(?:systems?|platform)|distributed\s+systems?)\s*(?:engineers?|developers?|architects?|leads?|administrators?)\b|\b(?:devops|sre|sysadmin|system(?:s)?\s+administrator|linux\s+administrator|cloud\s+administrator)\b/i,
    bodyRe:
      /\b(?:kubernetes|k8s|terraform|docker|containers?|aws|gcp|google\s+cloud|azure|ci-cd|github\s+actions|gitlab\s+ci|argocd|helm|ansible|pulumi|prometheus|grafana|datadog|opentelemetry|observability|distributed\s+systems?|cloud\s+infrastructure|ecs|eks|gke|serverless|infrastructure\s+as\s+code|devops|sre|linux)\b/i,
  },
  {
    service: "UI/UX",
    roleRe:
      /\b(?:ui-ux|ux-ui|ui|ux|user\s+interface|user\s+experience|interaction|web|mobile(?:\s+app)?|app|digital\s+product|design\s+systems?|saas|visual\s+product|product\s+ux|ux\s+ui)\s+(?:designers?|architects?|engineers?|leads?)\b|\bproduct\s+designers?\b|\bux\s+researchers?\b|\bui\s+developers?\b/i,
    bodyRe:
      /\b(?:figma|wireframes?|prototyp(?:e|ing)|design\s+system|user\s+research|usability\s+testing|user\s+flows?|interaction\s+design|ui-ux|ux-ui|accessibility|wcag|storybook|sketch)\b/i,
  },
  {
    service: "Software / Web / Mobile",
    roleRe:
      /(?:\b(?:software|web|full[- ]?stack|fullstack|front[- ]?end|frontend|back[- ]?end|backend|mobile|ios|android|flutter|react[- ]?native|react|next\.?js|vue(?:\.?js)?|angular|svelte|node\.?js|node|typescript|javascript|python|django|flask|fastapi|golang|go|rust|java|spring|kotlin|swift|swiftui|php|laravel|symfony|ruby|rails|scala|elixir|phoenix|api|graphql|saas|product|application|app|systems?\s+software|software\s+systems?|distributed\s+systems?|database|sql|postgres(?:ql)?|data|analytics|etl|qa\s+automation|test\s+automation|automation\s+(?:qa|test|software)|sdet|quality\s+assurance\s+automation|web3|blockchain|smart\s+contract|solidity|compiler|graphics|game|xr|ar|vr|unity|unreal|desktop|electron|wordpress|shopify|webflow|salesforce|sap|odoo|erp|crm|integration|solutions?\s+software|enterprise\s+software|technical\s+software|principal\s+software|staff\s+software|founding\s+software|lead\s+software|senior\s+software|founding|software\s+development|sw|swe)\s*(?:engineers?|developers?|programmers?|architects?|leads?|builders?)\b|(?:^|[\s,/(])(?:c\+\+|c#|\.net|dotnet)\s+(?:engineers?|developers?|programmers?|architects?|leads?)\b|\b(?:software\s+(?:engineering|development)\s+(?:manager|director|lead)|engineering\s+manager|vp\s+(?:of\s+)?engineering|cto|chief\s+technology\s+officer|tech\s+lead|technical\s+lead|swe|sdet|web\s+dev(?:eloper)?|mobile\s+dev(?:eloper)?|full[- ]?stack\s+dev(?:eloper)?|front[- ]?end\s+dev(?:eloper)?|back[- ]?end\s+dev(?:eloper)?|coder|programmer|dba|database\s+administrator|qa\s+engineer|test\s+engineer)\b)/i,
    bodyRe:
      /\b(?:react|next\.?js|vue|angular|svelte|typescript|javascript|node\.?js|express|nest\.?js|python|django|fastapi|flask|golang|rust|java|spring\s+boot|kotlin|swift|swiftui|flutter|react\s+native|ios|android|php|laravel|ruby(?:\s+on\s+rails)?|scala|elixir|dotnet|graphql|rest(?:ful)?\s+apis?|apis?|grpc|sdk|kafka|sql|nosql|postgres(?:ql)?|mysql|mongodb|redis|data\s+pipelines?|web\s+app(?:lication)?s?|mobile\s+app(?:lication)?s?|saas|back[- ]?end|front[- ]?end|full[- ]?stack|microservices?|distributed\s+systems?|codebase|software\s+(?:development|engineering|architecture|systems?|platform|applications?|integrations?)|production\s+(?:systems?|services?|code|apis?|software))\b/i,
  },
];

/* ─────────────────────────────── industry rules ─────────────────────────────── */

const INDUSTRY_RULES: Array<[KnownIndustry, RegExp]> = [
  [
    "Fintech",
    /\b(?:fintech|fin[- ]tech|financial\s+technolog(?:y|ies)|financial\s+services?|financial\s+platforms?|financial\s+products?|payments?\s+(?:platform|processing|infrastructure|rails|gateway|systems?|api|startup|company|network|engine|tech|solutions?|team|products?)|(?:digital|online|cross-border|b2b|realtime|real-time|mobile|instant)\s+payments?|neobank|digital\s+bank(?:ing)?|banking\s+(?:platform|software|app|infrastructure|core|api)|open\s+banking|lending\s+(?:platform|software|app|api)|credit\s+cards?|brokerage|trading\s+(?:platform|systems?|app|engine)|capital\s+markets|wealth\s*tech|wealth\s+management|personal\s+finance|investment\s+(?:platform|app)|treasury\s+(?:platform|software|management)|remittance|invoic(?:ing|e\s+automation|e\s+platform|e\s+software)|billing\s+(?:platform|software|infrastructure|engine)|expense\s+management|accounts?\s+(?:payable|receivable)|accounting\s+(?:platform|software)|crypto(?:currency)?|defi|stablecoin|fiat|clearinghouse|payroll\s+(?:platform|software|api|rails|infrastructure))\b/i,
  ],
  [
    "Insurance",
    /\b(?:insur[- ]?tech|insurance\s+(?:platform|software|tech|company|startup|carrier|carriers|broker|brokers|brokerage|marketplace|claims?|underwriting|policy|policies|products?|industry|api)|auto\s+insurance|home\s+insurance|commercial\s+insurance|property\s+and\s+casualty|p&c\s+insurance|reinsurance|underwrit(?:ing|ers?)|actuar(?:y|ial)|policy\s*(?:admin(?:istration)?|management|holders?)|claims?\s*(?:processing|management|automation|platform|handling|adjuster))\b/i,
  ],
  [
    "Legal",
    /\b(?:legal[- ]?tech|law[- ]?tech|law\s+firms?|legal\s+(?:software|platform|ops|operations|ai|workflow|services|documents?|contracts?|industry|teams?|tech|research|discovery|counsel\s+platform)|contract\s+(?:lifecycle|management|review|analysis|intelligence)|clm\b|e-?discovery|ediscovery|litigation|attorneys?|paralegals?|legal\s+case\s+management|regulatory\s+compliance\s+(?:platform|software))\b/i,
  ],
  [
    "Healthcare",
    /\b(?:health[- ]?tech|healthcare|health\s+care|med[- ]?tech|medical\s+(?:software|platform|devices?|records?|imaging|ai|billing|clinic|clinics|practice|technology|data|startup|company)|digital\s+health|telehealth|telemedicine|ehr\b|emr\b|hl7\b|fhir\b|hipaa\b|hospitals?|clinics?|clinical\s+(?:trials?|data|software|workflow|ai|platform|care|operations|documentation)|patients?\s+(?:care|portal|records?|scheduling|data|engagement|experience|monitoring|app|platform)|patient-facing|diagnostics?\s+(?:platform|software|ai)|pharma(?:ceutical)?|biotech|genomics|mental\s+health\s+(?:platform|app|care|clinic|software)|dental\s+(?:software|platform|practice|clinic|dsos?)|care\s+delivery|health\s+records?)\b/i,
  ],
  [
    "EdTech",
    /\b(?:ed[- ]?tech|education(?:al)?\s*(?:tech(?:nology)?|platform|software|app|system|products?|company|startup|marketplace)|e-?learning|online\s+learning|lms\b|learning\s+(?:management(?:\s+system)?|platform|experience|app|tools?)|courses?\s+(?:platform|marketplace|creator)|tutoring\s+(?:platform|app|marketplace)|k-?12|higher\s+ed(?:ucation)?|classroom(?:s)?\s+(?:software|platform|tech|tools?)|curriculum|mooc|student\s+(?:portal|information\s+system|learning|engagement|platform)|university\s+(?:platform|software|portal)|edtech)\b/i,
  ],
  [
    "IoT",
    /\b(?:i?iot|internet\s+of\s+things|connected\s+devices?|smart\s+(?:home|devices?|buildings?|grid|city|cities|factory|meters?|sensors?|appliances?)|industrial\s+iot|sensor\s+(?:networks?|fleet|data|telemetry)|edge\s+devices?|telemetry\s+(?:platform|pipeline|data)|lorawan|zigbee|mqtt)\b/i,
  ],
  [
    "Hospitality",
    /\b(?:hospitality|hotels?|resorts?|hostels?|motels?|vacation\s+rentals?|short-?term\s+rentals?|restaurants?|food\s+service|catering|travel\s+(?:tech|booking|platform|software|marketplace|agency\s+software)|booking\s+engine|guest\s+(?:experience|management|portal|messaging)|concierge\s+(?:app|platform|software)|table\s+reservation|restaurant\s+(?:pos|software|platform|tech)|hotel\s+(?:pms|software|tech|booking|management)|property\s+management\s+system\s+for\s+hotels)\b/i,
  ],
  [
    "Real Estate",
    /\b(?:real[- ]?estate|prop[- ]?tech|property\s+(?:management(?:\s+(?:software|platform|system))?|tech|platform|software|listings?|marketplace|rentals?|analytics|data|investment)|commercial\s+property|residential\s+property|mortgages?|leases?\s+(?:management|platform|software)|leasing\s+(?:platform|software|automation|app)|landlords?|tenants?\s+(?:portal|screening|management|app|platform)|mls\b|realty|realtors?|housing\s+(?:platform|marketplace|tech)|short[- ]?term\s+property)\b/i,
  ],
  [
    "HRMS",
    /\b(?:hrms|hris|hcm\b|hr[- ]?tech|human\s+resources?\s+(?:software|platform|system|management|tech|information)|applicant\s+tracking(?:\s+system)?|ats\s+(?:platform|software)|workforce\s+management|employee\s+(?:management|directory|engagement|onboarding\s+(?:platform|software)|experience\s+platform|scheduling|time\s+tracking)|people\s+(?:platform|ops\s+software|management\s+software|analytics\s+platform)|time\s+and\s+attendance|leave\s+management|recruiting\s+(?:platform|software)|talent\s+management\s+(?:platform|software)|hr\s+and\s+payroll|payroll\s+and\s+hr)\b/i,
  ],
];

/* ─────────────────────────────── segment evaluation ─────────────────────────────── */

function splitRoleSegments(role: string): string[] {
  const normalized = normalizeCompoundTerms(role);
  return normalized
    .split(/\s*(?:,|;|\||\/|\+|&|\band\b)\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);
}

function splitDashSubSegments(segment: string): string[] {
  return segment
    .split(/\s+(?:—|–|-)\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isSegmentOffField(segment: string, fullRole: string): boolean {
  const s = segment.trim();
  if (!s) return false;

  // "Engineering Manager" / "VP of Engineering" with a physical discipline modifier is off-field.
  if (
    /\bengineering\s+(?:manager|director|lead)\b/i.test(s) &&
    PHYSICAL_DISCIPLINE_RE.test(s)
  ) {
    return true;
  }

  // "Product Designer" for physical goods/furniture/packaging is off-field.
  if (
    /\bproduct\s+designers?\b/i.test(s) &&
    PHYSICAL_DISCIPLINE_RE.test(fullRole) &&
    !DIGITAL_DESIGN_RE.test(fullRole)
  ) {
    return true;
  }

  // Explicit off-field role keyword (sales, marketing, mechanical, civil, HVAC, HR, finance, etc.).
  return OFF_FIELD_ROLE_RE.test(s);
}

function matchSegmentServices(segment: string, fullRole: string): ServiceArea[] {
  const s = segment.trim();
  if (!s) return [];

  const matched = new Set<ServiceArea>();

  // If the segment names a physical discipline (mechanical, HVAC, electrical-power, CAD, etc.)
  // without any software/firmware/ROS/autonomy qualifier, refuse robotics/hardware/product-design hits.
  const hasPhysical = PHYSICAL_DISCIPLINE_RE.test(s);
  const hasSwQualifier = SOFTWARE_QUALIFIER_RE.test(s);

  for (const rule of SERVICE_RULES) {
    if (!rule.roleRe.test(s)) continue;

    // Guard "Robotics Mechanical Engineer" / "Mechanical Engineer - Robotics".
    if (rule.service === "Robotics Software" && hasPhysical && !hasSwQualifier) continue;

    // Guard "Hardware Engineer - Embedded" vs pure "Product Designer (Physical / Furniture)".
    if (rule.service === "UI/UX") {
      if (/\bproduct\s+designers?\b/i.test(s) && PHYSICAL_DISCIPLINE_RE.test(fullRole) && !DIGITAL_DESIGN_RE.test(fullRole)) {
        continue;
      }
      // "Web Designer" / "UI Designer" should not trigger from "Graphic Designer" or "Industrial Designer".
      if (hasPhysical && !DIGITAL_DESIGN_RE.test(s)) continue;
    }

    // Guard "Electrical Engineer - IoT" / "Mechanical Engineer - IoT".
    if (rule.service === "IoT" && hasPhysical && !hasSwQualifier) continue;

    // Guard "Sales Engineer", "Support Engineer", "Field Engineer", "Solutions Engineer", etc.
    if (
      rule.service === "Software / Web / Mobile" &&
      /\b(?:sales|pre-?sales|solutions?|support|customer|field|mechanical|civil|structural|hvac|mep|electrical|power|chemical|process|petroleum|industrial|manufacturing|packaging|tooling|thermal|plumbing|piping|cad|hardware|analog|rf)\s+engineers?\b/i.test(s) &&
      !/\b(?:software|web|full[- ]?stack|front[- ]?end|back[- ]?end|mobile|ios|android|flutter|react|node|python|golang|rust|java|dotnet|\.net|php|ruby|rails|api|data|analytics|qa\s+automation|test\s+automation|sdet)\s+(?:engineers?|developers?)\b/i.test(s)
    ) {
      continue;
    }

    // Guard "Manufacturing Quality Engineer" / "Mechanical Test Engineer".
    if (
      rule.service === "Software / Web / Mobile" &&
      /\b(?:qa|test|quality)\s+engineers?\b/i.test(s) &&
      hasPhysical &&
      !hasSwQualifier
    ) {
      continue;
    }

    // Guard "Solutions Software" vs "Engineering Manager" with physical prefix.
    if (
      rule.service === "Software / Web / Mobile" &&
      /\bengineering\s+(?:manager|director|lead)\b/i.test(s) &&
      PHYSICAL_DISCIPLINE_RE.test(s) &&
      !hasSwQualifier
    ) {
      continue;
    }

    matched.add(rule.service);
  }

  return sortServices(matched);
}

/**
 * Classifies one job/project/lead over its role title (primary) and post text.
 * Deterministic and safe for both Node and browser environments.
 */
export function classifyRelevance(input: RelevanceInput): RelevanceResult {
  const role = cleanText(input.role);
  const body = stripIndustryBoilerplate(
    [cleanText(input.raw), cleanText(input.excerpt), cleanText(input.notes)].filter(Boolean).join("\n"),
  );
  const industrySurface = stripIndustryBoilerplate(
    [role, cleanText(input.company), cleanText(input.raw), cleanText(input.excerpt)].filter(Boolean).join("\n"),
  );

  // Detect industries regardless of relevance (industry alone never makes a post relevant).
  const industriesSet = new Set<KnownIndustry>();
  for (const [industry, pattern] of INDUSTRY_RULES) {
    if (pattern.test(industrySurface)) industriesSet.add(industry);
  }
  const industries = sortIndustries(industriesSet);

  const normalizedRole = normalizeCompoundTerms(role);
  const rawSegments = splitRoleSegments(role);
  const roleWithoutTrailingParen = normalizedRole.replace(/\s*\([^)]*\)\s*$/, "");
  const hasSharedEngineerHead = SHARED_ENGINEER_HEAD_RE.test(roleWithoutTrailingParen);

  const titleServices = new Set<ServiceArea>();
  let anyOffFieldSegment = false;

  for (const seg of rawSegments) {
    // Check explicit sub-roles separated by dashes (e.g. "Sales Manager - Senior Backend Engineer").
    const dashParts = splitDashSubSegments(seg);
    const hasDashSubRoles = dashParts.length > 1;

    if (hasDashSubRoles) {
      let segMatched = false;
      for (const part of dashParts) {
        const partServices = matchSegmentServices(part, normalizedRole);
        if (partServices.length > 0 && !isSegmentOffField(part, normalizedRole)) {
          for (const svc of partServices) titleServices.add(svc);
          segMatched = true;
        }
      }
      if (!segMatched) {
        // Check whole segment in case dash was a hyphenated title modifier (e.g. "Full-Stack Engineer - Remote").
        const wholeServices = matchSegmentServices(seg, normalizedRole);
        const headPart = dashParts[0] ?? seg;
        if (isSegmentOffField(headPart, normalizedRole)) {
          anyOffFieldSegment = true;
        } else if (wholeServices.length > 0) {
          for (const svc of wholeServices) titleServices.add(svc);
        } else if (isSegmentOffField(seg, normalizedRole)) {
          anyOffFieldSegment = true;
        }
      }
      continue;
    }

    const segOffField = isSegmentOffField(seg, normalizedRole);
    let segServices = matchSegmentServices(seg, normalizedRole);

    // Handle shared head noun across & / / / , — e.g. "Software & Mechanical Engineer".
    if (segServices.length === 0 && !segOffField && hasSharedEngineerHead && INHERITABLE_DISCIPLINE_RE.test(seg)) {
      segServices = matchSegmentServices(`${seg} engineer`, normalizedRole);
    }

    if (segServices.length > 0) {
      // Only trust service matches from a segment that isn't itself purely off-field
      // (unless it explicitly carries a valid non-off-field software/firmware/UI role match, which
      // matchSegmentServices already guards).
      if (segOffField && !hasSharedEngineerHead && /\b(?:mechanical|civil|structural|hvac|mep|sales|marketing|hr|finance|accountant|legal|counsel|nurse|support)\b/i.test(seg)) {
        // e.g. "Account Executive (AI)" or "Mechanical Engineer - Robotics"
        const hasExplicitSwRole =
          /\b(?:software|web|full[- ]?stack|front[- ]?end|back[- ]?end|mobile|ios|android|flutter|react[- ]?native|firmware|embedded|rtos|devops|sre|cloud|ui-ux|ux-ui|ml|ai|robotics\s+software)\s*(?:engineers?|developers?|programmers?|designers?|architects?)\b/i.test(seg);
        if (hasExplicitSwRole) {
          for (const svc of segServices) titleServices.add(svc);
        } else {
          anyOffFieldSegment = true;
        }
      } else {
        for (const svc of segServices) titleServices.add(svc);
      }
    } else if (segOffField) {
      anyOffFieldSegment = true;
    }
  }

  // Case 1: Role title matched at least one offered service area -> RELEVANT.
  // Also allow a title listing both relevant and off-field roles (e.g. "Software Engineer, Mechanical Engineer").
  if (titleServices.size > 0) {
    // Enrich with secondary service keywords explicitly named in the relevant title (e.g. "Software Engineer (AI/ML)").
    if (/\b(?:ai-ml|ml-ai|ai\s+agents?|llm|genai|machine\s+learning|computer\s+vision|nlp)\b/i.test(normalizedRole)) {
      titleServices.add("AI Engineering");
    }
    if (/\b(?:cloud|devops|kubernetes|k8s|terraform|sre)\b/i.test(normalizedRole)) {
      titleServices.add("Cloud / DevOps");
    }
    if (/\b(?:i?iot)\b/i.test(normalizedRole)) {
      titleServices.add("IoT");
    }
    if (/\b(?:embedded|firmware|rtos|freertos|zephyr|stm32|esp32)\b/i.test(normalizedRole)) {
      titleServices.add("Embedded / Firmware");
    }
    if (/\b(?:ui-ux|ux-ui)\b/i.test(normalizedRole)) {
      titleServices.add("UI/UX");
    }
    const services = sortServices(titleServices);
    return {
      relevant: true,
      services,
      industries,
      reason: `Matched role title: ${services.join(", ")}`,
    };
  }

  // Case 2: Role title is clearly off-field -> NOT relevant, regardless of body text or industries.
  if (anyOffFieldSegment) {
    return {
      relevant: false,
      services: [],
      industries,
      reason: `Off-field role title${role ? `: "${role}"` : ""}`,
    };
  }

  // Case 3: Generic/ambiguous title (e.g. "Sr. Staff Engineer (Backend)",
  // "Staff Engineer - Business Spend", "Forward Deployed Engineer (All Levels)",
  // "Senior Engineer", "Founding Member", blank role).
  // Industry keywords alone never make a post relevant.
  const roleForGeneric = normalizedRole.replace(/^\[[^\]]*\]\s*/, "");
  const genericHead = roleForGeneric
    .replace(/\s*(?:\(|:|,|;|\||\s+(?:—|–|-)\s+).*$/, "")
    .trim();
  const titleSuffix = roleForGeneric.slice(genericHead.length).trim();
  const hasPhysicalTitleOrBody =
    (PHYSICAL_DISCIPLINE_RE.test(normalizedRole) && !SOFTWARE_QUALIFIER_RE.test(normalizedRole)) ||
    (body.length > 0 && PHYSICAL_DISCIPLINE_RE.test(body) && !SOFTWARE_QUALIFIER_RE.test(body));

  if (!hasPhysicalTitleOrBody && !OFF_FIELD_ROLE_RE.test(normalizedRole)) {
    if (/\bfull[- ]?stack\s+(?:genai|gen\s+ai|generative\s+ai|ai|llm)\b/i.test(normalizedRole)) {
      const services = sortServices(new Set<ServiceArea>(["Software / Web / Mobile", "AI Engineering"]));
      return {
        relevant: true,
        services,
        industries,
        reason: `Matched role title: ${services.join(", ")}`,
      };
    }
    if (/\b(?:agentic\s+ai|ai\s+agents?)\s+(?:multiple|various|several)\s+roles?\b/i.test(normalizedRole)) {
      return {
        relevant: true,
        services: ["AI Engineering"],
        industries,
        reason: "Matched role title: AI Engineering",
      };
    }
    if (/\bassociate\s+forward[- ]?deployed\s+engineers?\b/i.test(normalizedRole)) {
      return {
        relevant: true,
        services: ["Software / Web / Mobile"],
        industries,
        reason: "Matched role title: Software / Web / Mobile",
      };
    }
    const stackMatches = new Set<string>();
    for (const m of normalizedRole.matchAll(CORE_DEV_STACK_RE)) {
      stackMatches.add(m[0].toLowerCase().replace(/\.?js$/i, ""));
    }
    if (stackMatches.size >= 2) {
      return {
        relevant: true,
        services: ["Software / Web / Mobile"],
        industries,
        reason: "Matched developer tech stack in title: Software / Web / Mobile",
      };
    }
  }

  const isGenericEngineer =
    genericHead.length > 0 &&
    GENERIC_ENGINEER_TITLE_RE.test(genericHead) &&
    !OFF_FIELD_ROLE_RE.test(normalizedRole) &&
    !(PHYSICAL_DISCIPLINE_RE.test(normalizedRole) && !SOFTWARE_QUALIFIER_RE.test(normalizedRole));

  // Case 3a: Generic engineer title with software signals in parentheses or title suffix.
  if (isGenericEngineer && titleSuffix.length > 0) {
    const qualifierServices = new Set<ServiceArea>();
    for (const [service, pattern] of SERVICE_TITLE_SIGNAL_RULES) {
      if (pattern.test(titleSuffix)) qualifierServices.add(service);
    }
    if (qualifierServices.size > 0) {
      const services = sortServices(qualifierServices);
      return {
        relevant: true,
        services,
        industries,
        reason: `Generic engineer title with software signal in title: ${services.join(", ")}`,
      };
    }
  }

  // Case 3b: Fall back to strong technical/service signals in the post text.
  if (body.length > 0) {
    const normalizedBody = normalizeCompoundTerms(body);
    const bodyMatched = new Set<ServiceArea>();
    let totalSignalHits = 0;

    for (const rule of SERVICE_RULES) {
      const globalRe = new RegExp(rule.bodyRe.source, "gi");
      const matches = new Set<string>();
      for (const m of normalizedBody.matchAll(globalRe)) {
        matches.add(m[0].toLowerCase());
        if (matches.size >= 3) break;
      }
      if (matches.size > 0) {
        totalSignalHits += matches.size;
        bodyMatched.add(rule.service);
      }
    }

    const explicitRoleInBody = SERVICE_RULES.some((rule) => rule.roleRe.test(normalizedBody));
    const physicalBody = PHYSICAL_DISCIPLINE_RE.test(normalizedBody);

    // Generic engineer titles (no off-field/physical discipline in title) accept a single
    // software signal in a non-physical body; other ambiguous titles still require 2+ distinct
    // signals or an explicit relevant role statement. If body mentions physical-engineering
    // terms with only 1 stray software mention, reject.
    const minHitsMet = isGenericEngineer
      ? totalSignalHits >= 1 || explicitRoleInBody
      : totalSignalHits >= 2 || explicitRoleInBody;

    if (bodyMatched.size > 0 && minHitsMet && !(physicalBody && totalSignalHits < 2 && !explicitRoleInBody)) {
      const services = sortServices(bodyMatched);
      return {
        relevant: true,
        services,
        industries,
        reason: `Generic title; matched post text: ${services.join(", ")}`,
      };
    }
  }

  return {
    relevant: false,
    services: [],
    industries,
    reason: role ? `No offered service match in "${role}"` : "No offered service match",
  };
}

/**
 * Returns the subset of `postIndustries` that appear in `companyIndustries`
 * (case-insensitive match, preserving canonical order without duplicates).
 */
export function matchCompanyIndustries(
  postIndustries: readonly string[],
  companyIndustries: readonly string[] | undefined,
): string[] {
  if (!companyIndustries || companyIndustries.length === 0 || postIndustries.length === 0) {
    return [];
  }
  const declared = new Set(companyIndustries.map((i) => i.trim().toLowerCase()).filter(Boolean));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ind of postIndustries) {
    const key = ind.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    if (declared.has(key)) {
      seen.add(key);
      out.push(ind);
    }
  }
  return out;
}

/** True when a company job/lead should show under the default "Matching our services" view. */
export function matchesCompanyServices(job: RelevanceAnnotated): boolean {
  // Own manual leads always show.
  if (job.kind === "lead") return true;
  return job.relevance?.relevant === true;
}

/** Filters company jobs for the "Matching our services" vs "All posts" toggle. */
export function filterCompanyJobs<T extends RelevanceAnnotated>(
  jobs: T[],
  mode: "matching" | "all",
): T[] {
  if (mode === "all") return jobs;
  return jobs.filter(matchesCompanyServices);
}

/** Ranks company jobs with industry matches first, then higher match score. */
export function rankCompanyJobs<T extends RelevanceAnnotated>(jobs: T[]): T[] {
  return [...jobs].sort((a, b) => {
    const indA = a.relevance?.companyIndustries?.length ?? 0;
    const indB = b.relevance?.companyIndustries?.length ?? 0;
    if ((indA > 0) !== (indB > 0)) return indB > 0 ? 1 : -1;
    if (indA !== indB) return indB - indA;
    const scoreA = a.fit?.score ?? -1;
    const scoreB = b.fit?.score ?? -1;
    return scoreB - scoreA;
  });
}
