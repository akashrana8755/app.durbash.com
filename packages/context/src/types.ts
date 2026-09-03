import type {
  AgentId,
  AgentRunId,
  ContactId,
  ContextBuildId,
  ConversationId,
  WorkspaceId,
} from "@durbash/shared";

export const CONTEXT_SOURCE_TYPES = [
  "SYSTEM_POLICY",
  "AGENT_CONFIG",
  "CONVERSATION",
  "CRM",
  "MEMORY",
  "KNOWLEDGE",
  "TOOL_RESULT",
] as const;

export type ContextSourceType = (typeof CONTEXT_SOURCE_TYPES)[number];

export type ContextAuthority =
  | "POLICY"
  | "AUTHORITATIVE"
  | "CURATED"
  | "REFERENCE"
  | "USER_PROVIDED"
  | "DERIVED";

export type ContextSensitivity =
  "PUBLIC" | "INTERNAL" | "CONFIDENTIAL" | "RESTRICTED";

export type ContextFreshness = "CURRENT" | "RECENT" | "HISTORICAL" | "UNKNOWN";

export type ContextExecutionPath = "FAST" | "DEEP";

export const CONTEXT_CRM_FIELDS = [
  "display_name",
  "contact_version",
  "opportunity_stage",
  "budget_max",
  "preferred_location",
  "preferred_channel",
  "property_type",
  "purchase_timeline",
  "selected_property_reference",
] as const;

export type ContextCrmField = (typeof CONTEXT_CRM_FIELDS)[number];

export type ContextRationaleCode =
  | "TRIVIAL_ACKNOWLEDGEMENT"
  | "SIMPLE_CONTINUATION"
  | "NON_TRIVIAL_REQUEST"
  | "QUESTION_REQUIRES_CONTEXT"
  | "ACTION_REQUESTED"
  | "BUSINESS_FACT_REQUIRED"
  | "PRIOR_CONTEXT_REQUIRED"
  | "AMBIGUOUS_REFERENCE"
  | "REFERENCE_RESOLVED"
  | "CRM_IDENTITY_REQUIRED"
  | "CRM_FIELDS_REQUIRED"
  | "MEMORY_RETRIEVAL_REQUIRED"
  | "KNOWLEDGE_RETRIEVAL_REQUIRED"
  | "TOOL_RESULTS_REQUIRED";

export type ContextRoutingStatus =
  "ENABLED" | "DISABLED" | "PERMISSION_DENIED" | "UNAVAILABLE";

export type ContextRoutingReason =
  | "CORE_CONTEXT"
  | "FAST_PATH_IDENTITY"
  | "PLANNER_SELECTED"
  | "PLANNER_OMITTED"
  | "SOURCE_PERMISSION_DENIED"
  | "SOURCE_UNAVAILABLE";

export type ContextDegradationCode =
  | "REFERENCE_UNRESOLVED"
  | "REFERENCE_AMBIGUOUS"
  | "QUERY_TRUNCATED"
  | "SOURCE_PERMISSION_DENIED"
  | "SOURCE_UNAVAILABLE"
  | "SOURCE_PARTIAL_RESULT"
  | "UNRESOLVED_CONFLICT";

export type ContextClaim =
  | {
      /** Stable, domain-owned claim identity such as `contact.budget_max`. */
      readonly key: string;
      /** Raw provider value. It is hashed before entering a ContextItem. */
      readonly value: string;
      readonly valueHash?: never;
    }
  | {
      readonly key: string;
      /** Used when rebuilding from an already sanitized ContextItem. */
      readonly valueHash: string;
      readonly value?: never;
    };

export interface ContextClaimProjection {
  readonly key: string;
  readonly valueHash: string;
}

export interface ContextProvenance {
  readonly module: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly version?: string;
  readonly evidenceReference?: string;
}

export interface ContextCandidate {
  /** Stable reference used for tracing and deterministic ordering. */
  readonly reference: string;
  readonly workspaceId: WorkspaceId;
  readonly sourceType: ContextSourceType;
  readonly sourceId: string;
  readonly content: string;
  readonly authority: ContextAuthority;
  readonly sensitivity: ContextSensitivity;
  readonly provenance: ContextProvenance;
  readonly permission: "ALLOWED" | "DENIED";
  readonly required: boolean;
  /** Larger values win. Keep source implementations deterministic. */
  readonly priority: number;
  /** Optional normalized score in the inclusive range 0..1. */
  readonly relevanceScore?: number;
  readonly observedAt?: string;
  readonly freshness?: ContextFreshness;
  readonly confidence?: number;
  /** Exact duplicate identity, normally derived from source evidence. */
  readonly dedupeKey?: string;
  /** Caller-provided semantic identity for equivalent evidence. */
  readonly semanticKey?: string;
  /** Optional normalized fact used for deterministic conflict analysis. */
  readonly claim?: ContextClaim;
  /** Additional evidence folded into the same semantic candidate. */
  readonly supportingProvenance?: readonly ContextProvenance[];
}

