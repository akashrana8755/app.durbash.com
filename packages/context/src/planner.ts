import { PROPERTY_REFERENCE_PATTERN_SOURCE } from "@durbash/shared";

import { deriveContextPlanBudgets } from "./budgets.js";
import { rewriteContextQuery } from "./query-rewriter.js";
import {
  CONTEXT_CRM_FIELDS,
  CONTEXT_SOURCE_TYPES,
  type ContextCrmField,
  type ContextDegradation,
  type ContextPlan,
  type ContextPlannerInput,
  type ContextRationaleCode,
  type ContextRoutingReason,
  type ContextRoutingStatus,
  type ContextSourceRoute,
  type ContextSourceType,
} from "./types.js";

const ACKNOWLEDGEMENTS = new Set([
  "hi",
  "hello",
  "hey",
  "ok",
  "okay",
  "thanks",
  "thank you",
  "got it",
  "great",
  "sounds good",
  "yes",
  "no",
]);

const SIMPLE_CONTINUATIONS = new Set([
  "continue",
  "go on",
  "please continue",
  "tell me more",
]);

const ACTION_PATTERN =
  /\b(?:book|cancel|change|check|create|delete|schedule|send|set|update|write)\b|\bcan we\b|\bcould you\b/iu;
const QUESTION_PATTERN =
  /\?$|\b(?:how|what|when|where|which|who|why)\b|\b(?:can|could|do|does|is|are|will|would)\b/iu;
const BUSINESS_PATTERN =
  /\b(?:availability|budget|contact|customer|lead|location|metro|opportunity|policy|preference|price|property|stage|timeline|viewing)\b|\b[1-4]bhk\b/iu;
const PRIOR_CONTEXT_PATTERN =
  /\b(?:before|decided|earlier|last time|mentioned|previously|remember|told)\b/iu;
const AMBIGUOUS_REFERENCE_PATTERN =
  /\b(?:that property|this property|the property|that one|that contact|that lead|the earlier lead)\b/iu;
const KNOWLEDGE_PATTERN =
  /\b(?:availability|hours|policy|process|property|rules?|service|viewing)\b/iu;
const MEMORY_PATTERN =
  /\b(?:budget|contact|customer|decision|earlier|lead|preference|previously|property|remember)\b/iu;
const PROPERTY_REFERENCE_PATTERN = new RegExp(
  String.raw`\b${PROPERTY_REFERENCE_PATTERN_SOURCE}\b`,
  "iu",
);

export class ContextPlanningFailure extends Error {
  readonly code: "NO_CONTEXT_SOURCE_AVAILABLE";

  constructor(code: ContextPlanningFailure["code"], message: string) {
    super(message);
    this.name = "ContextPlanningFailure";
    this.code = code;
  }
}

