import { checkAddress, describe, firstDeliverable } from "./emailcheck.js";
import { extractEmails } from "./sources/hn.js";
import { DEFAULT_PROFILE_ID } from "./db.js";
import * as store from "./store.js";
import * as suppression from "./suppression.js";
import type { JobRecord } from "./types.js";

/**
 * Re-checks every stored contact address and repairs what an older parser got wrong.
 *
 * - An address that cannot receive mail is re-extracted from the listing text with the fixed
 *   parser; the post usually had the real one ("…product at kaushal.parikh@komodohealth.com").
 * - With nothing deliverable in the text, the address is removed and the job applies by link.
 * - An application already SENT to a bad address is marked bounced, because it never arrived.
 */

export interface EmailFix {
  id: string;
  company: string;
  status: string;
  from: string;
  to?: string;
  reason: string;
}

export async function fixEmails(apply: boolean): Promise<{ checked: number; fixes: EmailFix[] }> {
  const jobs = await store.load();
  const withEmail = jobs.filter((job) => job.contactEmail?.trim());
  const fixes: EmailFix[] = [];

  for (const job of withEmail) {
    const current = job.contactEmail!.trim().toLowerCase();
    const result = await checkAddress(current);
    if (result === "ok" || result === "unknown") continue;

    const candidates = extractEmails(job.raw ?? "", `${job.raw ?? ""}\n${job.notes ?? ""}`).filter((e) => e !== current);
    const replacement = await firstDeliverable(candidates);
    const fix: EmailFix = {
      id: job.id,
      company: job.company,
      status: job.status,
      from: current,
      ...(replacement ? { to: replacement } : {}),
      reason: describe(result),
    };
    fixes.push(fix);
    if (!apply) continue;

    const patch: Partial<JobRecord> = { contactEmail: replacement };
    if (job.status === "SENT") {
      // It went to an address nobody receives mail at. Say so on the job, and keep the history.
      patch.bouncedAt = new Date().toISOString();
      suppression.addBounced(current, patch.bouncedAt, DEFAULT_PROFILE_ID);
      patch.lastError =
        `Sent to ${current}, which ${describe(result)}; it never arrived.` +
        (replacement ? ` The listing names ${replacement}.` : job.applyUrl ? ` Apply via ${job.applyUrl}.` : "");
    }
    await store.update(job.id, patch);
  }
  return { checked: withEmail.length, fixes };
}
