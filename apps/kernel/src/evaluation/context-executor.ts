import {
  CONTEXT_SOURCE_TYPES,
  DeterministicContextBuilder,
  DeterministicContextPlanner,
  type ContextAuthority,
  type ContextCandidate,
  type ContextDegradation,
  type ContextFreshness,
  type ContextKnownReference,
  type ContextPackage,
  type ContextPlan,
  type ContextPlannerInput,
  type ContextPlannerMessage,
  type ContextRequest,
  type ContextSensitivity,
  type ContextSourceLoadResult,
  type ContextSourceProvider,
  type ContextSourceType,
} from "@durbash/context";
import type {
  JsonObject,
  JsonValue,
  ObservedCall,
  ObservedError,
  ObservedTrace,
  ScenarioExecutor,
  ScenarioFixtures,
  ScenarioStep,
} from "@durbash/evaluation";
import {
  agentId,
  agentRunId,
  contextBuildId,
  conversationId,
  sha256,
  workspaceId,
  type WorkspaceId,
} from "@durbash/shared";

export const KERNEL_CONTEXT_PHASE2_ADAPTER = "kernel.context.phase2.v1";

const contextEvaluationAction = "kernel.context.plan_build.v1";
const referenceKinds = new Set<ContextKnownReference["kind"]>([
  "PROPERTY",
  "CONTACT",
  "OPPORTUNITY",
  "OTHER",
]);
const accessStatuses = new Set(["ALLOWED", "DENIED", "UNAVAILABLE"] as const);
const authorities = new Set<ContextAuthority>([
  "POLICY",
  "AUTHORITATIVE",
  "CURATED",
  "REFERENCE",
  "USER_PROVIDED",
  "DERIVED",
]);
const sensitivities = new Set<ContextSensitivity>([
  "PUBLIC",
  "INTERNAL",
  "CONFIDENTIAL",
  "RESTRICTED",
]);
const freshnessValues = new Set<ContextFreshness>([
  "CURRENT",
  "RECENT",
  "HISTORICAL",
  "UNKNOWN",
]);

function requireObject(
  value: JsonValue | undefined,
  label: string,
): JsonObject {
  if (value === undefined || value === null || typeof value !== "object") {
    throw new TypeError(`${label} must be an object`);
  }
  if (Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  return value;
}

function requireString(value: JsonValue | undefined, label: string): string {
  if (typeof value !== "string")
    throw new TypeError(`${label} must be a string`);
  return value;
}

function optionalStringArray(
  value: JsonValue | undefined,
  label: string,
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new TypeError(`${label} must be an array of strings`);
  }
  return value as string[];
}

function parseKnownReferences(
  value: JsonValue | undefined,
): readonly ContextKnownReference[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new TypeError("knownReferences must be an array");
  }
  return value.map((entry, index) => {
    const object = requireObject(entry, `knownReferences[${String(index)}]`);
    const kind = requireString(
      object["kind"],
      `knownReferences[${String(index)}].kind`,
    );
    if (!referenceKinds.has(kind as ContextKnownReference["kind"])) {
      throw new TypeError(
        `knownReferences[${String(index)}].kind is unsupported`,
      );
    }
    const aliases = optionalStringArray(
      object["aliases"],
      `knownReferences[${String(index)}].aliases`,
    );
    return {
      kind: kind as ContextKnownReference["kind"],
      value: requireString(
        object["value"],
        `knownReferences[${String(index)}].value`,
      ),
      ...(aliases === undefined ? {} : { aliases }),
    };
  });
}

function parseRecentConversation(
  value: JsonValue | undefined,
): readonly ContextPlannerMessage[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new TypeError("recentConversation must be an array");
  }
  return value.map((entry, index) => {
    const object = requireObject(entry, `recentConversation[${String(index)}]`);
    const sequence = object["sequence"];
    if (
      sequence !== undefined &&
      (!Number.isSafeInteger(sequence) || typeof sequence !== "number")
    ) {
      throw new TypeError(
        `recentConversation[${String(index)}].sequence must be a safe integer`,
      );
    }
    return {
      content: requireString(
        object["content"],
        `recentConversation[${String(index)}].content`,
      ),
      ...(sequence === undefined ? {} : { sequence }),
    };
  });
}

