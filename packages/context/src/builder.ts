import { ApproximateTokenEstimator } from "./budgets.js";
import {
  analyzeContextConflicts,
  canonicalContextClaimPart,
  contextClaimSignature,
  contextClaimValueHash,
} from "./conflicts.js";
import {
  compareRankedContextCandidates,
  rankContextCandidates,
  type RankedContextCandidate,
} from "./ranking.js";
import {
  CONTEXT_SOURCE_TYPES,
  type ContextBuildTrace,
  type ContextCandidate,
  type ContextDegradation,
  type ContextItem,
  type ContextPackage,
  type ContextProvenance,
  type ContextRequest,
  type ContextSelectionDecision,
  type ContextSourceLoadDecision,
  type ContextSourceLoadResult,
  type ContextSourceProvider,
  type ContextSourceRoute,
  type ContextSourceType,
  type TokenEstimator,
} from "./types.js";

const SOURCE_ORDER = new Map(
  CONTEXT_SOURCE_TYPES.map((source, index) => [source, index]),
);

interface LoadedSources {
  readonly candidates: readonly ContextCandidate[];
  readonly sourceLoads: readonly ContextSourceLoadDecision[];
  readonly degradations: readonly ContextDegradation[];
}

export class ContextBuildFailure extends Error {
  readonly code:
    | "INVALID_REQUEST"
    | "DUPLICATE_PROVIDER"
    | "MISSING_PROVIDER"
    | "INVALID_PROVIDER_OUTPUT"
    | "REQUIRED_ITEM_EXCEEDS_BUDGET";

  constructor(code: ContextBuildFailure["code"], message: string) {
    super(message);
    this.name = "ContextBuildFailure";
    this.code = code;
  }
}

function emptyUsage(): Record<ContextSourceType, number> {
  return {
    SYSTEM_POLICY: 0,
    AGENT_CONFIG: 0,
    CONVERSATION: 0,
    CRM: 0,
    MEMORY: 0,
    KNOWLEDGE: 0,
    TOOL_RESULT: 0,
  };
}