export class DeterministicContextPlanner {
  plan(input: ContextPlannerInput): ContextPlan {
    const rewrite = rewriteContextQuery(input);
    const classification = classify(rewrite.originalQuery);
    const path = classification.fast ? "FAST" : "DEEP";
    const rationaleCodes: ContextRationaleCode[] = classification.fast
      ? [
          classification.acknowledgement
            ? "TRIVIAL_ACKNOWLEDGEMENT"
            : "SIMPLE_CONTINUATION",
        ]
      : ["NON_TRIVIAL_REQUEST"];
    if (classification.question)
      rationaleCodes.push("QUESTION_REQUIRES_CONTEXT");
    if (classification.action) rationaleCodes.push("ACTION_REQUESTED");
    if (classification.business) rationaleCodes.push("BUSINESS_FACT_REQUIRED");
    if (classification.prior) rationaleCodes.push("PRIOR_CONTEXT_REQUIRED");
    if (classification.ambiguous) rationaleCodes.push("AMBIGUOUS_REFERENCE");
    if (rewrite.resolutions.some((value) => value.status === "RESOLVED")) {
      rationaleCodes.push("REFERENCE_RESOLVED");
    }

    const crmFields = routeCrmFields(
      rewrite.rewrittenQuery,
      path,
      classification.action,
    );
    rationaleCodes.push(
      crmFields.length > 1 ? "CRM_FIELDS_REQUIRED" : "CRM_IDENTITY_REQUIRED",
    );
    const needsMemory =
      path === "DEEP" &&
      (classification.prior ||
        classification.ambiguous ||
        MEMORY_PATTERN.test(rewrite.rewrittenQuery) ||
        PROPERTY_REFERENCE_PATTERN.test(rewrite.rewrittenQuery));
    const needsKnowledge =
      path === "DEEP" &&
      (classification.question ||
        KNOWLEDGE_PATTERN.test(rewrite.rewrittenQuery) ||
        /\b(?:book|check|schedule)\b/iu.test(rewrite.rewrittenQuery));
    if (needsMemory) rationaleCodes.push("MEMORY_RETRIEVAL_REQUIRED");
    if (needsKnowledge) rationaleCodes.push("KNOWLEDGE_RETRIEVAL_REQUIRED");
    if (input.includeToolResults === true)
      rationaleCodes.push("TOOL_RESULTS_REQUIRED");

    const desired: Readonly<Record<ContextSourceType, boolean>> = {
      SYSTEM_POLICY: true,
      AGENT_CONFIG: true,
      CONVERSATION: true,
      CRM: true,
      MEMORY: needsMemory,
      KNOWLEDGE: needsKnowledge,
      TOOL_RESULT: input.includeToolResults === true,
    };
    const availability = new Set(
      input.availableSources ?? CONTEXT_SOURCE_TYPES,
    );
    const statuses = {} as Record<ContextSourceType, ContextRoutingStatus>;
    const reasons = {} as Record<ContextSourceType, ContextRoutingReason>;
    const degradations: ContextDegradation[] = [];
    for (const source of CONTEXT_SOURCE_TYPES) {
      if (!desired[source]) {
        statuses[source] = "DISABLED";
        reasons[source] = "PLANNER_OMITTED";
        continue;
      }
      const access = input.sourceAccess?.[source];
      if (access === "DENIED") {
        statuses[source] = "PERMISSION_DENIED";
        reasons[source] = "SOURCE_PERMISSION_DENIED";
        degradations.push({
          code: "SOURCE_PERMISSION_DENIED",
          sourceType: source,
        });
        continue;
      }
      if (access === "UNAVAILABLE" || !availability.has(source)) {
        statuses[source] = "UNAVAILABLE";
        reasons[source] = "SOURCE_UNAVAILABLE";
        degradations.push({ code: "SOURCE_UNAVAILABLE", sourceType: source });
        continue;
      }
      statuses[source] = "ENABLED";
      reasons[source] =
        source === "SYSTEM_POLICY" ||
        source === "AGENT_CONFIG" ||
        source === "CONVERSATION"
          ? "CORE_CONTEXT"
          : source === "CRM" && path === "FAST"
            ? "FAST_PATH_IDENTITY"
            : "PLANNER_SELECTED";
    }
    if (rewrite.truncated) degradations.push({ code: "QUERY_TRUNCATED" });
    if (rewrite.resolutionsTruncated) {
      degradations.push({
        code: "QUERY_TRUNCATED",
        detailCode: "REFERENCE_RESOLUTION_LIMIT",
      });
    }
    for (const resolution of rewrite.resolutions) {
      if (resolution.status === "UNRESOLVED") {
        degradations.push({
          code: "REFERENCE_UNRESOLVED",
          reference: resolution.mention,
        });
      } else if (resolution.status === "AMBIGUOUS") {
        degradations.push({
          code: "REFERENCE_AMBIGUOUS",
          reference: resolution.mention,
        });
      }
    }

    const enabledSources = CONTEXT_SOURCE_TYPES.filter(
      (source) => statuses[source] === "ENABLED",
    );
    if (enabledSources.length === 0) {
      throw new ContextPlanningFailure(
        "NO_CONTEXT_SOURCE_AVAILABLE",
        "The context plan has no available source",
      );
    }
    const budgets = deriveContextPlanBudgets({
      path,
      enabledSources,
      ...(input.maximumTokenBudget === undefined
        ? {}
        : { maximumTokenBudget: input.maximumTokenBudget }),
    });
    const routes: ContextSourceRoute[] = CONTEXT_SOURCE_TYPES.map((source) => ({
      sourceType: source,
      status: statuses[source],
      reason: reasons[source],
      ...(source === "CRM" && desired.CRM ? { crmFields } : {}),
      ...(source === "MEMORY" || source === "KNOWLEDGE"
        ? { query: rewrite.rewrittenQuery }
        : {}),
      tokenBudget: budgets.sourceBudgets[source],
      rationaleCodes: routeRationales(
        source,
        path,
        desired[source],
        rationaleCodes,
      ),
    }));

    return {
      version: "phase2-context-plan-v1",
      planner: "DETERMINISTIC",
      path,
      originalQuery: rewrite.originalQuery,
      rewrittenQuery: rewrite.rewrittenQuery,
      referenceResolutions: rewrite.resolutions,
      rationaleCodes: unique(rationaleCodes),
      routes,
      enabledSources,
      totalTokenBudget: budgets.totalTokenBudget,
      sourceBudgets: budgets.sourceBudgets,
      degradations,
    };
  }
}

