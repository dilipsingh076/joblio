/**
 * Deterministic clean-up of generated letters.
 *
 * Some faults are not worth a retry, because a local model repeats them however
 * the prompt is worded and the fix needs no judgement:
 *
 *   - it emits "Subject: ..." as the first line of the *body* as well as in the
 *     subject field, so the recipient reads the subject twice;
 *   - it opens with "I am writing to express my interest in", which the prompt
 *     forbids in those words — negative instructions are the ones a 7B model
 *     drops first.
 *
 * These are text transforms with no effect on meaning, so they are applied after
 * generation rather than rejected. Anything that changes a *claim* belongs in
 * claims.ts and is rejected instead.
 */

/**
 * Phrases with an unambiguous plainer form.
 *
 * These were rejections at first, and every draft paid two regenerations for them
 * — 21.8s against a 6.4s floor. A substitution costs nothing and the letter says
 * the same thing in fewer words, which was the point.
 */
const EMPTY_PHRASES: Array<[RegExp, string]> = [
  [/\ba wealth of (?:experience|expertise|knowledge) in\b/gi, "experience in"],
  [/\ba wealth of (?:experience|expertise|knowledge)\b/gi, "relevant experience"],
  // Number is kept: "skills align with" must not become "skills suits".
  [/\baligns (?:(?:perfectly|seamlessly|extremely well|well|closely) )?with\b/gi, "suits"],
  [/\balign (?:(?:perfectly|seamlessly|extremely well|well|closely) )?with\b/gi, "suit"],
  [/\bis a perfect (?:fit|match) for\b/gi, "suits"],
  [/\bI am the ideal candidate for\b/gi, "I would like to be considered for"],
];

/** Openers to rewrite. Order matters: longest match first. */
const OPENERS: Array<[RegExp, string]> = [
  [/^I am writing to express my (?:keen |strong |sincere )?interest in\b/i, "I am applying for"],
  [/^I am writing to apply for\b/i, "I am applying for"],
  [/^I am writing to express my desire to (?:join|apply)\b/i, "I am applying"],
  [/^I would like to express my (?:keen |strong )?interest in\b/i, "I am applying for"],
  [/^I am reaching out to express my interest in\b/i, "I am applying for"],
];

export interface PolishResult {
  body: string;
  /** A subject found inside the body, usable when the field itself is empty. */
  straySubject?: string;
  /** What was changed, for the draft log. */
  changes: string[];
}

/** What the repairs need to know to fill in a greeting or a sign-off. */
export interface LetterShape {
  /** "Aisha Rahman", or "Hiring Team" when the listing gave no name. */
  greetingName: string;
  /** The candidate, for the sign-off. */
  senderName: string;
  /** True when the employer is actually known. */
  hasCompany: boolean;
  /** True when the listing described the job, so referring to a spec is fair. */
  hasListingDetails: boolean;
}

/**
 * Sentences asserting what the employer asked for, when the listing said nothing.
 *
 * 27 of 53 drafts did this. They are dropped rather than regenerated: the sentence
 * only ever claims a match against a spec that was never supplied, so removing it
 * costs the letter no information. Rejecting instead meant two retries on nearly
 * every draft — 19.1s against a 6.4s floor — for no gain in what the letter says.
 */
const ASSUMED_SPEC = [
  /\b(?:your|the) (?:requirement|requirements|job description|specification)\b/i,
  /\bthe [A-Za-z/ ]{0,24}responsibilities\b/i,
  /\byour (?:role )?needs\b/i,
  /\byou are (?:seeking|looking for)\b/i,
  /\brequirements (?:for|of) (?:this|the) (?:position|role)\b/i,
  /\bas (?:advertised|described)\b/i,
];

/**
 * Sentences that carry no information at all.
 *
 * Every one of these was in a majority of 53 audited drafts, and each says the
 * same nothing: 47 letters "aligned well", 22 "believed" their experience was
 * relevant, 21 were "confident". A sentence whose whole content is one of these
 * is dropped — the letter is shorter and says exactly as much. Anything carrying
 * a fact is left alone, which is why these are anchored to the start of a
 * sentence rather than matched anywhere in the text.
 *
 * They test a prefix, not the whole sentence: an earlier version used [^.]{0,140}
 * to reach the full stop, which any sentence mentioning "React.js" defeated. That
 * left "I am confident..." in 12 of 53 drafts.
 */