function isCandidateValid(candidate: ContextCandidate): boolean {
  return (
    candidate.reference.trim().length > 0 &&
    candidate.sourceId.trim().length > 0 &&
    candidate.content.trim().length > 0 &&
    candidate.provenance.module.trim().length > 0 &&
    candidate.provenance.entityType.trim().length > 0 &&
    candidate.provenance.entityId.trim().length > 0 &&
    Number.isFinite(candidate.priority) &&
    (candidate.relevanceScore === undefined ||
      (candidate.relevanceScore >= 0 && candidate.relevanceScore <= 1)) &&
    (candidate.confidence === undefined ||
      (candidate.confidence >= 0 && candidate.confidence <= 1)) &&
    (candidate.dedupeKey === undefined ||
      (candidate.dedupeKey.trim().length > 0 &&
        utf8Length(candidate.dedupeKey) <= 1_024)) &&
    (candidate.semanticKey === undefined ||
      (candidate.semanticKey.trim().length > 0 &&
        utf8Length(candidate.semanticKey) <= 1_024)) &&
    (candidate.claim === undefined ||
      (candidate.claim.key.trim().length > 0 &&
        candidate.claim.key.length <= 512 &&
        utf8Length(candidate.claim.key) <= 1_024 &&
        (candidate.claim.value !== undefined
          ? candidate.claim.value.trim().length > 0 &&
            candidate.claim.value.length <= 4_096
          : /^[0-9a-f]{64}$/.test(candidate.claim.valueHash))))
  );
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

function toContextItem(
  ranked: RankedContextCandidate,
  estimatedTokens: number,
): ContextItem {
  const candidate = ranked.candidate;
  return {
    reference: candidate.reference,
    sourceType: candidate.sourceType,
    sourceId: candidate.sourceId,
    content: candidate.content,
    authority: candidate.authority,
    sensitivity: candidate.sensitivity,
    provenance: structuredClone(candidate.provenance),
    required: candidate.required,
    priority: candidate.priority,
    estimatedTokens,
    freshness: ranked.freshness,
    utilityScore: ranked.utilityScore,
    rankingSignals: structuredClone(ranked.rankingSignals),
    supportingProvenance: uniqueProvenance(
      candidate.supportingProvenance ?? [],
    ),
    ...(candidate.relevanceScore === undefined
      ? {}
      : { relevanceScore: candidate.relevanceScore }),
    ...(candidate.observedAt === undefined
      ? {}
      : { observedAt: candidate.observedAt }),
    ...(candidate.confidence === undefined
      ? {}
      : { confidence: candidate.confidence }),
    ...(candidate.dedupeKey === undefined
      ? {}
      : { dedupeKey: candidate.dedupeKey }),
    ...(candidate.semanticKey === undefined
      ? {}
      : { semanticKey: candidate.semanticKey }),
    ...(candidate.claim === undefined
      ? {}
      : {
          claim: {
            key: candidate.claim.key,
            valueHash: contextClaimValueHash(candidate.claim),
          },
        }),
  };
}

function reusedCandidate(
  workspaceId: ContextCandidate["workspaceId"],
  item: ContextItem,
): ContextCandidate {
  return {
    reference: item.reference,
    workspaceId,
    sourceType: item.sourceType,
    sourceId: item.sourceId,
    content: item.content,
    authority: item.authority,
    sensitivity: item.sensitivity,
    provenance: structuredClone(item.provenance),
    permission: "ALLOWED",
    required: item.required,
    priority: item.priority,
    ...(item.relevanceScore === undefined
      ? {}
      : { relevanceScore: item.relevanceScore }),
    ...(item.observedAt === undefined ? {} : { observedAt: item.observedAt }),
    ...(item.freshness === undefined ? {} : { freshness: item.freshness }),
    ...(item.confidence === undefined ? {} : { confidence: item.confidence }),
    ...(item.dedupeKey === undefined ? {} : { dedupeKey: item.dedupeKey }),
    ...(item.semanticKey === undefined
      ? {}
      : { semanticKey: item.semanticKey }),
    ...(item.claim === undefined ? {} : { claim: structuredClone(item.claim) }),
    ...(item.supportingProvenance === undefined
      ? {}
      : { supportingProvenance: structuredClone(item.supportingProvenance) }),
  };
}

function assertRequest(request: ContextRequest): void {
  if (
    !Number.isSafeInteger(request.totalTokenBudget) ||
    request.totalTokenBudget <= 0
  ) {
    throw new ContextBuildFailure(
      "INVALID_REQUEST",
      "The total context token budget must be a positive safe integer",
    );
  }
  if (
    request.query.trim().length === 0 ||
    !Number.isFinite(Date.parse(request.requestedAt))
  ) {
    throw new ContextBuildFailure(
      "INVALID_REQUEST",
      "The context query and requested timestamp must be valid",
    );
  }
  if (
    new Set(request.enabledSources).size !== request.enabledSources.length ||
    request.enabledSources.some(
      (source) => !CONTEXT_SOURCE_TYPES.includes(source),
    )
  ) {
    throw new ContextBuildFailure(
      "INVALID_REQUEST",
      "Enabled context sources must be unique and supported",
    );
  }
  for (const source of CONTEXT_SOURCE_TYPES) {
    const budget = request.sourceBudgets[source];
    if (!Number.isSafeInteger(budget) || budget < 0) {
      throw new ContextBuildFailure(
        "INVALID_REQUEST",
        "Source context budgets must be non-negative safe integers",
      );
    }
  }
  if (request.plan !== undefined) {
    const requestSources = [...request.enabledSources].sort();
    const planSources = [...request.plan.enabledSources].sort();
    if (
      request.plan.version !== "phase2-context-plan-v1" ||
      JSON.stringify(requestSources) !== JSON.stringify(planSources) ||
      request.totalTokenBudget !== request.plan.totalTokenBudget ||
      CONTEXT_SOURCE_TYPES.some(
        (source) =>
          request.sourceBudgets[source] !== request.plan!.sourceBudgets[source],
      )
    ) {
      throw new ContextBuildFailure(
        "INVALID_REQUEST",
        "The context request does not match its attached plan",
      );
    }
  }
}

export class DeterministicContextBuilder {
  readonly #providers: ReadonlyMap<ContextSourceType, ContextSourceProvider>;
  readonly #tokenEstimator: TokenEstimator;

  constructor(
    providers: readonly ContextSourceProvider[],
    tokenEstimator: TokenEstimator = new ApproximateTokenEstimator(),
  ) {
    const providerMap = new Map<ContextSourceType, ContextSourceProvider>();
    for (const provider of providers) {
      if (providerMap.has(provider.sourceType)) {
        throw new ContextBuildFailure(
          "DUPLICATE_PROVIDER",
          `A provider for ${provider.sourceType} is already registered`,
        );
      }
      providerMap.set(provider.sourceType, provider);
    }
    this.#providers = providerMap;
    this.#tokenEstimator = tokenEstimator;
  }

  async build(request: ContextRequest): Promise<ContextPackage> {
    assertRequest(request);
    const loaded = await this.#load(request, request.enabledSources);
    return this.#select(request, loaded, new Set(), new Set());
  }

  /**
   * Re-loads only the requested sources. Previously selected items from other
   * sources are re-budgeted and marked REUSED in the new build trace.
   */
  async refresh(
    previous: ContextPackage,
    request: ContextRequest,
    refreshedSources: readonly ContextSourceType[],
  ): Promise<ContextPackage> {
    assertRequest(request);
    if (
      previous.scope.workspaceId !== request.scope.workspaceId ||
      previous.scope.agentId !== request.scope.agentId ||
      previous.scope.agentRunId !== request.scope.agentRunId ||
      previous.scope.conversationId !== request.scope.conversationId ||
      previous.scope.contactId !== request.scope.contactId
    ) {
      throw new ContextBuildFailure(
        "INVALID_REQUEST",
        "A context package cannot be refreshed across execution scopes",
      );
    }
    const refreshed = new Set(refreshedSources);
    for (const source of refreshed) {
      if (!request.enabledSources.includes(source)) {
        throw new ContextBuildFailure(
          "INVALID_REQUEST",
          `Cannot refresh disabled context source ${source}`,
        );
      }
    }
    const loaded = await this.#load(request, [...refreshed]);
    const reused = previous.items
      .filter(
        (item) =>
          request.enabledSources.includes(item.sourceType) &&
          !refreshed.has(item.sourceType),
      )
      .map((item) => reusedCandidate(request.scope.workspaceId, item));
    const reusedLoads = request.enabledSources
      .filter((source) => !refreshed.has(source))
      .map((source): ContextSourceLoadDecision => {
        const previousLoad = previous.trace.sourceLoads?.find(
          (value) => value.sourceType === source,
        );
        return (
          previousLoad ?? {
            sourceType: source,
            status: "LOADED",
            candidateCount: reused.filter(
              (candidate) => candidate.sourceType === source,
            ).length,
          }
        );
      });
    const retainedDegradations = (previous.degradations ?? []).filter(
      (degradation) =>
        degradation.sourceType === undefined ||
        !refreshed.has(degradation.sourceType),
    );
    return this.#select(
      request,
      {
        candidates: [...loaded.candidates, ...reused],
        sourceLoads: [...loaded.sourceLoads, ...reusedLoads].sort(
          sourceLoadComparator,
        ),
        degradations: [...retainedDegradations, ...loaded.degradations],
      },
      refreshed,
      new Set(reused.map((candidate) => candidate.reference)),
    );
  }

  async #load(
    request: ContextRequest,
    sources: readonly ContextSourceType[],
  ): Promise<LoadedSources> {
    const candidates: ContextCandidate[] = [];
    const sourceLoads: ContextSourceLoadDecision[] = [];
    const degradations: ContextDegradation[] = [];
    const references = new Set<string>();
    for (const source of [...sources].sort(sourceComparator)) {
      const provider = this.#providers.get(source);
      if (provider === undefined) {
        throw new ContextBuildFailure(
          "MISSING_PROVIDER",
          `No context provider is registered for ${source}`,
        );
      }
      const output = normalizeSourceLoadResult(await provider.load(request));
      const loadedCandidates = output.candidates ?? [];
      if (
        loadedCandidates.some((candidate) => candidate.sourceType !== source)
      ) {
        throw new ContextBuildFailure(
          "INVALID_PROVIDER_OUTPUT",
          `Context provider ${source} returned a candidate for another source`,
        );
      }
      for (const candidate of loadedCandidates) {
        if (references.has(candidate.reference)) {
          throw new ContextBuildFailure(
            "INVALID_PROVIDER_OUTPUT",
            `Context candidate reference ${candidate.reference} is not unique`,
          );
        }
        references.add(candidate.reference);
      }
      candidates.push(...structuredClone(loadedCandidates));
      sourceLoads.push({
        sourceType: source,
        status: output.status,
        candidateCount: loadedCandidates.length,
        ...(output.status === "LOADED"
          ? {}
          : { degradationCode: output.degradation.code }),
      });
      if (output.status !== "LOADED") {
        if (
          output.degradation.sourceType !== undefined &&
          output.degradation.sourceType !== source
        ) {
          throw new ContextBuildFailure(
            "INVALID_PROVIDER_OUTPUT",
            `Context provider ${source} returned degradation for another source`,
          );
        }
        degradations.push({
          ...structuredClone(output.degradation),
          sourceType: source,
        });
      }
    }
    return { candidates, sourceLoads, degradations };
  }

  #select(
    request: ContextRequest,
    loaded: LoadedSources,
    refreshedSources: ReadonlySet<ContextSourceType>,
    reusedReferences: ReadonlySet<string>,
  ): ContextPackage {
    const enabled = new Set(request.enabledSources);
    const selected: ContextItem[] = [];
    const decisions: ContextSelectionDecision[] = [];
    const eligible: ContextCandidate[] = [];
    const sourceUsage = emptyUsage();
    let totalUsage = 0;

    // Security and validity checks intentionally happen before ranking,
    // conflict inspection, token estimation, or content packaging.
    for (const candidate of [...loaded.candidates].sort(
      safeCandidateComparator,
    )) {
      const decisionBase = {
        reference: candidate.reference,
        sourceType: candidate.sourceType,
      } as const;
      if (!enabled.has(candidate.sourceType)) {
        decisions.push({
          ...decisionBase,
          selected: false,
          estimatedTokens: 0,
          reason: "SOURCE_DISABLED",
        });
        continue;
      }
      if (candidate.workspaceId !== request.scope.workspaceId) {
        decisions.push({
          ...decisionBase,
          selected: false,
          estimatedTokens: 0,
          reason: "WRONG_WORKSPACE",
        });
        continue;
      }
      if (candidate.permission !== "ALLOWED") {
        decisions.push({
          ...decisionBase,
          selected: false,
          estimatedTokens: 0,
          reason: "PERMISSION_DENIED",
        });
        continue;
      }
      if (!isCandidateValid(candidate)) {
        decisions.push({
          ...decisionBase,
          selected: false,
          estimatedTokens: 0,
          reason: "INVALID_CANDIDATE",
        });
        continue;
      }
      eligible.push(candidate);
    }

    const initiallyRanked = rankContextCandidates(
      eligible,
      request.requestedAt,
    );
    const conflictAnalysis = analyzeContextConflicts(initiallyRanked);
    const ranked = [...initiallyRanked].sort((left, right) => {
      if (left.candidate.required !== right.candidate.required) {
        return left.candidate.required ? -1 : 1;
      }
      const leftConflict = conflictAnalysis.unresolvedReferences.has(
        left.candidate.reference,
      );
      const rightConflict = conflictAnalysis.unresolvedReferences.has(
        right.candidate.reference,
      );
      if (leftConflict !== rightConflict) return leftConflict ? -1 : 1;
      return compareRankedContextCandidates(left, right);
    });
    const exactSelections = new Map<string, number>();
    const semanticSelections = new Map<string, number>();

    for (const value of ranked) {
      const candidate = value.candidate;
      const estimatedTokens = this.#tokenEstimator.estimate(candidate.content);
      const decisionBase = {
        reference: candidate.reference,
        sourceType: candidate.sourceType,
        estimatedTokens,
        utilityScore: value.utilityScore,
        rankingSignals: structuredClone(value.rankingSignals),
      } as const;
      if (estimatedTokens <= 0) {
        decisions.push({
          ...decisionBase,
          selected: false,
          reason: "INVALID_CANDIDATE",
        });
        continue;
      }
      const supersededBy = conflictAnalysis.supersededBy.get(
        candidate.reference,
      );
      if (supersededBy !== undefined) {
        decisions.push({
          ...decisionBase,
          selected: false,
          reason: "SUPERSEDED_BY_AUTHORITATIVE_FACT",
          supersededBy,
        });
        continue;
      }

      const claimSignature = contextClaimSignature(candidate) ?? "NO_CLAIM";
      const exactKey = `${canonicalDuplicateKey(
        candidate.dedupeKey ?? `${candidate.sourceType}:${candidate.reference}`,
      )}|${claimSignature}`;
      const exactSelection = exactSelections.get(exactKey);
      if (exactSelection !== undefined) {
        mergeSupportingProvenance(selected, exactSelection, candidate);
        decisions.push({
          ...decisionBase,
          selected: false,
          reason: "DUPLICATE",
        });
        continue;
      }
      const semanticKey =
        candidate.semanticKey === undefined
          ? undefined
          : `${canonicalDuplicateKey(candidate.semanticKey)}|${claimSignature}`;
      const semanticSelection =
        semanticKey === undefined
          ? undefined
          : semanticSelections.get(semanticKey);
      if (semanticSelection !== undefined) {
        mergeSupportingProvenance(selected, semanticSelection, candidate);
        decisions.push({
          ...decisionBase,
          selected: false,
          reason: "SEMANTIC_DUPLICATE",
        });
        continue;
      }

      const exceedsSource =
        sourceUsage[candidate.sourceType] + estimatedTokens >
        request.sourceBudgets[candidate.sourceType];
      const exceedsTotal =
        totalUsage + estimatedTokens > request.totalTokenBudget;
      if (candidate.required && (exceedsSource || exceedsTotal)) {
        throw new ContextBuildFailure(
          "REQUIRED_ITEM_EXCEEDS_BUDGET",
          `Required context item ${candidate.reference} exceeds its context budget`,
        );
      }
      if (exceedsSource) {
        decisions.push({
          ...decisionBase,
          selected: false,
          reason: "SOURCE_BUDGET_EXCEEDED",
        });
        continue;
      }
      if (exceedsTotal) {
        decisions.push({
          ...decisionBase,
          selected: false,
          reason: "TOTAL_BUDGET_EXCEEDED",
        });
        continue;
      }

      sourceUsage[candidate.sourceType] += estimatedTokens;
      totalUsage += estimatedTokens;
      const selectedIndex = selected.length;
      selected.push(toContextItem(value, estimatedTokens));
      exactSelections.set(exactKey, selectedIndex);
      if (semanticKey !== undefined) {
        semanticSelections.set(semanticKey, selectedIndex);
      }
      decisions.push({
        ...decisionBase,
        selected: true,
        reason: reusedReferences.has(candidate.reference)
          ? "REUSED"
          : "SELECTED",
      });
    }

    const conflictDegradations: ContextDegradation[] =
      conflictAnalysis.conflicts.some((value) => value.status === "UNRESOLVED")
        ? [
            {
              code: "UNRESOLVED_CONFLICT",
              detailCode: "COMPETING_EVIDENCE",
            },
          ]
        : [];
    const degradations = uniqueDegradations([
      ...(request.plan?.degradations ?? []),
      ...(request.degradations ?? []),
      ...loaded.degradations,
      ...conflictDegradations,
    ]);
    const routing = request.plan?.routes ?? legacyRouting(request);
    const trace: ContextBuildTrace = {
      buildId: request.buildId,
      contextPolicyVersion: request.contextPolicyVersion,
      totalTokenBudget: request.totalTokenBudget,
      usedTokens: totalUsage,
      sourceBudgets: structuredClone(request.sourceBudgets),
      sourceUsage: structuredClone(sourceUsage),
      decisions,
      refreshedSources: [...refreshedSources].sort(sourceComparator),
      builtAt: request.requestedAt,
      routing: structuredClone(routing),
      sourceLoads: structuredClone(loaded.sourceLoads),
      conflicts: structuredClone(conflictAnalysis.conflicts),
      degradations: structuredClone(degradations),
    };

    return {
      buildId: request.buildId,
      contextPolicyVersion: request.contextPolicyVersion,
      scope: structuredClone(request.scope),
      query: request.query,
      items: selected,
      trace,
      ...(request.plan === undefined
        ? {}
        : { plan: structuredClone(request.plan) }),
      conflicts: structuredClone(conflictAnalysis.conflicts),
      degradations: structuredClone(degradations),
    };
  }
}