export interface ContextRankingSignals {
  readonly authority: number;
  readonly freshness: number;
  readonly confidence: number;
  readonly relevance: number;
  readonly priority: number;
  readonly utility: number;
}

export interface ContextItem {
  readonly reference: string;
  readonly sourceType: ContextSourceType;
  readonly sourceId: string;
  readonly content: string;
  readonly authority: ContextAuthority;
  readonly sensitivity: ContextSensitivity;
  readonly provenance: ContextProvenance;
  readonly required: boolean;
  readonly priority: number;
  readonly estimatedTokens: number;
  readonly relevanceScore?: number;
  readonly observedAt?: string;
  readonly freshness?: ContextFreshness;
  readonly confidence?: number;
  readonly dedupeKey?: string;
  readonly semanticKey?: string;
  readonly claim?: ContextClaimProjection;
  readonly utilityScore?: number;
  readonly rankingSignals?: ContextRankingSignals;
  readonly supportingProvenance?: readonly ContextProvenance[];
}

export interface ContextScope {
  readonly workspaceId: WorkspaceId;
  readonly agentId: AgentId;
  readonly agentRunId: AgentRunId;
  readonly conversationId: ConversationId;
  readonly contactId?: ContactId;
}

export type ContextSourceBudgets = Readonly<Record<ContextSourceType, number>>;

export interface ContextPlannerMessage {
  readonly content: string;
  readonly sequence?: number;
}

export interface ContextKnownReference {
  readonly kind: "PROPERTY" | "CONTACT" | "OPPORTUNITY" | "OTHER";
  readonly value: string;
  readonly aliases?: readonly string[];
}

export interface ContextReferenceResolution {
  readonly mention: string;
  readonly status: "EXPLICIT" | "RESOLVED" | "AMBIGUOUS" | "UNRESOLVED";
  readonly reference?: string;
  readonly candidateReferences?: readonly string[];
  readonly source?: "QUERY" | "KNOWN_REFERENCE" | "RECENT_CONVERSATION";
}

export interface ContextQueryRewrite {
  readonly originalQuery: string;
  readonly rewrittenQuery: string;
  readonly resolutions: readonly ContextReferenceResolution[];
  readonly truncated: boolean;
  /** True when the bounded resolution trace omitted additional references. */
  readonly resolutionsTruncated: boolean;
}

export interface ContextDegradation {
  readonly code: ContextDegradationCode;
  readonly sourceType?: ContextSourceType;
  readonly reference?: string;
  /** A bounded machine code, never free-form hidden reasoning. */
  readonly detailCode?: string;
}

export interface ContextSourceRoute {
  readonly sourceType: ContextSourceType;
  readonly status: ContextRoutingStatus;
  readonly reason: ContextRoutingReason;
  readonly query?: string;
  readonly crmFields?: readonly ContextCrmField[];
  readonly tokenBudget: number;
  readonly rationaleCodes: readonly ContextRationaleCode[];
}

export interface ContextPlan {
  readonly version: "phase2-context-plan-v1";
  readonly planner: "DETERMINISTIC";
  readonly path: ContextExecutionPath;
  readonly originalQuery: string;
  readonly rewrittenQuery: string;
  readonly referenceResolutions: readonly ContextReferenceResolution[];
  readonly rationaleCodes: readonly ContextRationaleCode[];
  readonly routes: readonly ContextSourceRoute[];
  readonly enabledSources: readonly ContextSourceType[];
  readonly totalTokenBudget: number;
  readonly sourceBudgets: ContextSourceBudgets;
  readonly degradations: readonly ContextDegradation[];
}

export interface ContextPlannerInput {
  readonly query: string;
  readonly recentConversation?: readonly ContextPlannerMessage[];
  readonly knownReferences?: readonly ContextKnownReference[];
  readonly maximumTokenBudget?: number;
  readonly availableSources?: readonly ContextSourceType[];
  readonly sourceAccess?: Readonly<
    Partial<Record<ContextSourceType, "ALLOWED" | "DENIED" | "UNAVAILABLE">>
  >;
  readonly includeToolResults?: boolean;
}

