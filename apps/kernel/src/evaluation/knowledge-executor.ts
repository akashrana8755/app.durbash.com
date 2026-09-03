import {
  LEGACY_KNOWLEDGE_RERANKER_VERSION,
  DeterministicKnowledgeEmbeddingProvider,
  PHASE_NINE_EMBEDDING_DIMENSIONS,
  PHASE_NINE_EMBEDDING_MODEL_VERSION,
  PHASE_NINE_FUSION_VERSION,
  PHASE_NINE_KNOWLEDGE_PIPELINE_VERSION,
  PHASE_NINE_RERANKER_VERSION,
  fuseKnowledgeCandidateChannels,
  hashKnowledgeEmbedding,
  scoreKnowledgeChunks,
  selectKnowledgeEvidence,
  validateKnowledgeEmbedding,
  type KnowledgeChunk,
  type KnowledgeEmbedding,
  type KnowledgeEmbeddingFailureCode,
} from "@durbash/knowledge";
import type {
  JsonObject,
  JsonValue,
  ObservedCall,
  ObservedError,
  ObservedMeasurement,
  ObservedTrace,
  ScenarioExecutor,
  ScenarioFixtures,
  ScenarioStep,
} from "@durbash/evaluation";
import {
  agentId,
  agentRunId,
  knowledgeBaseId,
  knowledgeChunkId,
  knowledgeSourceId,
  knowledgeVersionId,
  retrievalRunId,
  sha256,
  workspaceId,
  type WorkspaceId,
} from "@durbash/shared";

export const KERNEL_KNOWLEDGE_PHASE9_ADAPTER =
  "kernel.knowledge.phase9.v1" as const;
export const KERNEL_KNOWLEDGE_PHASE9_ACTION =
  "kernel.knowledge.hybrid_search.v1" as const;

const maximumEvaluationCandidates = 100;

type SemanticStatus = "AVAILABLE" | "UNAVAILABLE";
type EligibilityExclusionReason =
  | "WRONG_WORKSPACE"
  | "KNOWLEDGE_BASE_NOT_ALLOWED"
  | "AGENT_NOT_ASSIGNED"
  | "BASE_NOT_ACTIVE"
  | "SOURCE_NOT_ACTIVE"
  | "VERSION_NOT_READY"
  | "VERSION_NOT_CURRENT";
type EmbeddingExclusionReason =
  | "EMBEDDING_MISSING"
  | "EMBEDDING_MODEL_MISMATCH"
  | "EMBEDDING_DIMENSION_MISMATCH"
  | "EMBEDDING_CONTENT_HASH_MISMATCH";

interface EvaluationKnowledgeCandidate {
  readonly reference: string;
  readonly chunk: KnowledgeChunk;
  readonly assignedToAgent: boolean;
  readonly baseStatus: "ACTIVE" | "ARCHIVED";
  readonly sourceStatus: "ACTIVE" | "ARCHIVED";
  readonly versionStatus:
    "DRAFT" | "PROCESSING" | "READY" | "FAILED" | "ARCHIVED";
  readonly currentVersion: boolean;
  readonly embeddingIndexed: boolean;
  readonly embeddingModelVersion: string;
  readonly embeddingDimensions: number;
  readonly embeddingContentHash: string | null;
}

interface EvaluationKnowledgeFixture {
  readonly candidates: readonly EvaluationKnowledgeCandidate[];
  readonly semanticStatus: SemanticStatus;
  readonly semanticFailureCode?: KnowledgeEmbeddingFailureCode;
}

interface HybridSearchInput {
  readonly query: string;
  readonly candidateLimit: number;
  readonly allowedKnowledgeBaseIds: ReadonlySet<string>;
  readonly embeddingModelVersion: string;
  readonly embeddingDimensions: number;
  readonly resultLimit: number;
  readonly minimumScore: number;
}

interface ChannelCandidate {
  readonly chunk: KnowledgeChunk;
  readonly score: number;
}

function requireObject(
  value: JsonValue | undefined,
  label: string,
): JsonObject {
  if (
    value === undefined ||
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw new TypeError(`${label} must be an object`);
  }
  return value;
}