function classify(query: string): {
  acknowledgement: boolean;
  action: boolean;
  ambiguous: boolean;
  business: boolean;
  fast: boolean;
  prior: boolean;
  question: boolean;
} {
  const canonical = query
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  const acknowledgement = ACKNOWLEDGEMENTS.has(canonical);
  const continuation = SIMPLE_CONTINUATIONS.has(canonical);
  return {
    acknowledgement,
    action: ACTION_PATTERN.test(query),
    ambiguous: AMBIGUOUS_REFERENCE_PATTERN.test(query),
    business: BUSINESS_PATTERN.test(query),
    fast: acknowledgement || continuation,
    prior: PRIOR_CONTEXT_PATTERN.test(query),
    question: QUESTION_PATTERN.test(query),
  };
}

function routeCrmFields(
  query: string,
  path: "FAST" | "DEEP",
  action: boolean,
): readonly ContextCrmField[] {
  const selected = new Set<ContextCrmField>(["display_name"]);
  if (path === "FAST") return [...selected];
  if (/\b(?:budget|lakh|price)\b/iu.test(query)) selected.add("budget_max");
  if (/\b(?:area|location|metro)\b/iu.test(query))
    selected.add("preferred_location");
  if (
    /\b(?:call|phone|whatsapp|email|sms|text message|preferred channel)\b/iu.test(
      query,
    )
  )
    selected.add("preferred_channel");
  if (/\b(?:apartment|flat|property type|villa|[1-4]bhk)\b/iu.test(query))
    selected.add("property_type");
  if (/\b(?:buy|purchase|timeline|when)\b/iu.test(query))
    selected.add("purchase_timeline");
  if (
    /\b(?:property|view|viewing)\b/iu.test(query) ||
    PROPERTY_REFERENCE_PATTERN.test(query)
  ) {
    selected.add("selected_property_reference");
  }
  if (/\b(?:lead|opportunity|stage|status)\b/iu.test(query))
    selected.add("opportunity_stage");
  if (action) selected.add("contact_version");
  return CONTEXT_CRM_FIELDS.filter((field) => selected.has(field));
}

function routeRationales(
  source: ContextSourceType,
  path: "FAST" | "DEEP",
  desired: boolean,
  planRationales: readonly ContextRationaleCode[],
): readonly ContextRationaleCode[] {
  if (!desired) return [];
  if (
    source === "SYSTEM_POLICY" ||
    source === "AGENT_CONFIG" ||
    source === "CONVERSATION"
  ) {
    return path === "FAST"
      ? planRationales.filter(
          (value) =>
            value === "TRIVIAL_ACKNOWLEDGEMENT" ||
            value === "SIMPLE_CONTINUATION",
        )
      : ["NON_TRIVIAL_REQUEST"];
  }
  const expected: Partial<Record<ContextSourceType, ContextRationaleCode[]>> = {
    CRM: ["CRM_IDENTITY_REQUIRED", "CRM_FIELDS_REQUIRED"],
    MEMORY: ["MEMORY_RETRIEVAL_REQUIRED"],
    KNOWLEDGE: ["KNOWLEDGE_RETRIEVAL_REQUIRED"],
    TOOL_RESULT: ["TOOL_RESULTS_REQUIRED"],
  };
  return planRationales.filter((value) => expected[source]?.includes(value));
}

function unique<T>(values: readonly T[]): readonly T[] {
  return [...new Set(values)];
}
