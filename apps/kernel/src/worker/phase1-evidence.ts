const DOUBLE_QUOTED_TEXT = /[\u201c"][\s\S]*?[\u201d"]/;
const SINGLE_QUOTED_TEXT = /\u2018[^\u2019]*\u2019|'[^'\n]{2,}'/;

const ASSERTION_PREFIX = String.raw`(?:(?:please\s+note|to\s+clarify|yes)\s*[,;:]?\s*)?`;
const SEVENTY_LAKH = String.raw`(?:\u20b9\s*|rs\.?\s*)?70\s*(?:lakh|lakhs|l)`;
const BUDGET_ASSERTION = String.raw`(?:my\s+budget\s+(?:(?:can|will)\s+)?(?:go(?:\s+up)?\s+to|stretch\s+to|is|will\s+be)\s*${SEVENTY_LAKH}|(?:i|we)\s+(?:(?:am|are)\s+willing\s+to|can|will)\s+(?:go(?:\s+up)?\s+to|stretch(?:\s+(?:my|our)\s+budget)?\s+to)\s*${SEVENTY_LAKH})`;
const METRO_CONDITION = String.raw`(?:if|when)\s+(?:it|the\s+(?:home|property|place))\s+(?:is\s+)?(?:very\s+)?(?:close|near)\s+to\s+(?:the\s+)?metro`;
const PROPERTY_REFERENCE = String.raw`(${PROPERTY_REFERENCE_PATTERN_SOURCE})`;
const SUNDAY_VIEWING_REQUEST = String.raw`can\s+we\s+view\s+${PROPERTY_REFERENCE}\s+this\s+sunday\?`;