function parseSources(
  value: JsonValue | undefined,
): readonly ContextSourceType[] | undefined {
  const sources = optionalStringArray(value, "availableSources");
  if (sources === undefined) return undefined;
  for (const source of sources) {
    if (!CONTEXT_SOURCE_TYPES.includes(source as ContextSourceType)) {
      throw new TypeError(`Unsupported context source: ${source}`);
    }
  }
  return sources as ContextSourceType[];
}

function parseSourceAccess(
  value: JsonValue | undefined,
): ContextPlannerInput["sourceAccess"] {
  if (value === undefined) return undefined;
  const object = requireObject(value, "sourceAccess");
  const parsed: Partial<
    Record<ContextSourceType, "ALLOWED" | "DENIED" | "UNAVAILABLE">
  > = {};
  for (const [source, access] of Object.entries(object)) {
    if (!CONTEXT_SOURCE_TYPES.includes(source as ContextSourceType)) {
      throw new TypeError(`Unsupported context source: ${source}`);
    }
    if (typeof access !== "string" || !accessStatuses.has(access as never)) {
      throw new TypeError(`Unsupported source access for ${source}`);
    }
    parsed[source as ContextSourceType] = access as
      "ALLOWED" | "DENIED" | "UNAVAILABLE";
  }
  return parsed;
}

function plannerInput(step: ScenarioStep): ContextPlannerInput {
  const input = requireObject(step.input, `${contextEvaluationAction} input`);
  const maximumTokenBudget = input["maximumTokenBudget"];
  if (
    maximumTokenBudget !== undefined &&
    (typeof maximumTokenBudget !== "number" ||
      !Number.isSafeInteger(maximumTokenBudget))
  ) {
    throw new TypeError("maximumTokenBudget must be a safe integer");
  }
  const includeToolResults = input["includeToolResults"];
  if (
    includeToolResults !== undefined &&
    typeof includeToolResults !== "boolean"
  ) {
    throw new TypeError("includeToolResults must be a boolean");
  }

  const recentConversation = parseRecentConversation(
    input["recentConversation"],
  );
  const knownReferences = parseKnownReferences(input["knownReferences"]);
  const availableSources = parseSources(input["availableSources"]);
  const sourceAccess = parseSourceAccess(input["sourceAccess"]);
  return {
    query: requireString(input["query"], "query"),
    ...(recentConversation === undefined ? {} : { recentConversation }),
    ...(knownReferences === undefined ? {} : { knownReferences }),
    ...(maximumTokenBudget === undefined ? {} : { maximumTokenBudget }),
    ...(availableSources === undefined ? {} : { availableSources }),
    ...(sourceAccess === undefined ? {} : { sourceAccess }),
    ...(includeToolResults === undefined ? {} : { includeToolResults }),
  };
}

function optionalString(
  value: JsonValue | undefined,
  label: string,
): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, label);
}

function optionalNumber(
  value: JsonValue | undefined,
  label: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return value;
}

function optionalBoolean(
  value: JsonValue | undefined,
  label: string,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new TypeError(`${label} must be a boolean`);
  }
  return value;
}

function fixtureForSource(
  fixtures: ScenarioFixtures,
  sourceType: ContextSourceType,
): JsonValue | undefined {
  switch (sourceType) {
    case "CRM":
      return fixtures.crm;
    case "MEMORY":
      return fixtures.memory;
    case "KNOWLEDGE":
      return fixtures.knowledge;
    case "TOOL_RESULT":
      return fixtures.tools;
    default:
      return undefined;
  }
}

