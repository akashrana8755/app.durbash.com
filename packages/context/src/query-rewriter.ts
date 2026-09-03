import { PROPERTY_REFERENCE_PATTERN_SOURCE } from "@durbash/shared";

import type {
  ContextKnownReference,
  ContextPlannerMessage,
  ContextQueryRewrite,
  ContextReferenceResolution,
} from "./types.js";

export const MAX_CONTEXT_QUERY_CHARACTERS = 8_192;
export const MAX_REWRITTEN_CONTEXT_QUERY_CHARACTERS = 512;
export const MAX_CONTEXT_REFERENCE_HISTORY_MESSAGES = 8;
export const MAX_CONTEXT_REFERENCE_MESSAGE_CHARACTERS = 2_048;
export const MAX_CONTEXT_REFERENCE_VALUE_CHARACTERS = 120;
export const MAX_CONTEXT_REFERENCE_RESOLUTIONS = 32;

const PROPERTY_REFERENCE_PATTERN = new RegExp(
  String.raw`\b${PROPERTY_REFERENCE_PATTERN_SOURCE}\b`,
  "gi",
);
const AMBIGUOUS_PROPERTY_PATTERN =
  /\b(?:that property|this property|the property|that one)\b/gi;
const AMBIGUOUS_CONTACT_PATTERN =
  /\b(?:that contact|that lead|the earlier lead)\b/gi;

export class ContextQueryRewriteFailure extends Error {
  readonly code: "INVALID_QUERY" | "INVALID_REFERENCE";

  constructor(code: ContextQueryRewriteFailure["code"], message: string) {
    super(message);
    this.name = "ContextQueryRewriteFailure";
    this.code = code;
  }
}

export interface RewriteContextQueryInput {
  readonly query: string;
  readonly recentConversation?: readonly ContextPlannerMessage[];
  readonly knownReferences?: readonly ContextKnownReference[];
}

export function rewriteContextQuery(
  input: RewriteContextQueryInput,
): ContextQueryRewrite {
  const originalQuery = normalizeQuery(input.query);
  const recent = (input.recentConversation ?? [])
    .map((message, index) => ({ message, index }))
    .sort(
      (left, right) =>
        (left.message.sequence ?? left.index) -
          (right.message.sequence ?? right.index) || left.index - right.index,
    )
    .slice(-MAX_CONTEXT_REFERENCE_HISTORY_MESSAGES)
    .map(({ message }) => message);
  const known = validateKnownReferences(input.knownReferences ?? []);
  const resolutions: ContextReferenceResolution[] = [];
  let rewrittenQuery = originalQuery;

  const explicitPropertyReferences = canonicalPropertyReferences(
    uniqueMatches(originalQuery, PROPERTY_REFERENCE_PATTERN),
  );
  for (const reference of explicitPropertyReferences) {
    resolutions.push({
      mention: reference,
      status: "EXPLICIT",
      reference,
      source: "QUERY",
    });
  }

  for (const reference of known) {
    for (const alias of reference.aliases ?? []) {
      if (!containsPhrase(rewrittenQuery, alias)) continue;
      rewrittenQuery = replacePhrase(rewrittenQuery, alias, reference.value);
      resolutions.push({
        mention: alias,
        status: "RESOLVED",
        reference: reference.value,
        source: "KNOWN_REFERENCE",
      });
    }
  }

  const property = selectReference(
    "PROPERTY",
    explicitPropertyReferences,
    known,
    recent,
  );
  rewrittenQuery = resolveAmbiguousMentions(
    rewrittenQuery,
    AMBIGUOUS_PROPERTY_PATTERN,
    property,
    resolutions,
  );
  const contact = selectReference("CONTACT", [], known, recent);
  rewrittenQuery = resolveAmbiguousMentions(
    rewrittenQuery,
    AMBIGUOUS_CONTACT_PATTERN,
    contact,
    resolutions,
  );

  const truncated =
    rewrittenQuery.length > MAX_REWRITTEN_CONTEXT_QUERY_CHARACTERS;
  if (truncated) {
    rewrittenQuery = rewrittenQuery
      .slice(0, MAX_REWRITTEN_CONTEXT_QUERY_CHARACTERS)
      .trimEnd();
  }

  const deduplicatedResolutions = deduplicateResolutions(resolutions);
  return {
    originalQuery,
    rewrittenQuery,
    resolutions: deduplicatedResolutions.slice(
      0,
      MAX_CONTEXT_REFERENCE_RESOLUTIONS,
    ),
    truncated,
    resolutionsTruncated:
      deduplicatedResolutions.length > MAX_CONTEXT_REFERENCE_RESOLUTIONS,
  };
}

function normalizeQuery(query: string): string {
  const normalized = query.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (
    normalized.length === 0 ||
    normalized.length > MAX_CONTEXT_QUERY_CHARACTERS
  ) {
    throw new ContextQueryRewriteFailure(
      "INVALID_QUERY",
      `Context queries must contain between 1 and ${MAX_CONTEXT_QUERY_CHARACTERS} characters`,
    );
  }
  return normalized;
}

