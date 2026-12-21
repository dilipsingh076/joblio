import { promises as dns } from "node:dns";

/**
 * Is this an address mail can actually be delivered to?
 *
 * Two checks, cheapest first:
 *
 * 1. **Shape.** A real top-level domain. "me@mark.miller" and "product@kaushal.parikh" came out of
 *    Hacker News posts ("email me at mark.miller…", "our head of product at kaushal.parikh@…") and
 *    were sent to; ".miller" and ".parikh" are not domains anyone can receive mail on.
 * 2. **A mail server.** The domain publishes MX records (or, as RFC 5321 allows, an address).
 *    A typo'd or invented domain has neither, and a bounce costs sender reputation with Gmail.
 *
 * A DNS failure that says nothing (offline, timeout) is "unknown", never "bad": being offline must
 * not throw away good addresses.
 */

export type MailCheck = "ok" | "bad-shape" | "no-mail-server" | "unknown";

/** Generic TLDs seen on job posts, plus the common new ones. Any two-letter country code is accepted too. */
const GENERIC_TLDS = new Set(
  (
    "com net org edu gov mil int info biz name pro mobi app dev io ai co tech technology tools software " +
    "systems solutions services digital network cloud online site website space studio design agency " +
    "company inc ltd llc group global world team work works careers jobs email live life today xyz " +
    "health care healthcare clinic bio energy green earth eco finance financial capital money fund " +
    "ventures partners consulting law legal media news blog social games game fun run bot ml security " +
    "foundation academy school education university institute training engineering engineer build " +
    "codes code computer data analytics marketing shop store market sale city london nyc berlin paris " +
    "tokyo amsterdam africa asia eu lat one zone club events travel photo video music film art love " +
    "page link click host hosting domains garden house home properties realty estate insure insurance " +
    "auto cars bike fit fitness sport surf vip plus inc gmbh ventures labs lab science"
  ).split(/\s+/),
);

const SHAPE = /^[a-z0-9._%+-]+@([a-z0-9-]+\.)+([a-z]{2,24})$/i;

export function hasValidShape(address: string): boolean {
  const value = address.trim().toLowerCase();
  const match = value.match(SHAPE);
  if (!match) return false;
  const tld = match[2]!;
  if (value.includes("..") || value.startsWith(".") || value.split("@")[0]!.endsWith(".")) return false;
  return tld.length === 2 || GENERIC_TLDS.has(tld);
}

const cache = new Map<string, Promise<MailCheck>>();

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))]);
}

async function lookup(domain: string): Promise<MailCheck> {
  try {
    const mx = await withTimeout(dns.resolveMx(domain), 4000);
    if (mx.some((record) => record.exchange && record.exchange !== ".")) return "ok";
    return "no-mail-server";
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOTFOUND" || code === "ENODATA" || code === "NXDOMAIN") {
      // No MX: mail falls back to the domain's own address, if it has one.
      try {
        const a = await withTimeout(dns.resolve4(domain), 4000);
        return a.length ? "ok" : "no-mail-server";
      } catch (inner) {
        const innerCode = (inner as { code?: string }).code;
        return innerCode === "ENOTFOUND" || innerCode === "ENODATA" ? "no-mail-server" : "unknown";
      }
    }
    return "unknown";
  }
}

/** Shape, then DNS. Cached per domain for the life of the process. */
export async function checkAddress(address: string): Promise<MailCheck> {
  if (!hasValidShape(address)) return "bad-shape";
  const domain = address.trim().toLowerCase().split("@")[1]!;
  let pending = cache.get(domain);
  if (!pending) {
    pending = lookup(domain);
    cache.set(domain, pending);
  }
  // "Unknown" means offline or slow: ask again next time.
  void pending.then((result) => result === "unknown" && cache.delete(domain));
  return pending;
}

const settled = new Map<string, MailCheck>();

/**
 * Why an address is dead, as far as is known right now. Never waits: an unseen
 * domain is looked up in the background and reported from the next call.
 */
export function knownDead(address: string): string | undefined {
  if (!hasValidShape(address)) return describe("bad-shape");
  const domain = address.trim().toLowerCase().split("@")[1]!;
  const result = settled.get(domain);
  if (!result) void checkAddress(address).then((r) => r !== "unknown" && settled.set(domain, r));
  return result === "no-mail-server" ? describe(result) : undefined;
}

/** The first address that is not known to be undeliverable. */
export async function firstDeliverable(addresses: string[]): Promise<string | undefined> {
  for (const address of addresses) {
    const result = await checkAddress(address);
    if (result === "ok" || result === "unknown") return address;
  }
  return undefined;
}

export function describe(result: MailCheck): string {
  switch (result) {
    case "bad-shape":
      return "not a real email address";
    case "no-mail-server":
      return "the domain has no mail server, so it would bounce";
    case "unknown":
      return "could not be checked (offline?)";
    default:
      return "deliverable";
  }
}