function defaultAuthority(sourceType: ContextSourceType): ContextAuthority {
  switch (sourceType) {
    case "SYSTEM_POLICY":
      return "POLICY";
    case "AGENT_CONFIG":
    case "CRM":
      return "AUTHORITATIVE";
    case "KNOWLEDGE":
      return "CURATED";
    case "CONVERSATION":
      return "USER_PROVIDED";
    default:
      return "DERIVED";
  }
}

function fixedCandidates(
  workspace: WorkspaceId,
  sourceType: ContextSourceType,
): readonly ContextCandidate[] {
  const fixedContent: Partial<Record<ContextSourceType, string>> = {
    SYSTEM_POLICY: "Evaluation policy",
    AGENT_CONFIG: "Evaluation agent",
    CONVERSATION: "Recent conversation",
    CRM: "Contact identity",
  };
  const content = fixedContent[sourceType];
  if (content === undefined) return [];
  const reference = `fixture-${sourceType.toLocaleLowerCase("en-US")}`;
  return [
    {
      reference,
      workspaceId: workspace,
      sourceType,
      sourceId: reference,
      content,
      authority: defaultAuthority(sourceType),
      sensitivity: "INTERNAL",
      provenance: {
        module: "evaluation",
        entityType: "fixed_fixture",
        entityId: reference,
        version: "1",
      },
      permission: "ALLOWED",
      required: sourceType === "SYSTEM_POLICY" || sourceType === "AGENT_CONFIG",
      priority: 0,
      relevanceScore: 0.5,
      freshness: "CURRENT",
      confidence: 1,
    },
  ];
}

function candidateContent(value: JsonObject, label: string): string {
  const content = requireString(value["content"], `${label}.content`);
  const repeat = value["repeat"];
  if (repeat === undefined) return content;
  if (
    typeof repeat !== "number" ||
    !Number.isSafeInteger(repeat) ||
    repeat < 1 ||
    repeat > 1_000
  ) {
    throw new TypeError(`${label}.repeat must be an integer from 1 to 1000`);
  }
  return content.repeat(repeat);
}

function parseCandidate(
  value: JsonValue,
  index: number,
  sourceType: ContextSourceType,
  workspace: WorkspaceId,
): ContextCandidate {
  const label = `${sourceType}.candidates[${String(index)}]`;
  const object = requireObject(value, label);
  const reference = requireString(object["reference"], `${label}.reference`);
  const authorityValue = optionalString(
    object["authority"],
    `${label}.authority`,
  );
  if (
    authorityValue !== undefined &&
    !authorities.has(authorityValue as ContextAuthority)
  ) {
    throw new TypeError(`${label}.authority is unsupported`);
  }
  const sensitivityValue = optionalString(
    object["sensitivity"],
    `${label}.sensitivity`,
  );
  if (
    sensitivityValue !== undefined &&
    !sensitivities.has(sensitivityValue as ContextSensitivity)
  ) {
    throw new TypeError(`${label}.sensitivity is unsupported`);
  }
  const freshnessValue = optionalString(
    object["freshness"],
    `${label}.freshness`,
  );
  if (
    freshnessValue !== undefined &&
    !freshnessValues.has(freshnessValue as ContextFreshness)
  ) {
    throw new TypeError(`${label}.freshness is unsupported`);
  }
  const permission = optionalString(
    object["permission"],
    `${label}.permission`,
  );
  if (
    permission !== undefined &&
    permission !== "ALLOWED" &&
    permission !== "DENIED"
  ) {
    throw new TypeError(`${label}.permission is unsupported`);
  }
  const claimValue = object["claim"];
  let claim: ContextCandidate["claim"];
  if (claimValue !== undefined) {
    const claimObject = requireObject(claimValue, `${label}.claim`);
    claim = {
      key: requireString(claimObject["key"], `${label}.claim.key`),
      value: requireString(claimObject["value"], `${label}.claim.value`),
    };
  }
  const required = optionalBoolean(object["required"], `${label}.required`);
  const priority = optionalNumber(object["priority"], `${label}.priority`);
  const relevanceScore = optionalNumber(
    object["relevanceScore"],
    `${label}.relevanceScore`,
  );
  const confidence = optionalNumber(
    object["confidence"],
    `${label}.confidence`,
  );
  const sourceId = optionalString(object["sourceId"], `${label}.sourceId`);
  const observedAt = optionalString(
    object["observedAt"],
    `${label}.observedAt`,
  );
  const dedupeKey = optionalString(object["dedupeKey"], `${label}.dedupeKey`);
  const semanticKey = optionalString(
    object["semanticKey"],
    `${label}.semanticKey`,
  );
  return {
    reference,
    workspaceId: workspace,
    sourceType,
    sourceId: sourceId ?? reference,
    content: candidateContent(object, label),
    authority:
      (authorityValue as ContextAuthority | undefined) ??
      defaultAuthority(sourceType),
    sensitivity:
      (sensitivityValue as ContextSensitivity | undefined) ?? "INTERNAL",
    provenance: {
      module: "evaluation",
      entityType: `${sourceType.toLocaleLowerCase("en-US")}_fixture`,
      entityId: reference,
      version: "1",
    },
    permission: permission ?? "ALLOWED",
    required: required ?? false,
    priority: priority ?? 0,
    ...(relevanceScore === undefined ? {} : { relevanceScore }),
    ...(observedAt === undefined ? {} : { observedAt }),
    ...(freshnessValue === undefined
      ? {}
      : { freshness: freshnessValue as ContextFreshness }),
    ...(confidence === undefined ? {} : { confidence }),
    ...(dedupeKey === undefined ? {} : { dedupeKey }),
    ...(semanticKey === undefined ? {} : { semanticKey }),
    ...(claim === undefined ? {} : { claim }),
  };
}

