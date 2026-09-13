/**
 * Detection of unfilled placeholders in generated text.
 *
 * Two shapes matter. `{{mustache}}` is an unsubstituted template variable.
 * The bracket form is the human-facing kind, and it is the one that actually
 * escaped: a letter reading "[your name — set profile/sender.json]" reached a
 * real inbox because only the mustache form was being checked. Models invent
 * the same shape unprompted — "[Company Name]" — so it is checked on generated
 * drafts too, not just templated ones.
 *
 * Kept in its own module so both the mail path and the drafting paths can use it
 * without dragging nodemailer into the draft code.
 */
/**
 * Three branches, because each catches what the others miss.
 *
 *   1. `{{mustache}}` — an unsubstituted template variable.
 *   2. A bracketed span naming one of the tell-tale keywords. This one has to
 *      allow punctuation, since the span that actually escaped to a real inbox
 *      was "[your name — set profile/sender.json]".
 *   3. Any other short bracketed span with no sentence punctuation in it.
 *      Application text has no legitimate use for one, and the keyword list on
 *      its own was too narrow — "[earliest start date]" names none of them and
 *      reached a draft.
 */
const PLACEHOLDER_RE = new RegExp(
  [
    "\\{\\{\\s*\\w+\\s*\\}\\}",
    "\\[[^\\]\\n]{0,90}?(?:your\\s|set\\s+profile|company\\s*name|insert\\s|TODO|FIXME|XXX|<[a-z ]+>)[^\\]\\n]{0,90}?\\]",
    "\\[[^\\]\\n.!?]{2,80}\\]",
  ].join("|"),
  "i",
);

/** Returns the first placeholder found, or undefined when the text is clean. */
export function findPlaceholder(...texts: Array<string | undefined>): string | undefined {
  for (const text of texts) {
    if (!text) continue;
    const hit = text.match(PLACEHOLDER_RE);
    if (hit) return hit[0];
  }
  return undefined;
}
