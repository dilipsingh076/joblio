/**
 * What a job post asks of an applicant, beyond "send us your CV".
 *
 * A letter that ignores these is wasted: a required subject line gets it filtered,
 * a "apply on our form" post never reads it, and a location rule rejects it unread.
 * Plain patterns, so every warning can be traced to a sentence in the post.
 */

const RULES: Array<{ label: string; pattern: RegExp }> = [
  { label: "Subject line", pattern: /\b(?:e-?mail\s+subject|subject\s+line|subject\s+of\s+(?:the|your)\s+(?:e-?mail|message|application)|subject\s+(?:should|must|to\s+read))\b|\b(?:in\s+(?:the|your)\s+(?:e-?mail\s+)?|(?:with|use)\s+(?:the|a)\s+)subject\b(?!\s+(?:matter|areas?|experts?)\b)|\bsubject(?:\s+(?:of|as))?(?:\s*:|\s+["“'])/i },
  { label: "Apply through their form", pattern: /apply (?:on|at|via|through) (?:that|this|the|our) (?:page|form|link|site)|apply \([^)]*video[^)]*\)|\bvideo\b.{0,20}application/i },
  { label: "Asks you to include something", pattern: /\b(?:include|send us|tell us|email us with|plus one answer|links? to)\b.{0,80}\b(?:links?|salary|github|portfolio|sentences?|note|answer|write-?ups?|projects?|built)\b/i },
  { label: "No cover letter wanted", pattern: /\bno cover letters?\b/i },
  { label: "Location rule", pattern: /\b(?:only (?:US|U\.S\.|canad\w+|EU|europe\w*|UK)[\w ,&]{0,40}(?:considered|applicants|candidates)|(?:must|please) be (?:based|located) in|authori[sz]ed to work|no visa sponsorship|cannot sponsor|on-?site \d days|onsite only)/i },
  { label: "Language required", pattern: /\b(?:fluent|fluency in|business[- ]fluent|native)\s+(?:german|french|dutch|spanish|japanese)\b|\b(?:german|french|dutch)\s+(?:C1|C2|required)/i },
];

/** Each warning quotes the sentence that caused it. */
export function readRequirements(post: string): string[] {
  const sentences = post.replace(/\s+/g, " ").split(/(?<=[.!?])\s+|\s\|\s/);
  return RULES.flatMap(({ label, pattern }) => {
    const found = sentences.find((sentence) => pattern.test(sentence));
    return found ? [`${label}: “${found.trim().slice(0, 220)}”`] : [];
  });
}

/**
 * The subject line a post dictates, filled in. Undefined when it dictates none.
 *
 * Only two shapes are trusted: a quoted template with a slot for the name, and
 * "<word> in the subject". A post is a stranger's text, so anything looser would
 * let it choose what you send.
 */
export function requiredSubject(post: string, role: string, name: string): string | undefined {
  if (!name) return undefined;
  const flat = post.replace(/\s+/g, " ");
  const quoted = flat.match(/\bsubject(?: line)?(?: of| as|:)?\s*["“']([^"”']{3,90})["”']/i)?.[1];
  const slot = /[[<{(]\s*(?:your\s+)?(?:full\s+)?name\s*[\]>})]/i;
  if (quoted && slot.test(quoted)) return quoted.replace(slot, name);
  const word = flat.match(/\b(?:with|include|put|add)\s+["“']?([A-Z]{2,12})["”']?\s+in (?:the|your) (?:email )?subject/)?.[1];
  return word ? `${role} (${word}) — ${name}` : undefined;
}

/** Rules that mean a person should look before this one goes out. */
export const holdReasons = (post: string): string[] =>
  readRequirements(post).filter((line) => /^(?:Location rule|Language required|Apply through their form)/.test(line));