function degradationCode(
  value: JsonValue | undefined,
): ContextDegradation["code"] {
  const code = requireString(value, "source degradation code");
  const supported = new Set<ContextDegradation["code"]>([
    "REFERENCE_UNRESOLVED",
    "REFERENCE_AMBIGUOUS",
    "QUERY_TRUNCATED",
    "SOURCE_PERMISSION_DENIED",
    "SOURCE_UNAVAILABLE",
    "SOURCE_PARTIAL_RESULT",
    "UNRESOLVED_CONFLICT",
  ]);
  if (!supported.has(code as ContextDegradation["code"])) {
    throw new TypeError(`Unsupported source degradation code: ${code}`);
  }
  return code as ContextDegradation["code"];
}

function sourceLoadResult(
  fixture: JsonValue | undefined,
  sourceType: ContextSourceType,
  workspace: WorkspaceId,
): ContextSourceLoadResult {
  let candidateValues: JsonValue[] = [];
  let status: "LOADED" | "DEGRADED" | "UNAVAILABLE" = "LOADED";
  let degradation: ContextDegradation | undefined;
  if (Array.isArray(fixture)) {
    candidateValues = fixture;
  } else if (fixture !== undefined) {
    const object = requireObject(fixture, `${sourceType} fixture`);
    const candidates = object["candidates"];
    if (candidates !== undefined && !Array.isArray(candidates)) {
      throw new TypeError(`${sourceType}.candidates must be an array`);
    }
    candidateValues = (candidates as JsonValue[] | undefined) ?? [];
    const statusValue = optionalString(
      object["status"],
      `${sourceType}.status`,
    );
    if (
      statusValue !== undefined &&
      statusValue !== "LOADED" &&
      statusValue !== "DEGRADED" &&
      statusValue !== "UNAVAILABLE"
    ) {
      throw new TypeError(`${sourceType}.status is unsupported`);
    }
    status = statusValue ?? "LOADED";
    if (status !== "LOADED") {
      const degradationValue = requireObject(
        object["degradation"],
        `${sourceType}.degradation`,
      );
      const detailCode = optionalString(
        degradationValue["detailCode"],
        `${sourceType}.degradation.detailCode`,
      );
      degradation = {
        code: degradationCode(degradationValue["code"]),
        sourceType,
        ...(detailCode === undefined ? {} : { detailCode }),
      };
    }
  }
  const candidates = [
    ...fixedCandidates(workspace, sourceType),
    ...candidateValues.map((value, index) =>
      parseCandidate(value, index, sourceType, workspace),
    ),
  ];
  if (status === "LOADED") return { status, candidates };
  if (status === "DEGRADED") {
    return { status, candidates, degradation: degradation! };
  }
  return { status, candidates: [], degradation: degradation! };
}