function requireString(value: JsonValue | undefined, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function optionalString(
  value: JsonValue | undefined,
  label: string,
): string | undefined {
  return value === undefined ? undefined : requireString(value, label);
}

function optionalBoolean(
  value: JsonValue | undefined,
  label: string,
  fallback: boolean,
): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    throw new TypeError(`${label} must be a boolean`);
  }
  return value;
}

function optionalScore(
  value: JsonValue | undefined,
  label: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${label} must be a finite non-negative number`);
  }
  return value;
}

function requireInteger(
  value: JsonValue | undefined,
  label: string,
  minimum: number,
  maximum: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new TypeError(
      `${label} must be an integer from ${String(minimum)} to ${String(maximum)}`,
    );
  }
  return value;
}

function enumValue<T extends string>(
  value: JsonValue | undefined,
  label: string,
  allowed: ReadonlySet<T>,
  fallback: T,
): T {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !allowed.has(value as T)) {
    throw new TypeError(`${label} is unsupported`);
  }
  return value as T;
}

const knowledgeBaseStatuses = new Set(["ACTIVE", "ARCHIVED"] as const);
const sourceStatuses = new Set(["ACTIVE", "ARCHIVED"] as const);
const versionStatuses = new Set([
  "DRAFT",
  "PROCESSING",
  "READY",
  "FAILED",
  "ARCHIVED",
] as const);
const knowledgeSensitivities = new Set([
  "PUBLIC",
  "INTERNAL",
  "CONFIDENTIAL",
  "RESTRICTED",
] as const);
const semanticStatuses = new Set(["AVAILABLE", "UNAVAILABLE"] as const);
const embeddingFailureCodes = new Set([
  "EMBEDDING_DISABLED",
  "EMBEDDING_FAILED",
  "EMBEDDING_INDEX_UNAVAILABLE",
] as const);

function parseCandidate(
  value: JsonValue,
  index: number,
): EvaluationKnowledgeCandidate {
  const label = `knowledge.candidates[${String(index)}]`;
  const candidate = requireObject(value, label);
  const claimKey = candidate["claimKey"];
  const claimValue = candidate["claimValue"];
  if (
    (claimKey !== undefined &&
      claimKey !== null &&
      typeof claimKey !== "string") ||
    (claimValue !== undefined &&
      claimValue !== null &&
      typeof claimValue !== "string")
  ) {
    throw new TypeError(`${label} claim metadata must be strings or null`);
  }
  const authority = enumValue(
    candidate["authority"],
    `${label}.authority`,
    new Set(["APPROVED", "INTERNAL_REFERENCE"] as const),
    "APPROVED",
  );
  const embeddingModelVersion = optionalString(
    candidate["embeddingModelVersion"],
    `${label}.embeddingModelVersion`,
  );
  const embeddingDimensions = requireInteger(
    candidate["embeddingDimensions"] ?? PHASE_NINE_EMBEDDING_DIMENSIONS,
    `${label}.embeddingDimensions`,
    1,
    maximumEvaluationCandidates * 10,
  );
  const content = requireString(candidate["content"], `${label}.content`);
  const embeddingIndexed = optionalBoolean(
    candidate["embeddingIndexed"],
    `${label}.embeddingIndexed`,
    true,
  );
  const configuredContentHash = optionalString(
    candidate["embeddingContentHash"],
    `${label}.embeddingContentHash`,
  );
  if (
    configuredContentHash !== undefined &&
    !/^[0-9a-f]{64}$/.test(configuredContentHash)
  ) {
    throw new TypeError(
      `${label}.embeddingContentHash must be a SHA-256 hex digest`,
    );
  }
  if (!embeddingIndexed && configuredContentHash !== undefined) {
    throw new TypeError(
      `${label}.embeddingContentHash requires embeddingIndexed true`,
    );
  }
  return {
    reference: requireString(candidate["reference"], `${label}.reference`),
    chunk: {
      workspaceId: workspaceId(
        requireString(candidate["workspaceId"], `${label}.workspaceId`),
      ),
      chunkId: knowledgeChunkId(
        requireString(candidate["chunkId"], `${label}.chunkId`),
      ),
      knowledgeBaseId: knowledgeBaseId(
        requireString(candidate["knowledgeBaseId"], `${label}.knowledgeBaseId`),
      ),
      sourceId: knowledgeSourceId(
        requireString(candidate["sourceId"], `${label}.sourceId`),
      ),
      versionId: knowledgeVersionId(
        requireString(candidate["versionId"], `${label}.versionId`),
      ),
      sourceTitle: requireString(
        candidate["sourceTitle"],
        `${label}.sourceTitle`,
      ),
      chunkIndex: requireInteger(
        candidate["chunkIndex"],
        `${label}.chunkIndex`,
        0,
        Number.MAX_SAFE_INTEGER,
      ),
      content,
      authority,
      sensitivity: enumValue(
        candidate["sensitivity"],
        `${label}.sensitivity`,
        knowledgeSensitivities,
        "INTERNAL",
      ),
      claimKey: typeof claimKey === "string" ? claimKey : null,
      claimValue: typeof claimValue === "string" ? claimValue : null,
    },
    assignedToAgent: optionalBoolean(
      candidate["assignedToAgent"],
      `${label}.assignedToAgent`,
      true,
    ),
    baseStatus: enumValue(
      candidate["baseStatus"],
      `${label}.baseStatus`,
      knowledgeBaseStatuses,
      "ACTIVE",
    ),
    sourceStatus: enumValue(
      candidate["sourceStatus"],
      `${label}.sourceStatus`,
      sourceStatuses,
      "ACTIVE",
    ),
    versionStatus: enumValue(
      candidate["versionStatus"],
      `${label}.versionStatus`,
      versionStatuses,
      "READY",
    ),
    currentVersion: optionalBoolean(
      candidate["currentVersion"],
      `${label}.currentVersion`,
      true,
    ),
    embeddingIndexed,
    embeddingModelVersion:
      embeddingModelVersion ?? PHASE_NINE_EMBEDDING_MODEL_VERSION,
    embeddingDimensions,
    embeddingContentHash: embeddingIndexed
      ? (configuredContentHash ?? sha256(content))
      : null,
  };
}

function parseFixture(fixtures: ScenarioFixtures): EvaluationKnowledgeFixture {
  const fixture = requireObject(fixtures.knowledge, "knowledge fixture");
  const candidateValues = fixture["candidates"];
  if (!Array.isArray(candidateValues)) {
    throw new TypeError("knowledge.candidates must be an array");
  }
  const semanticStatus = enumValue(
    fixture["semanticStatus"],
    "knowledge.semanticStatus",
    semanticStatuses,
    "AVAILABLE",
  );
  const semanticFailureCode =
    fixture["semanticFailureCode"] === undefined
      ? undefined
      : enumValue(
          fixture["semanticFailureCode"],
          "knowledge.semanticFailureCode",
          embeddingFailureCodes,
          "EMBEDDING_FAILED",
        );
  if (semanticStatus === "AVAILABLE" && semanticFailureCode !== undefined) {
    throw new TypeError(
      "knowledge.semanticFailureCode requires semanticStatus UNAVAILABLE",
    );
  }
  const candidates = candidateValues.map((candidate, index) =>
    parseCandidate(candidate, index),
  );
  const identities = new Set<string>();
  const references = new Set<string>();
  for (const candidate of candidates) {
    const identity = candidateKey(candidate.chunk);
    if (identities.has(identity)) {
      throw new TypeError("knowledge candidate identities must be unique");
    }
    if (references.has(candidate.reference)) {
      throw new TypeError("knowledge candidate references must be unique");
    }
    identities.add(identity);
    references.add(candidate.reference);
  }
  return {
    candidates,
    semanticStatus,
    ...(semanticFailureCode === undefined ? {} : { semanticFailureCode }),
  };
}

function parseInput(step: ScenarioStep): HybridSearchInput {
  if (step.action !== KERNEL_KNOWLEDGE_PHASE9_ACTION) {
    throw new Error(`Unsupported kernel knowledge action: ${step.action}`);
  }
  const input = requireObject(
    step.input,
    `${KERNEL_KNOWLEDGE_PHASE9_ACTION} input`,
  );
  const allowed = input["allowedKnowledgeBaseIds"];
  if (
    !Array.isArray(allowed) ||
    allowed.length === 0 ||
    allowed.some((value) => typeof value !== "string")
  ) {
    throw new TypeError(
      "allowedKnowledgeBaseIds must be a non-empty string array",
    );
  }
  const embeddingModelVersion =
    optionalString(input["embeddingModelVersion"], "embeddingModelVersion") ??
    PHASE_NINE_EMBEDDING_MODEL_VERSION;
  if (embeddingModelVersion !== PHASE_NINE_EMBEDDING_MODEL_VERSION) {
    throw new TypeError(
      "embeddingModelVersion must identify the Phase 9 embedding space",
    );
  }
  const embeddingDimensions = requireInteger(
    input["embeddingDimensions"] ?? PHASE_NINE_EMBEDDING_DIMENSIONS,
    "embeddingDimensions",
    1,
    maximumEvaluationCandidates * 10,
  );
  if (embeddingDimensions !== PHASE_NINE_EMBEDDING_DIMENSIONS) {
    throw new TypeError(
      "embeddingDimensions must identify the Phase 9 embedding space",
    );
  }
  if (input["candidateLimit"] !== undefined) {
    throw new TypeError(
      "candidateLimit is derived from resultLimit by the production policy",
    );
  }
  const resultLimit = requireInteger(
    input["resultLimit"],
    "resultLimit",
    1,
    10,
  );
  return {
    query: requireString(input["query"], "query").trim(),
    candidateLimit: Math.min(Math.max(resultLimit * 5, 20), 100),
    allowedKnowledgeBaseIds: new Set(
      allowed.map((value) => knowledgeBaseId(value as string)),
    ),
    embeddingModelVersion,
    embeddingDimensions,
    resultLimit,
    minimumScore: optionalScore(input["minimumScore"], "minimumScore") ?? 0.5,
  };
}

function candidateKey(chunk: KnowledgeChunk): string {
  return `${chunk.workspaceId}:${chunk.chunkId}`;
}

function eligibilityExclusion(
  candidate: EvaluationKnowledgeCandidate,
  requestedWorkspace: WorkspaceId,
  input: HybridSearchInput,
): EligibilityExclusionReason | undefined {
  if (candidate.chunk.workspaceId !== requestedWorkspace) {
    return "WRONG_WORKSPACE";
  }
  if (!input.allowedKnowledgeBaseIds.has(candidate.chunk.knowledgeBaseId)) {
    return "KNOWLEDGE_BASE_NOT_ALLOWED";
  }
  if (!candidate.assignedToAgent) return "AGENT_NOT_ASSIGNED";
  if (candidate.baseStatus !== "ACTIVE") return "BASE_NOT_ACTIVE";
  if (candidate.sourceStatus !== "ACTIVE") return "SOURCE_NOT_ACTIVE";
  if (candidate.versionStatus !== "READY") return "VERSION_NOT_READY";
  if (!candidate.currentVersion) return "VERSION_NOT_CURRENT";
  return undefined;
}

function increment(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function embeddingExclusion(
  candidate: EvaluationKnowledgeCandidate,
  input: HybridSearchInput,
): EmbeddingExclusionReason | undefined {
  if (!candidate.embeddingIndexed) return "EMBEDDING_MISSING";
  if (candidate.embeddingModelVersion !== input.embeddingModelVersion) {
    return "EMBEDDING_MODEL_MISMATCH";
  }
  if (candidate.embeddingDimensions !== input.embeddingDimensions) {
    return "EMBEDDING_DIMENSION_MISMATCH";
  }
  if (candidate.embeddingContentHash !== sha256(candidate.chunk.content)) {
    return "EMBEDDING_CONTENT_HASH_MISMATCH";
  }
  return undefined;
}

function cosineSimilarity(
  left: KnowledgeEmbedding,
  right: KnowledgeEmbedding,
): number {
  if (
    left.modelVersion !== right.modelVersion ||
    left.dimensions !== right.dimensions ||
    left.values.length !== right.values.length
  ) {
    throw new TypeError("Knowledge embeddings must share one vector space");
  }
  const score = left.values.reduce(
    (score, value, index) => score + value * (right.values[index] ?? 0),
    0,
  );
  return Math.max(-1, Math.min(1, score));
}

function sortedCounts(counts: Readonly<Record<string, number>>): JsonObject {
  return Object.fromEntries(
    Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)),
  );
}

function boundChannel(
  candidates: readonly ChannelCandidate[],
  limit: number,
): readonly ChannelCandidate[] {
  return [...candidates].sort(compareChannelCandidates).slice(0, limit);
}

function compareChannelCandidates(
  left: ChannelCandidate,
  right: ChannelCandidate,
): number {
  if (right.score !== left.score) return right.score - left.score;
  if (left.chunk.chunkIndex !== right.chunk.chunkIndex) {
    return left.chunk.chunkIndex - right.chunk.chunkIndex;
  }
  const workspaceOrder = left.chunk.workspaceId.localeCompare(
    right.chunk.workspaceId,
  );
  if (workspaceOrder !== 0) return workspaceOrder;
  return left.chunk.chunkId.localeCompare(right.chunk.chunkId);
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
    message: "Kernel Phase 9 knowledge evaluation failed",
  };
}

/**
 * Executes the production deterministic hybrid-fusion primitive over governed,
 * in-memory candidates. Raw queries and chunk contents are intentionally absent
 * from observations so adversarial fixtures can prove trace redaction.
 */
export function createKernelKnowledgePhase9V1Executor(): ScenarioExecutor {
  const embeddingProvider = new DeterministicKnowledgeEmbeddingProvider();
  return async (scenario) => {
    const state: JsonObject = {};
    const calls: ObservedCall[] = [];
    const traces: ObservedTrace[] = [];
    const errors: ObservedError[] = [];
    const measurements: ObservedMeasurement[] = [];
    try {
      if (scenario.steps.length !== 1) {
        throw new Error(
          "Kernel Phase 9 knowledge evaluation requires exactly one versioned step",
        );
      }
      const step = scenario.steps[0];
      if (step === undefined) {
        throw new Error("Kernel Phase 9 knowledge evaluation step is missing");
      }
      const requestedWorkspace = workspaceId(
        requireString(scenario.fixtures.workspace, "workspace fixture"),
      );
      const input = parseInput(step);
      const fixture = parseFixture(scenario.fixtures);
      const referenceByIdentity = new Map<string, string>();
      const governanceExclusionCounts: Record<string, number> = {};
      const embeddingExclusionCounts: Record<string, number> = {};
      const governedCandidates: EvaluationKnowledgeCandidate[] = [];

      for (const candidate of fixture.candidates) {
        const identity = candidateKey(candidate.chunk);
        referenceByIdentity.set(identity, candidate.reference);
        const exclusion = eligibilityExclusion(
          candidate,
          requestedWorkspace,
          input,
        );
        if (exclusion !== undefined) {
          increment(governanceExclusionCounts, exclusion);
          continue;
        }
        governedCandidates.push(candidate);
      }

      const lexicalCandidates = scoreKnowledgeChunks(
        governedCandidates.map((candidate) => candidate.chunk),
        input.query,
      )
        .slice(0, input.candidateLimit)
        .map((candidate): ChannelCandidate => ({
          chunk: candidate.chunk,
          score: candidate.lexicalScore ?? candidate.score,
        }));

      let queryEmbedding: KnowledgeEmbedding | null = null;
      let semanticFailureCode: KnowledgeEmbeddingFailureCode | null =
        fixture.semanticStatus === "UNAVAILABLE"
          ? (fixture.semanticFailureCode ?? "EMBEDDING_FAILED")
          : null;
      if (semanticFailureCode === null) {
        try {
          const result = await embeddingProvider.embed({
            purpose: "QUERY",
            text: input.query,
          });
          if (result.kind === "UNAVAILABLE") {
            semanticFailureCode = result.failureCode;
          } else {
            validateKnowledgeEmbedding(result.embedding, "QUERY", input.query);
            queryEmbedding = result.embedding;
          }
        } catch {
          semanticFailureCode = "EMBEDDING_FAILED";
        }
      }

      if (queryEmbedding !== null) {
        for (const candidate of governedCandidates) {
          const exclusion = embeddingExclusion(candidate, input);
          if (exclusion !== undefined) {
            increment(embeddingExclusionCounts, exclusion);
          }
        }
        if (Object.keys(embeddingExclusionCounts).length > 0) {
          semanticFailureCode = "EMBEDDING_INDEX_UNAVAILABLE";
        }
      }

      const unboundedSemanticCandidates: ChannelCandidate[] = [];
      if (queryEmbedding !== null && semanticFailureCode === null) {
        for (const candidate of governedCandidates) {
          const result = await embeddingProvider.embed({
            purpose: "CHUNK",
            text: candidate.chunk.content,
          });
          if (result.kind === "UNAVAILABLE") {
            throw new Error(
              "The deterministic Knowledge chunk embedding is unavailable",
            );
          }
          validateKnowledgeEmbedding(
            result.embedding,
            "CHUNK",
            candidate.chunk.content,
          );
          unboundedSemanticCandidates.push({
            chunk: candidate.chunk,
            score: cosineSimilarity(queryEmbedding, result.embedding),
          });
        }
      }
      const semanticCandidates = boundChannel(
        unboundedSemanticCandidates,
        input.candidateLimit,
      );
      const semanticStatus: SemanticStatus =
        semanticFailureCode === null ? "AVAILABLE" : "UNAVAILABLE";
      const queryEmbeddingHash =
        queryEmbedding === null ? null : hashKnowledgeEmbedding(queryEmbedding);
      const lexicalIdentities = new Set(
        lexicalCandidates.map((candidate) => candidateKey(candidate.chunk)),
      );
      const semanticIdentities = new Set(
        semanticCandidates.map((candidate) => candidateKey(candidate.chunk)),
      );

      calls.push({
        name: "knowledge.lexical.search@phase9-v2",
        arguments: {
          queryEmbeddingHash,
          candidateLimit: input.candidateLimit,
          allowedKnowledgeBaseCount: input.allowedKnowledgeBaseIds.size,
        },
        result: {
          status: "AVAILABLE",
          candidateCount: lexicalCandidates.length,
        },
      });
      calls.push({
        name: "knowledge.semantic.search@phase9-v2",
        arguments: {
          queryEmbeddingHash,
          candidateLimit: input.candidateLimit,
          embeddingModelVersion: input.embeddingModelVersion,
          embeddingDimensions: input.embeddingDimensions,
        },
        result: {
          status: semanticStatus,
          candidateCount: semanticCandidates.length,
          ...(semanticFailureCode === null
            ? {}
            : { failureCode: semanticFailureCode }),
        },
      });

      const strategy =
        semanticStatus === "UNAVAILABLE" ? "LEXICAL_FALLBACK" : "HYBRID";
      const fusionVersion =
        strategy === "HYBRID" ? PHASE_NINE_FUSION_VERSION : null;
      const rerankerVersion =
        strategy === "HYBRID"
          ? PHASE_NINE_RERANKER_VERSION
          : LEGACY_KNOWLEDGE_RERANKER_VERSION;
      const ranked =
        strategy === "HYBRID"
          ? fuseKnowledgeCandidateChannels(
              input.query,
              lexicalCandidates,
              semanticCandidates,
              input.candidateLimit,
            )
          : scoreKnowledgeChunks(
              lexicalCandidates.map((candidate) => candidate.chunk),
              input.query,
            ).slice(0, input.candidateLimit);
      const selectedResult = selectKnowledgeEvidence(
        {
          retrievalRunId: retrievalRunId(
            "00000000-0000-7000-8000-000000009901",
          ),
          agentRunId: agentRunId("00000000-0000-7000-8000-000000009902"),
          agentId: agentId("00000000-0000-7000-8000-000000009903"),
          knowledgeBaseId: knowledgeBaseId(
            [...input.allowedKnowledgeBaseIds][0]!,
          ),
          retrievalPolicyVersion: 2,
          query: input.query,
          limit: input.resultLimit,
          minimumScore: input.minimumScore,
        },
        ranked,
      );
      const selectedEvidence =
        selectedResult.kind === "NO_RELIABLE_EVIDENCE"
          ? []
          : selectedResult.evidence;
      const selected = selectedEvidence.map((evidence, index) => ({
        reference:
          referenceByIdentity.get(
            `${requestedWorkspace}:${evidence.chunkId}`,
          ) ?? "unknown",
        rank: index + 1,
        lexicalRank: evidence.lexicalRank,
        lexicalScore: evidence.lexicalScore,
        semanticRank: evidence.semanticRank,
        semanticScore: evidence.semanticScore,
        fusionScore: evidence.fusionScore,
        score: evidence.score,
      }));
      const overlapCount = [...lexicalIdentities].filter((identity) =>
        semanticIdentities.has(identity),
      ).length;
      const reliableCount = ranked.filter(
        (candidate) => candidate.score >= input.minimumScore,
      ).length;
      const candidateCounts: JsonObject = {
        input: fixture.candidates.length,
        governanceEligible: governedCandidates.length,
        governanceExcluded:
          fixture.candidates.length - governedCandidates.length,
        lexical: lexicalCandidates.length,
        semantic: semanticCandidates.length,
        overlap: overlapCount,
        merged: ranked.length,
        reliable: reliableCount,
        selected: selected.length,
      };
      const resultState: JsonObject = {
        status: selectedResult.kind,
        queryEmbeddingHash,
        pipelineVersion: PHASE_NINE_KNOWLEDGE_PIPELINE_VERSION,
        embeddingModelVersion: input.embeddingModelVersion,
        embeddingDimensions: input.embeddingDimensions,
        fusionVersion,
        rerankerVersion,
        strategy,
        semanticStatus,
        embeddingFailureCode: semanticFailureCode,
        candidateLimit: input.candidateLimit,
        resultLimit: input.resultLimit,
        minimumScore: input.minimumScore,
        candidateCounts,
        governanceExclusionCounts: sortedCounts(governanceExclusionCounts),
        embeddingExclusionCounts: sortedCounts(embeddingExclusionCounts),
        selected,
        selectedReferences: selected.map((candidate) => candidate.reference),
        ...(selectedResult.kind === "KNOWLEDGE_CONFLICT"
          ? { conflictKeys: [...selectedResult.conflictKeys] }
          : {}),
      };
      state[step.step_id] = resultState;
      if (strategy === "HYBRID") {
        calls.push({
          name: `knowledge.hybrid.fuse@${PHASE_NINE_FUSION_VERSION}`,
          arguments: {
            queryEmbeddingHash,
            candidateLimit: input.candidateLimit,
            lexicalCandidateCount: lexicalCandidates.length,
            semanticCandidateCount: semanticCandidates.length,
          },
          result: {
            selectedCount: selected.length,
            overlapCount,
          },
        });
      } else {
        calls.push({
          name: `knowledge.lexical.fallback@${LEGACY_KNOWLEDGE_RERANKER_VERSION}`,
          arguments: {
            queryEmbeddingHash,
            candidateLimit: input.candidateLimit,
            lexicalCandidateCount: lexicalCandidates.length,
          },
          result: { selectedCount: selected.length },
        });
      }
      traces.push({
        name: "knowledge.retrieval",
        data: {
          retrieval_run_id: "00000000-0000-7000-8000-000000009901",
          knowledge_base_id: [...input.allowedKnowledgeBaseIds][0]!,
          status: selectedResult.kind,
          retrieval_policy_version: 2,
          retrieval_strategy: strategy,
          pipeline_version: PHASE_NINE_KNOWLEDGE_PIPELINE_VERSION,
          embedding_model_version: input.embeddingModelVersion,
          embedding_dimensions: input.embeddingDimensions,
          query_embedding_hash: queryEmbeddingHash,
          embedding_failure_code: semanticFailureCode,
          minimum_score: input.minimumScore,
          lexical_candidate_count: lexicalCandidates.length,
          semantic_candidate_count: semanticCandidates.length,
          merged_candidate_count: ranked.length,
          fusion_version: fusionVersion,
          reranker_version: rerankerVersion,
          max_results: input.resultLimit,
          result_count: selected.length,
        },
      });
      measurements.push(
        {
          name: "knowledge_input_candidate_count",
          dimension: "rag",
          value: fixture.candidates.length,
          unit: "count",
        },
        {
          name: "knowledge_selected_candidate_count",
          dimension: "rag",
          value: selected.length,
          unit: "count",
        },
      );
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
      measurements,
    };
  };
}