function validateKnownReferences(
  references: readonly ContextKnownReference[],
): readonly ContextKnownReference[] {
  return references.map((reference) => {
    const value = reference.value.normalize("NFKC").trim();
    if (
      value.length === 0 ||
      value.length > MAX_CONTEXT_REFERENCE_VALUE_CHARACTERS
    ) {
      throw new ContextQueryRewriteFailure(
        "INVALID_REFERENCE",
        "Context references must be non-empty and bounded",
      );
    }
    const aliases = (reference.aliases ?? []).map((alias) => {
      const normalized = alias.normalize("NFKC").trim();
      if (
        normalized.length === 0 ||
        normalized.length > MAX_CONTEXT_REFERENCE_VALUE_CHARACTERS
      ) {
        throw new ContextQueryRewriteFailure(
          "INVALID_REFERENCE",
          "Context reference aliases must be non-empty and bounded",
        );
      }
      return normalized;
    });
    return { ...reference, value, aliases };
  });
}

type ReferenceChoice =
  | {
      readonly status: "RESOLVED";
      readonly value: string;
      readonly source: "QUERY" | "KNOWN_REFERENCE" | "RECENT_CONVERSATION";
    }
  | {
      readonly status: "AMBIGUOUS";
      readonly candidates: readonly string[];
      readonly source: "QUERY" | "KNOWN_REFERENCE" | "RECENT_CONVERSATION";
    }
  | { readonly status: "UNRESOLVED" };

function selectReference(
  kind: ContextKnownReference["kind"],
  explicit: readonly string[],
  known: readonly ContextKnownReference[],
  recent: readonly ContextPlannerMessage[],
): ReferenceChoice {
  if (explicit.length > 0) {
    return referenceChoice(explicit, "QUERY");
  }
  const knownReferences = [
    ...new Set(
      known.filter((value) => value.kind === kind).map((value) => value.value),
    ),
  ];
  if (knownReferences.length > 0) {
    return referenceChoice(knownReferences, "KNOWN_REFERENCE");
  }
  if (kind !== "PROPERTY") return { status: "UNRESOLVED" };

  for (const message of [...recent].reverse()) {
    const content = message.content.slice(
      0,
      MAX_CONTEXT_REFERENCE_MESSAGE_CHARACTERS,
    );
    const matches = canonicalPropertyReferences(
      uniqueMatches(content, PROPERTY_REFERENCE_PATTERN),
    );
    if (matches.length > 0) {
      return referenceChoice(matches, "RECENT_CONVERSATION");
    }
  }
  return { status: "UNRESOLVED" };
}

function canonicalPropertyReferences(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.toUpperCase()))];
}

function referenceChoice(
  candidates: readonly string[],
  source: "QUERY" | "KNOWN_REFERENCE" | "RECENT_CONVERSATION",
): ReferenceChoice {
  const unique = [...new Set(candidates)].sort();
  return unique.length === 1
    ? { status: "RESOLVED", value: unique[0]!, source }
    : { status: "AMBIGUOUS", candidates: unique, source };
}

function resolveAmbiguousMentions(
  query: string,
  pattern: RegExp,
  resolution: ReferenceChoice,
  output: ContextReferenceResolution[],
): string {
  return query.replace(pattern, (mention: string) => {
    if (resolution.status === "UNRESOLVED") {
      output.push({ mention, status: "UNRESOLVED" });
      return mention;
    }
    if (resolution.status === "AMBIGUOUS") {
      output.push({
        mention,
        status: "AMBIGUOUS",
        candidateReferences: resolution.candidates,
        source: resolution.source,
      });
      return mention;
    }
    output.push({
      mention,
      status: "RESOLVED",
      reference: resolution.value,
      source: resolution.source,
    });
    return resolution.value;
  });
}

function uniqueMatches(value: string, pattern: RegExp): readonly string[] {
  const flags = pattern.flags.includes("g")
    ? pattern.flags
    : `${pattern.flags}g`;
  const expression = new RegExp(pattern.source, flags);
  const matches = new Set<string>();
  for (
    let match = expression.exec(value);
    match !== null;
    match = expression.exec(value)
  ) {
    matches.add(match[0]);
    if (matches.size > MAX_CONTEXT_REFERENCE_RESOLUTIONS) break;
    if (match[0].length === 0) expression.lastIndex += 1;
  }
  return [...matches];
}

function containsPhrase(value: string, phrase: string): boolean {
  return new RegExp(`\\b${escapeRegularExpression(phrase)}\\b`, "iu").test(
    value,
  );
}

function replacePhrase(
  value: string,
  phrase: string,
  replacement: string,
): string {
  return value.replace(
    new RegExp(`\\b${escapeRegularExpression(phrase)}\\b`, "giu"),
    replacement,
  );
}

function escapeRegularExpression(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function deduplicateResolutions(
  resolutions: readonly ContextReferenceResolution[],
): readonly ContextReferenceResolution[] {
  const seen = new Set<string>();
  return resolutions.filter((resolution) => {
    const key = [
      resolution.mention.toLocaleLowerCase("en-US"),
      resolution.status,
      resolution.reference ?? "",
      resolution.source ?? "",
    ].join(":");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