function normalizeSourceLoadResult(
  value: readonly ContextCandidate[] | ContextSourceLoadResult,
): ContextSourceLoadResult {
  if (Array.isArray(value)) {
    return { status: "LOADED", candidates: value };
  }
  const result = value as ContextSourceLoadResult;
  if (
    result === null ||
    typeof result !== "object" ||
    !["LOADED", "DEGRADED", "UNAVAILABLE"].includes(result.status)
  ) {
    throw new ContextBuildFailure(
      "INVALID_PROVIDER_OUTPUT",
      "A context provider returned an invalid load result",
    );
  }
  if (result.status !== "UNAVAILABLE" && !Array.isArray(result.candidates)) {
    throw new ContextBuildFailure(
      "INVALID_PROVIDER_OUTPUT",
      "A loaded context source must return candidates",
    );
  }
  return result;
}

function legacyRouting(request: ContextRequest): readonly ContextSourceRoute[] {
  return CONTEXT_SOURCE_TYPES.map((source) => ({
    sourceType: source,
    status: request.enabledSources.includes(source) ? "ENABLED" : "DISABLED",
    reason: request.enabledSources.includes(source)
      ? "CORE_CONTEXT"
      : "PLANNER_OMITTED",
    tokenBudget: request.sourceBudgets[source],
    rationaleCodes: [],
  }));
}

