/**
 * Phone handling for numbers scraped out of a job list.
 *
 * Listings write numbers every possible way — "+971 50 123 4567", "050-1234567",
 * "00971501234567", "971 4 1234567". Everything is normalised to E.164 digits so
 * a wa.me link or an API call gets a form it will actually accept.
 */

/** Default country for local-format numbers (no +, leading 0). UAE by default. */
export const DEFAULT_COUNTRY_CODE = process.env.DEFAULT_COUNTRY_CODE ?? "971";

/**
 * Matches a plausible phone number in free text. Deliberately conservative: it
 * needs either a leading + / 00, or a leading 0, so it does not swallow years,
 * salary figures, or "3-5 years experience".
 */
const PHONE_IN_TEXT =
  /(?:\+|\b00)\d[\d\s().-]{7,17}\d|\b0\d[\d\s().-]{6,14}\d/g;

export interface NormalizedPhone {
  /** E.164 without the plus, e.g. 971501234567 — the form wa.me wants. */
  digits: string;
  /** Display/E.164 form with the plus, e.g. +971501234567. */
  e164: string;
  /**
   * Set when the number parsed but does not look right for the assumed country
   * — usually a foreign number written in local format. Still returned, because
   * it is probably a real number, but the caller should surface the doubt.
   */
  suspicious?: string;
}

/**
 * Valid national-number lengths per country code, for the local-format sanity
 * check. UAE: 9 digits for mobile (5XXXXXXXX), 8 for landline (4XXXXXXX).
 */
const NATIONAL_LENGTHS: Record<string, number[]> = { "971": [8, 9] };

/**
 * Normalises one candidate number, or returns undefined when it cannot be
 * trusted. Rejecting is the right default: a wrong number means messaging a
 * stranger who never advertised a job.
 */
export function normalizePhone(
  raw: string,
  countryCode: string = DEFAULT_COUNTRY_CODE,
): NormalizedPhone | undefined {
  if (!raw) return undefined;

  const trimmed = raw.trim();
  const hasPlus = trimmed.startsWith("+");
  let digits = trimmed.replace(/\D/g, "");
  if (!digits) return undefined;

  let assumedLocal = false;

  // 00-prefixed international dialling is equivalent to a leading +.
  if (!hasPlus && digits.startsWith("00")) {
    digits = digits.slice(2);
  } else if (!hasPlus) {
    if (digits.startsWith(countryCode)) {
      // already country-prefixed
    } else if (digits.startsWith("0")) {
      // Local trunk form: drop the 0, prepend the country code.
      digits = countryCode + digits.replace(/^0+/, "");
      assumedLocal = true;
    } else {
      // No +, no 0, no country code — too ambiguous to guess.
      return undefined;
    }
  }

  // E.164 allows at most 15 digits; a country code plus subscriber number is
  // never shorter than 8 in practice.
  if (digits.length < 8 || digits.length > 15) return undefined;

  // A local-format number that is the wrong length for the assumed country is
  // usually a foreign number someone wrote without its country code. Messaging
  // it would reach a stranger, so pass the doubt back to the caller.
  let suspicious: string | undefined;
  const expected = NATIONAL_LENGTHS[countryCode];
  if (assumedLocal && expected) {
    const nationalLength = digits.length - countryCode.length;
    if (!expected.includes(nationalLength)) {
      suspicious =
        `written in local format but ${nationalLength} digits long, which is not valid for +${countryCode} ` +
        `(expected ${expected.join(" or ")}) — it may be a foreign number missing its country code`;
    }
  }

  return { digits, e164: `+${digits}`, ...(suspicious ? { suspicious } : {}) };
}

/** Pulls the first trustworthy phone number out of a blob of text. */
export function findPhone(
  text: string,
  countryCode: string = DEFAULT_COUNTRY_CODE,
): NormalizedPhone | undefined {
  return findPhoneWithRaw(text, countryCode)?.phone;
}

/**
 * Like findPhone, but also returns the exact substring that produced it, so the
 * caller can remove that text (along with any "Whatsapp:" label in front of it).
 */
export function findPhoneWithRaw(
  text: string,
  countryCode: string = DEFAULT_COUNTRY_CODE,
): { raw: string; phone: NormalizedPhone } | undefined {
  for (const match of text.matchAll(PHONE_IN_TEXT)) {
    const phone = normalizePhone(match[0], countryCode);
    if (phone) return { raw: match[0], phone };
  }
  return undefined;
}

/** Removes phone-shaped substrings, so they don't end up in a company name. */
export function stripPhones(text: string): string {
  return text.replace(PHONE_IN_TEXT, " ");
}

/**
 * WhatsApp click-to-chat URL. Opens WhatsApp with the message pre-filled; the
 * person still presses send, which is what keeps this inside WhatsApp's rules
 * for contacting someone who has not messaged you first.
 */
export function whatsappLink(phone: string, message: string): string {
  const normalized = normalizePhone(phone);
  if (!normalized) throw new Error(`not a usable phone number: ${JSON.stringify(phone)}`);
  return `https://wa.me/${normalized.digits}?text=${encodeURIComponent(message)}`;
}