const FILLER_SENTENCE = [
  /^I believe (?:that )?my (?:background|experience|skills?|expertise)\b/i,
  /^I am confident\b/i,
  /^I (?:strongly )?believe (?:that )?I (?:would|will|can)\b/i,
  /^My (?:background|experience|expertise) (?:aligns|matches|fits|suits)\b/i,
  /^I am excited about (?:this|the) opportunity\b/i,
  /^I am (?:certain|sure) (?:that )?/i,

  /**
   * The self-assessed conclusion — a verdict on your own candidacy, offered instead
   * of evidence for it. A real letter earns that conclusion and leaves it to the
   * reader; every one of these sentences asserts it and adds nothing a recruiter
   * will believe.
   *
   * Repaired by dropping rather than by regenerating. writing.ts could reject the
   * draft and ask again, but a retry costs a full generation — 10 to 30 seconds
   * here — and the model reaches for these phrasings constantly, so this is the
   * difference between a fast draft and a slow one. Deleting the sentence is both
   * cheaper and certain.
   */
  /**
   * "My expertise in ... makes me an ideal fit for PostHog's team."
   *
   * The span between subject and verdict is "not a sentence end" rather than
   * `[^.!?]`, because this CV says React.js and Next.js: a plain negated class stops
   * dead at that full stop and the pattern never reaches "makes me". Third defect in
   * this codebase caused by that token, so the rule is now explicit — a full stop
   * followed by a word character is inside a name, not the end of a sentence.
   */
  /^(?:My|This|That|It|These)\b(?:[^.!?]|\.(?=\w)){0,160}?\bmakes? me (?:an?|the)\b/i,
  // "I would be a perfect fit", "I am an excellent candidate"
  /^I (?:am|would be|'d be)\s+(?:an?|the)\s+(?:ideal|perfect|excellent|outstanding|exceptional|great|strong|natural|good|valuable)\b/i,
  /^I am uniquely (?:qualified|positioned|suited|placed)\b/i,
  // "I am well suited to this role", with nothing behind it.
  /^I (?:am|feel) (?:very |well |ideally )?(?:suited|qualified) (?:to|for)\b/i,
];

/**
 * Splits into sentences while keeping their trailing punctuation.
 *
 * The terminator must be followed by whitespace or the end of the text. Splitting
 * on any full stop broke "React.js" in half, so dropping a sentence that
 * contained it left the orphan "js." behind in the letter — worse than the filler
 * that was removed.
 */
function sentences(paragraph: string): string[] {
  return paragraph.match(/[\s\S]*?[.!?]+["')\]]?(?=\s|$)|[\s\S]+$/g) ?? [paragraph];
}

function dropFiller(body: string, dropAssumedSpec: boolean): { body: string; dropped: number } {
  let dropped = 0;
  const paragraphs = body.split(/\n\s*\n/).map((paragraph) => {
    // Leave greeting and sign-off blocks alone: they are not prose.
    if (/^(?:Dear|Hello|Hi)\b/i.test(paragraph.trim())) return paragraph;
    if (/^(?:Best regards|Kind regards|Regards|Sincerely|Yours)/i.test(paragraph.trim())) {
      return paragraph;
    }
    const kept = sentences(paragraph).filter((sentence) => {
      const trimmed = sentence.trim();
      if (FILLER_SENTENCE.some((pattern) => pattern.test(trimmed))) {
        dropped++;
        return false;
      }
      if (dropAssumedSpec && ASSUMED_SPEC.some((pattern) => pattern.test(trimmed))) {
        dropped++;
        return false;
      }
      return true;
    });
    return kept.map((s) => s.trim()).filter(Boolean).join(" ");
  });
  return { body: paragraphs.filter((p) => p !== "").join("\n\n"), dropped };
}

export function polishEmailBody(body: string, shape?: LetterShape): PolishResult {
  const changes: string[] = [];
  let text = body.replace(/\r\n/g, "\n").trim();
  let straySubject: string | undefined;

  /**
   * Mail headers the model wrote into the body.
   *
   * Anchoring only to position 0 was not enough. Asked for a letter, the model
   * produced "Dear Hiring Team," then "To: hiring.team@posthog.com" then
   * "Subject: ..." on line three — and that To: address was invented outright for
   * a listing that publishes no address. It is never used for sending, but a
   * fabricated address sitting in a letter the user pastes into a form is not
   * something to leave in. Headers are looked for across the opening lines, not
   * just the first.
   */
  {
    const lines = text.split("\n");
    const kept: string[] = [];
    let removed = 0;
    for (const [index, line] of lines.entries()) {
      const trimmed = line.trim();
      const header = index < 8 ? trimmed.match(/^(subject|to|from|cc|bcc|date|re)\s*:\s*(.*)$/i) : null;
      const isTitleLine =
        index < 8 &&
        /^(?:#+\s*)?(?:(?:re:\s*)?(?:job\s+)?application(?:\s+for|\s+role)?|.+?\s+(?:role\s+application|application))\s*$/i.test(
          trimmed,
        ) &&
        !/^(?:dear|hello|hi|i am|i'm|my name)/i.test(trimmed);
      if (header) {
        if (/^subject$/i.test(header[1]!) && !straySubject) straySubject = header[2]!.trim();
        removed++;
        continue;
      }
      if (isTitleLine) {
        removed++;
        continue;
      }
      kept.push(line);
    }
    if (removed > 0) {
      text = kept.join("\n").replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n").trim();
      changes.push(`removed ${removed} mail header or title line(s) the model wrote into the body`);
    }
  }

  for (const [pattern, replacement] of OPENERS) {
    // Anchored to a line start so it only ever rewrites the opening sentence.
    const line = text.split("\n").findIndex((candidate) => pattern.test(candidate.trim()));
    if (line === -1) continue;
    const lines = text.split("\n");
    lines[line] = lines[line]!.replace(pattern, replacement);
    text = lines.join("\n");
    changes.push("rewrote a forbidden opener");
    break;
  }

  for (const [pattern, replacement] of EMPTY_PHRASES) {
    const plainer = text.replace(pattern, replacement);
    if (plainer !== text) {
      text = plainer;
      changes.push("replaced an empty phrase with a plainer one");
    }
  }

  // "over 7+ years" hedges twice. The CV says "7+"; either form alone is fine.
  const dehedged = text.replace(/\b(over|more than|around|about)\s+(\d{1,2})\+\s*years/gi, "$1 $2 years");
  if (dehedged !== text) {
    text = dehedged;
    changes.push("removed a doubled hedge (\"over 7+ years\")");
  }

  const filler = dropFiller(text, shape ? !shape.hasListingDetails : false);
  if (filler.dropped > 0) {
    text = filler.body;
    changes.push(`dropped ${filler.dropped} sentence(s) that said nothing`);
  }

  if (shape) {
    // 51 of 53 drafts wrote "at your company" for listings that named no company.
    // It is filler at best and slightly odd at worst.
    if (!shape.hasCompany) {
      const without = text
        .replace(/\s+at your (?:company|organisation|organization|firm)\b/gi, "")
        .replace(/\s+at your esteemed (?:company|organisation|organization)\b/gi, "");
      if (without !== text) {
        text = without;
        changes.push('removed "at your company" — the listing named no employer');
      }
    }

    // 9 of 53 had no greeting and 28 had no sign-off. Both are structural, so
    // adding them back is unambiguous.
    // One greeting. Stripping the model's fake header block can expose a second
    // salutation underneath it — "Dear Hiring Team," followed by "To whom it may
    // concern," — and prepending a third would compound it.
    const salutation = /^\s*(?:Dear\b[^\n]*|Hello\b[^\n]*|Hi\b[^\n]*|To whom it may concern[^\n]*)$/i;
    const lines = text.split("\n");
    const greetings = lines
      .map((line, index) => ({ line, index }))
      .filter(({ line, index }) => index < 6 && salutation.test(line));
    if (greetings.length > 1) {
      // Keep the first, drop the rest.
      const drop = new Set(greetings.slice(1).map((g) => g.index));
      text = lines.filter((_, index) => !drop.has(index)).join("\n")
        .replace(/\n{3,}/g, "\n\n").trim();
      changes.push(`removed ${drop.size} duplicate greeting(s)`);
    }
    if (greetings.length === 0) {
      text = `Dear ${shape.greetingName},\n\n${text}`;
      changes.push("added the missing greeting");
    }
    if (!/(?:Best regards|Kind regards|Regards|Sincerely|Yours)\b/i.test(text)) {
      // A name trailing the last sentence ("...my application, Dilip Singh.") is
      // the same fault wearing a disguise.
      const trailing = new RegExp(`,\\s*${shape.senderName}\\.?\\s*$`, "i");
      text = text.replace(trailing, ".");
      text = `${text.trimEnd()}\n\nBest regards,\n${shape.senderName}`;
      changes.push("added the missing sign-off");
    }
  }

  // Three or more blank lines happen when the model pads its paragraphs.
  const collapsed = text.replace(/\n{3,}/g, "\n\n");
  if (collapsed !== text) {
    text = collapsed;
    changes.push("collapsed padded blank lines");
  }

  return { body: text, straySubject, changes };
}

/**
 * The subject line, built rather than generated.
 *
 * 53 generated subjects produced six different shapes plus junk tails like
 * "- cv attached" and "- Relevant Projects", and one appended the candidate's own
 * employer to the job title. None of that variance helps: a recruiter scans for
 * the role, so the role leads and nothing else is in there. The model is no longer
 * asked for a subject at all.
 */
export function canonicalSubject(role: string, senderName: string): string {
  const cleanRole = role.replace(/\s+/g, " ").trim();
  return cleanRole === "" ? senderName : `${cleanRole} — ${senderName}`;
}

/** The same opener rewrite for a cover letter or chat message. */
export function polishText(text: string): string {
  return polishEmailBody(text).body;
}