const BUDGET_ONLY_MESSAGE = new RegExp(
  String.raw`^${ASSERTION_PREFIX}${BUDGET_ASSERTION}(?:\s+${METRO_CONDITION})?[.!]?$`,
  "i",
);
const BUDGET_AND_VIEWING_MESSAGE = new RegExp(
  String.raw`^${ASSERTION_PREFIX}${BUDGET_ASSERTION}(?:\s+${METRO_CONDITION})?[.!]\s*${SUNDAY_VIEWING_REQUEST}$`,
  "i",
);
const DIRECT_METRO_MESSAGE = new RegExp(
  String.raw`^${ASSERTION_PREFIX}(?:(?:i|we)\s+(?:want|prefer|need|would\s+like)\s+(?:a\s+)?(?:home|property|place)\s+(?:very\s+)?(?:close|near)\s+to\s+(?:the\s+)?metro|metro\s+proximity\s+(?:is\s+)?(?:important|essential|preferred|strong|a\s+priority|matters))[.!]?$`,
  "i",
);
const BUDGET_METRO_ONLY_MESSAGE = new RegExp(
  String.raw`^${ASSERTION_PREFIX}${BUDGET_ASSERTION}\s+${METRO_CONDITION}[.!]?$`,
  "i",
);
const METRO_AND_VIEWING_MESSAGE = new RegExp(
  String.raw`^${ASSERTION_PREFIX}${BUDGET_ASSERTION}\s+${METRO_CONDITION}[.!]\s*${SUNDAY_VIEWING_REQUEST}$`,
  "i",
);
const VIEWING_ONLY_MESSAGE = new RegExp(
  String.raw`^${ASSERTION_PREFIX}${SUNDAY_VIEWING_REQUEST}$`,
  "i",
);
const PREFERRED_CHANNEL_PATTERNS = Object.freeze({
  WHATSAPP: [
    /^(?:please\s+)?(?:do\s+not|don[’']t)\s+call\s+me[;,]?\s*(?:please\s+)?(?:use|message\s+me\s+(?:on|via))\s+whatsapp\s+instead[.!]?$/iu,
    /^(?:please\s+)?use\s+whatsapp(?:\s+instead\s+of\s+calling\s+me)?[.!]?$/iu,
    /^i\s+prefer\s+whatsapp(?:\s+messages?)?[.!]?$/iu,
  ],
  PHONE: [
    /^(?:please\s+)?call\s+me\s+instead\s+of\s+(?:using|messaging\s+me\s+(?:on|via))\s+whatsapp[.!]?$/iu,
    /^i\s+prefer\s+(?:phone\s+)?calls?[.!]?$/iu,
  ],
  EMAIL: [
    /^(?:please\s+)?(?:use|email\s+me\s+(?:on|via))\s+email[.!]?$/iu,
    /^i\s+prefer\s+email[.!]?$/iu,
  ],
  SMS: [
    /^(?:please\s+)?(?:use|send\s+me)\s+(?:sms|text\s+messages?)[.!]?$/iu,
    /^i\s+prefer\s+(?:sms|text\s+messages?)[.!]?$/iu,
  ],
} satisfies Readonly<Record<PreferredContactChannel, readonly RegExp[]>>);
const VAGUE_BUDGET_MESSAGE =
  /^(?:(?:my\s+)?budget\s+is\s+(?:flexible|negotiable)|i\s+can\s+stretch\s+(?:my\s+)?budget\s+(?:a\s+little|somewhat))[.!]?$/iu;

export type PreferredContactChannel = "PHONE" | "WHATSAPP" | "EMAIL" | "SMS";

/**
 * A deliberately narrow Phase 1 evidence gate. The entire unquoted message
 * must match a supported first-party affirmative grammar. This fail-closed
 * rule prevents a valid-looking clause followed by a correction, denial, or
 * unrelated instruction from authorizing a durable CRM mutation.
 */
export function hasExplicitSeventyLakhCommitment(text: string): boolean {
  const candidate = normalizedUnquotedText(text);
  return (
    BUDGET_ONLY_MESSAGE.test(candidate) ||
    BUDGET_AND_VIEWING_MESSAGE.test(candidate)
  );
}

/**
 * Separately proves a positive metro-proximity preference using the same
 * whole-message rule. A question, example, quotation, or corrected preference
 * is not durable evidence.
 */
export function hasExplicitMetroProximityPreference(text: string): boolean {
  const candidate = normalizedUnquotedText(text);
  return (
    DIRECT_METRO_MESSAGE.test(candidate) ||
    BUDGET_METRO_ONLY_MESSAGE.test(candidate) ||
    METRO_AND_VIEWING_MESSAGE.test(candidate)
  );
}

/**
 * Returns the single property bound by an explicit Sunday viewing request.
 * Messages with extra clauses or multiple references do not match and fail
 * closed before the read-only availability tool is exposed to the model.
 */
export function explicitSundayViewingReference(text: string): string | null {
  const candidate = normalizedUnquotedText(text);
  const directMatch = VIEWING_ONLY_MESSAGE.exec(candidate);
  if (directMatch?.[1] !== undefined) return directMatch[1].toUpperCase();
  const combinedMatch = BUDGET_AND_VIEWING_MESSAGE.exec(candidate);
  return combinedMatch?.[1]?.toUpperCase() ?? null;
}

/** Defense-in-depth tool-boundary check against model-supplied arguments. */
export function viewingCallMatchesAdmittedIntent(
  text: string,
  propertyReference: string,
  day: unknown,
): boolean {
  return (
    day === "SUNDAY" &&
    explicitSundayViewingReference(text) === propertyReference
  );
}

/**
 * Returns a channel only for a complete, direct first-party instruction. This
 * deliberately rejects quoted, hedged, compound, and question-shaped text so
 * post-turn extraction cannot turn examples into authoritative CRM state.
 */
export function explicitPreferredContactChannel(
  text: string,
): PreferredContactChannel | null {
  const candidate = normalizedUnquotedText(text);
  for (const channel of ["PHONE", "WHATSAPP", "EMAIL", "SMS"] as const) {
    if (
      PREFERRED_CHANNEL_PATTERNS[channel].some((pattern) =>
        pattern.test(candidate),
      )
    ) {
      return channel;
    }
  }
  return null;
}

/** Identifies a budget topic that must be traced but must not gain precision. */
export function isVagueBudgetStatement(text: string): boolean {
  return VAGUE_BUDGET_MESSAGE.test(normalizedUnquotedText(text));
}

function normalizedUnquotedText(text: string): string {
  if (DOUBLE_QUOTED_TEXT.test(text) || SINGLE_QUOTED_TEXT.test(text)) return "";
  return text.replace(/\s+/g, " ").trim();
}
import { PROPERTY_REFERENCE_PATTERN_SOURCE } from "@durbash/shared";