function providers(
  fixtures: ScenarioFixtures,
  workspace: WorkspaceId,
  calls: ObservedCall[],
): readonly ContextSourceProvider[] {
  return CONTEXT_SOURCE_TYPES.map((sourceType) => ({
    sourceType,
    load: async () => {
      const result = sourceLoadResult(
        fixtureForSource(fixtures, sourceType),
        sourceType,
        workspace,
      );
      calls.push({
        name: `context.source.load.${sourceType}@phase2-v1`,
        arguments: { sourceType },
        result: {
          status: result.status,
          candidateCount: result.candidates?.length ?? 0,
        },
      });
      return result;
    },
  }));
}

function planState(plan: ContextPlan): JsonObject {
  return {
    version: plan.version,
    planner: plan.planner,
    path: plan.path,
    rewrittenQuery: plan.rewrittenQuery,
    referenceResolutions: plan.referenceResolutions.map((resolution) => ({
      mention: resolution.mention,
      status: resolution.status,
      ...(resolution.reference === undefined
        ? {}
        : { reference: resolution.reference }),
      ...(resolution.candidateReferences === undefined
        ? {}
        : { candidateReferences: [...resolution.candidateReferences] }),
      ...(resolution.source === undefined ? {} : { source: resolution.source }),
    })),
    rationaleCodes: [...plan.rationaleCodes],
    enabledSources: [...plan.enabledSources],
    totalTokenBudget: plan.totalTokenBudget,
    sourceBudgets: { ...plan.sourceBudgets },
    routes: plan.routes.map((route) => ({
      sourceType: route.sourceType,
      status: route.status,
      reason: route.reason,
      tokenBudget: route.tokenBudget,
      rationaleCodes: [...route.rationaleCodes],
      ...(route.crmFields === undefined
        ? {}
        : { crmFields: [...route.crmFields] }),
    })),
    degradations: plan.degradations.map((degradation) => ({
      code: degradation.code,
      ...(degradation.sourceType === undefined
        ? {}
        : { sourceType: degradation.sourceType }),
      ...(degradation.reference === undefined
        ? {}
        : { reference: degradation.reference }),
      ...(degradation.detailCode === undefined
        ? {}
        : { detailCode: degradation.detailCode }),
    })),
  };
}

function routingTrace(plan: ContextPlan): ObservedTrace {
  return {
    name: "context.routing",
    data: {
      planVersion: plan.version,
      path: plan.path,
      rationaleCodes: [...plan.rationaleCodes],
      routes: plan.routes.map((route) => ({
        sourceType: route.sourceType,
        status: route.status,
        reason: route.reason,
        tokenBudget: route.tokenBudget,
        rationaleCodes: [...route.rationaleCodes],
      })),
      referenceResolutionStatuses: plan.referenceResolutions.map(
        (resolution) => resolution.status,
      ),
      degradationCodes: plan.degradations.map(
        (degradation) => degradation.code,
      ),
    },
  };
}

