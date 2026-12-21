import { checkAddress } from "../emailcheck.js";
import { fetchOpenings } from "./hn.js";
import {
  applyFilters,
  type FetchOptions,
  type JobSource,
  type SourceListing,
  type SourceResult,
} from "./types.js";

/**
 * The Hacker News importer, behind the shared source interface.
 *
 * A thin adapter rather than a rewrite: hn.ts already parses the thread and is
 * tested, so this only reshapes its output. It is kept separate from hn.ts so that
 * module stays about parsing the thread and knows nothing about the registry.
 *
 * The one source in the set that publishes contact addresses, which is why it is
 * the only one wired to automated sending.
 */
export const hnSource: JobSource = {
  key: "hn",
  label: "Hacker News hiring thread",
  description:
    "The monthly \"Who is hiring\" thread. The only free, global, keyless source that carries " +
    "contact addresses, so these are the ones that can be emailed rather than applied to by hand.",
  carriesEmail: true,
  // The thread is monthly and hn.ts refuses one older than 45 days.
  freshDays: 45,

  async fetch(options: FetchOptions): Promise<SourceResult> {
    const result = await fetchOpenings({
      // The registry applies the shared filters, so this asks for everything.
      emailOnly: false,
      remoteOnly: false,
    });

    const listings: SourceListing[] = result.openings
      .filter((opening) => opening.company && opening.role)
      .map((opening) => ({
        id: opening.id!,
        company: opening.company!,
        role: opening.role!,
        location: opening.location,
        remote: opening.remote,
        contactEmail: opening.contactEmail,
        applyUrl: opening.applyUrl,
        sourceKey: "hn",
        sourceName: "Hacker News",
        sourceUrl: opening.hnUrl,
        excerpt: opening.excerpt,
        postedAt: result.thread.createdAt,
      }));

    // An address whose domain has no mail server would only bounce. The listing stays; the address goes.
    let undeliverable = 0;
    await Promise.all(
      listings.map(async (listing) => {
        if (!listing.contactEmail) return;
        const check = await checkAddress(listing.contactEmail);
        if (check === "bad-shape" || check === "no-mail-server") {
          listing.contactEmail = undefined;
          undeliverable++;
        }
      }),
    );

    return {
      listings: applyFilters(listings, options),
      notes: [
        `${result.thread.title} — ${result.stats.posts} posts, ${result.stats.withEmail} with an address` +
          (undeliverable ? `, ${undeliverable} dropped as undeliverable` : ""),
      ],
    };
  },
};