export interface ContextRequest {
  readonly buildId: ContextBuildId;
  readonly scope: ContextScope;
  readonly query: string;
  readonly contextPolicyVersion: string;
  readonly enabledSources: readonly ContextSourceType[];
  readonly totalTokenBudget: number;
  readonly sourceBudgets: ContextSourceBudgets;
  readonly requestedAt: string;
  /** Optional Phase 2 plan. Legacy callers can continue without one. */
  readonly plan?: ContextPlan;
  readonly degradations?: readonly ContextDegradation[];
}

export type ContextExclusionReason =
  | "PERMISSION_DENIED"
  | "WRONG_WORKSPACE"
  | "SOURCE_DISABLED"
  | "INVALID_CANDIDATE"
  | "DUPLICATE"
  | "SEMANTIC_DUPLICATE"
  | "SUPERSEDED_BY_AUTHORITATIVE_FACT"
  | "SOURCE_BUDGET_EXCEEDED"
  | "TOTAL_BUDGET_EXCEEDED";

export interface ContextSelectionDecision {
  readonly reference: string;
  readonly sourceType: ContextSourceType;
  readonly selected: boolean;
  readonly estimatedTokens: number;
  readonly reason: "SELECTED" | "REUSED" | ContextExclusionReason;
  readonly utilityScore?: number;
  readonly rankingSignals?: ContextRankingSignals;
  readonly supersededBy?: string;
}

export interface ContextConflictEvidence {
  readonly reference: string;
  readonly sourceType: ContextSourceType;
  /** SHA-256 of the canonical claim key/value; raw values stay out of trace. */
  readonly claimValueHash: string;
  readonly authority: ContextAuthority;
  readonly freshness: ContextFreshness;
  readonly confidence: number;
  readonly provenance: ContextProvenance;
}

export interface ContextConflict {
  readonly claimKey: string;
  readonly status: "RESOLVED" | "UNRESOLVED";
  readonly evidence: readonly ContextConflictEvidence[];
  readonly winnerReference?: string;
  readonly supersededReferences: readonly string[];
  readonly resolutionReason:
    "CURRENT_AUTHORITATIVE_FACT" | "COMPETING_EVIDENCE";
}

export interface ContextSourceLoadDecision {
  readonly sourceType: ContextSourceType;
  readonly status: "LOADED" | "DEGRADED" | "UNAVAILABLE";
  readonly candidateCount: number;
  readonly degradationCode?: ContextDegradationCode;
}

export interface ContextBuildTrace {
  readonly buildId: ContextBuildId;
  readonly contextPolicyVersion: string;
  readonly totalTokenBudget: number;
  readonly usedTokens: number;
  readonly sourceBudgets: ContextSourceBudgets;
  readonly sourceUsage: ContextSourceBudgets;
  readonly decisions: readonly ContextSelectionDecision[];
  readonly refreshedSources: readonly ContextSourceType[];
  readonly builtAt: string;
  readonly routing?: readonly ContextSourceRoute[];
  readonly sourceLoads?: readonly ContextSourceLoadDecision[];
  readonly conflicts?: readonly ContextConflict[];
  readonly degradations?: readonly ContextDegradation[];
}

export interface ContextPackage {
  readonly buildId: ContextBuildId;
  readonly contextPolicyVersion: string;
  readonly scope: ContextScope;
  readonly query: string;
  readonly items: readonly ContextItem[];
  readonly trace: ContextBuildTrace;
  readonly plan?: ContextPlan;
  readonly conflicts?: readonly ContextConflict[];
  readonly degradations?: readonly ContextDegradation[];
}

export type ContextSourceLoadResult =
  | {
      readonly status: "LOADED";
      readonly candidates: readonly ContextCandidate[];
    }
  | {
      readonly status: "DEGRADED";
      readonly candidates: readonly ContextCandidate[];
      readonly degradation: ContextDegradation;
    }
  | {
      readonly status: "UNAVAILABLE";
      readonly candidates?: readonly [];
      readonly degradation: ContextDegradation;
    };

export interface ContextSourceProvider {
  readonly sourceType: ContextSourceType;
  load(
    request: ContextRequest,
  ): Promise<readonly ContextCandidate[] | ContextSourceLoadResult>;
}

export interface TokenEstimator {
  estimate(text: string): number;
}