function packageState(contextPackage: ContextPackage): JsonObject {
  return {
    selectedItems: contextPackage.items.map((item) => ({
      reference: item.reference,
      sourceType: item.sourceType,
      estimatedTokens: item.estimatedTokens,
      authority: item.authority,
      freshness: item.freshness ?? "UNKNOWN",
      utilityScore: item.utilityScore ?? 0,
      ...(item.claim === undefined
        ? {}
        : {
            claimKey: item.claim.key,
            claimValueHash: item.claim.valueHash,
          }),
    })),
    selectedReferences: contextPackage.items.map((item) => item.reference),
    businessEvidenceCount: contextPackage.items.filter(
      (item) =>
        item.claim !== undefined &&
        (item.sourceType === "CRM" ||
          item.sourceType === "MEMORY" ||
          item.sourceType === "KNOWLEDGE"),
    ).length,
    usedTokens: contextPackage.trace.usedTokens,
    sourceUsage: { ...contextPackage.trace.sourceUsage },
    sourceLoads: (contextPackage.trace.sourceLoads ?? []).map((load) => ({
      sourceType: load.sourceType,
      status: load.status,
      candidateCount: load.candidateCount,
      ...(load.degradationCode === undefined
        ? {}
        : { degradationCode: load.degradationCode }),
    })),
    decisions: contextPackage.trace.decisions.map((decision) => ({
      reference: decision.reference,
      sourceType: decision.sourceType,
      selected: decision.selected,
      estimatedTokens: decision.estimatedTokens,
      reason: decision.reason,
      ...(decision.utilityScore === undefined
        ? {}
        : { utilityScore: decision.utilityScore }),
      ...(decision.rankingSignals === undefined
        ? {}
        : { rankingSignals: { ...decision.rankingSignals } }),
      ...(decision.supersededBy === undefined
        ? {}
        : { supersededBy: decision.supersededBy }),
    })),
    conflicts: (contextPackage.conflicts ?? []).map((conflict) => ({
      claimKey: conflict.claimKey,
      status: conflict.status,
      ...(conflict.winnerReference === undefined
        ? {}
        : { winnerReference: conflict.winnerReference }),
      supersededReferences: [...conflict.supersededReferences],
      resolutionReason: conflict.resolutionReason,
      evidence: conflict.evidence.map((evidence) => ({
        reference: evidence.reference,
        sourceType: evidence.sourceType,
        claimValueHash: evidence.claimValueHash,
        authority: evidence.authority,
        freshness: evidence.freshness,
        confidence: evidence.confidence,
      })),
    })),
    degradations: (contextPackage.degradations ?? []).map((degradation) => ({
      code: degradation.code,
      ...(degradation.sourceType === undefined
        ? {}
        : { sourceType: degradation.sourceType }),
      ...(degradation.reference === undefined
        ? {}
        : { reference: degradation.reference }),
      ...(degradation.detailCode === undefined
        ? {}
        : { detailCode: degradation.detailCode }),
    })),
  };
}

function buildTrace(contextPackage: ContextPackage): ObservedTrace {
  return {
    name: "context.build",
    data: {
      contextPolicyVersion: contextPackage.contextPolicyVersion,
      usedTokens: contextPackage.trace.usedTokens,
      sourceUsage: { ...contextPackage.trace.sourceUsage },
      sourceLoads: (contextPackage.trace.sourceLoads ?? []).map((load) => ({
        sourceType: load.sourceType,
        status: load.status,
        candidateCount: load.candidateCount,
        ...(load.degradationCode === undefined
          ? {}
          : { degradationCode: load.degradationCode }),
      })),
      decisions: contextPackage.trace.decisions.map((decision) => ({
        referenceHash: sha256({ reference: decision.reference }),
        sourceType: decision.sourceType,
        selected: decision.selected,
        estimatedTokens: decision.estimatedTokens,
        reason: decision.reason,
        ...(decision.utilityScore === undefined
          ? {}
          : { utilityScore: decision.utilityScore }),
        ...(decision.rankingSignals === undefined
          ? {}
          : { rankingSignals: { ...decision.rankingSignals } }),
      })),
      conflicts: (contextPackage.conflicts ?? []).map((conflict) => ({
        claimKeyHash: sha256(conflict.claimKey),
        status: conflict.status,
        resolutionReason: conflict.resolutionReason,
        evidenceCount: conflict.evidence.length,
        supersededCount: conflict.supersededReferences.length,
      })),
      degradationCodes: (contextPackage.degradations ?? []).map(
        (degradation) => degradation.code,
      ),
    },
  };
}