function safeCandidateComparator(
  left: ContextCandidate,
  right: ContextCandidate,
): number {
  return (
    sourceComparator(left.sourceType, right.sourceType) ||
    left.reference.localeCompare(right.reference)
  );
}

function sourceComparator(
  left: ContextSourceType,
  right: ContextSourceType,
): number {
  return (SOURCE_ORDER.get(left) ?? 0) - (SOURCE_ORDER.get(right) ?? 0);
}

function sourceLoadComparator(
  left: ContextSourceLoadDecision,
  right: ContextSourceLoadDecision,
): number {
  return sourceComparator(left.sourceType, right.sourceType);
}

function canonicalDuplicateKey(value: string): string {
  return canonicalContextClaimPart(value);
}

function mergeSupportingProvenance(
  selected: ContextItem[],
  selectedIndex: number,
  duplicate: ContextCandidate,
): void {
  const item = selected[selectedIndex]!;
  selected[selectedIndex] = {
    ...item,
    supportingProvenance: uniqueProvenance([
      ...(item.supportingProvenance ?? []),
      duplicate.provenance,
      ...(duplicate.supportingProvenance ?? []),
    ]),
  };
}

function uniqueProvenance(
  values: readonly ContextProvenance[],
): readonly ContextProvenance[] {
  const seen = new Set<string>();
  return values
    .filter((value) => {
      const key = [
        value.module,
        value.entityType,
        value.entityId,
        value.version ?? "",
        value.evidenceReference ?? "",
      ].join(":");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((value) => structuredClone(value));
}

function uniqueDegradations(
  values: readonly ContextDegradation[],
): readonly ContextDegradation[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = [
      value.code,
      value.sourceType ?? "",
      value.reference ?? "",
      value.detailCode ?? "",
    ].join(":");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