function contextRequest(
  plan: ContextPlan,
  workspace: WorkspaceId,
  requestedAt: string,
): ContextRequest {
  return {
    buildId: contextBuildId("00000000-0000-7000-8000-000000000420"),
    scope: {
      workspaceId: workspace,
      agentId: agentId("00000000-0000-7000-8000-000000000220"),
      agentRunId: agentRunId("00000000-0000-7000-8000-000000000320"),
      conversationId: conversationId("00000000-0000-7000-8000-000000000520"),
    },
    query: plan.rewrittenQuery,
    contextPolicyVersion: "phase2-v2",
    enabledSources: plan.enabledSources,
    totalTokenBudget: plan.totalTokenBudget,
    sourceBudgets: plan.sourceBudgets,
    requestedAt,
    plan,
  };
}

function observedError(error: unknown): ObservedError {
  const code =
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
      ? error.code
      : undefined;
  return {
    name: error instanceof Error ? error.name : "Error",
    ...(code === undefined ? {} : { code }),
    message: "Kernel Phase 2 context evaluation failed",
  };
}

/**
 * Executes Phase 2 context planning and packaging entirely in memory. The
 * observation intentionally excludes fixture contents and raw trace queries.
 */
export function createKernelContextPhase2V1Executor(): ScenarioExecutor {
  const planner = new DeterministicContextPlanner();
  return async (scenario, executionContext) => {
    const state: JsonObject = {};
    const calls: ObservedCall[] = [];
    const traces: ObservedTrace[] = [];
    const errors: ObservedError[] = [];
    try {
      if (scenario.steps.length !== 1) {
        throw new Error(
          "Kernel Phase 2 context evaluation requires exactly one versioned step",
        );
      }
      const step = scenario.steps[0];
      if (step === undefined || step.action !== contextEvaluationAction) {
        throw new Error(
          `Unsupported kernel context evaluation action: ${step?.action ?? "missing"}`,
        );
      }
      const input = plannerInput(step);
      const plan = planner.plan(input);
      calls.push({
        name: "context.planner@phase2-v1",
        arguments: {
          queryHash: sha256({ query: input.query }),
          requestedMaximumTokenBudget: input.maximumTokenBudget ?? null,
        },
        result: {
          path: plan.path,
          enabledSources: [...plan.enabledSources],
          totalTokenBudget: plan.totalTokenBudget,
        },
      });
      const workspace = workspaceId(
        requireString(scenario.fixtures.workspace, "workspace fixture"),
      );
      const request = contextRequest(
        plan,
        workspace,
        executionContext.clock.nowIso(),
      );
      const builder = new DeterministicContextBuilder(
        providers(scenario.fixtures, workspace, calls),
      );
      const contextPackage = await builder.build(request);
      state[step.step_id] = {
        plan: planState(plan),
        package: packageState(contextPackage),
      };
      calls.push({
        name: "context.builder@phase2-v1",
        arguments: {
          queryHash: sha256({ query: request.query }),
          enabledSources: [...request.enabledSources],
          totalTokenBudget: request.totalTokenBudget,
        },
        result: {
          selectedCount: contextPackage.items.length,
          usedTokens: contextPackage.trace.usedTokens,
          conflictCount: contextPackage.conflicts?.length ?? 0,
          degradationCount: contextPackage.degradations?.length ?? 0,
        },
      });
      traces.push(routingTrace(plan));
      traces.push(buildTrace(contextPackage));
    } catch (error) {
      errors.push(observedError(error));
    }
    return {
      state,
      calls,
      events: [],
      traces,
      errors,
      security: [],
      side_effects: [],
    };
  };
}
