import type {
  JobId,
  KnowledgeArtifactId,
  KnowledgeBaseId,
  KnowledgeIngestionId,
  KnowledgeSourceId,
  KnowledgeVersionId,
  TenantScope,
  TraceId,
} from "@durbash/shared";

import type {
  KnowledgeArtifact,
  KnowledgeIngestionFailureCode,
  ProcessedKnowledgeArtifact,
} from "../../domain/knowledge-ingestion.js";
import type {
  KnowledgeAuthority,
  KnowledgeSensitivity,
  KnowledgeSourceType,
} from "../../domain/knowledge.js";

export const KNOWLEDGE_INGESTION_QUEUE = "knowledge-ingestion";
export const KNOWLEDGE_INGESTION_JOB_TYPE = "knowledge.source.ingest";
export const KNOWLEDGE_INGESTION_JOB_PAYLOAD_VERSION = 1;

export type KnowledgeIngestionState =
  "QUEUED" | "PROCESSING" | "READY" | "FAILED";

export interface KnowledgeIngestionRecord {
  readonly ingestionId: KnowledgeIngestionId;
  readonly knowledgeBaseId: KnowledgeBaseId;
  readonly sourceId: KnowledgeSourceId;
  readonly versionId: KnowledgeVersionId;
  readonly sourceType: KnowledgeSourceType;
  readonly pipelineVersion: string;
  readonly status: KnowledgeIngestionState;
  readonly chunkCount: number;
  readonly instructionLikePatternCount: number;
  readonly failureCode: string | null;
  readonly submittedAt: Date;
  readonly startedAt: Date | null;
  readonly completedAt: Date | null;
  readonly updatedAt: Date;
  readonly corpusGeneration: number | null;
}

export interface KnowledgeSourceAdmissionContext {
  readonly knowledgeBaseId: KnowledgeBaseId;
  readonly sourceId: KnowledgeSourceId;
  readonly sourceType: KnowledgeSourceType;
  readonly title: string;
  readonly status: "ACTIVE" | "ARCHIVED";
  readonly sensitivity: KnowledgeSensitivity;
  readonly authority: KnowledgeAuthority;
  readonly audience: readonly string[];
  readonly effectiveFrom: Date | null;
  readonly effectiveUntil: Date | null;
  readonly sourceMetadata: Readonly<Record<string, unknown>>;
}

export interface AdmitKnowledgeIngestionInput {
  readonly knowledgeBaseId: KnowledgeBaseId;
  readonly sourceId: KnowledgeSourceId;
  readonly sourceType: KnowledgeSourceType;
  readonly title: string;
  readonly sensitivity: KnowledgeSensitivity;
  readonly authority: KnowledgeAuthority;
  readonly audience: readonly string[];
  readonly effectiveFrom: Date | null;
  readonly effectiveUntil: Date | null;
  readonly sourceMetadata: Readonly<Record<string, unknown>>;
  readonly artifact: KnowledgeArtifact;
  readonly artifactMetadata: Readonly<Record<string, unknown>>;
  readonly artifactHash: string;
  readonly pipelineVersion: string;
  readonly jobMaxAttempts: number;
  readonly outboxMaxAttempts: number;
  readonly traceId: TraceId;
}

export interface KnowledgeIngestionAdmission {
  readonly ingestionId: KnowledgeIngestionId;
  readonly sourceId: KnowledgeSourceId;
  readonly versionId: KnowledgeVersionId;
  readonly artifactId: KnowledgeArtifactId;
  readonly jobId: JobId;
  readonly status: KnowledgeIngestionState;
  readonly replayed: boolean;
}

export interface KnowledgeIngestionFence {
  readonly ingestionId: KnowledgeIngestionId;
  readonly jobId: JobId;
  readonly workerId: string;
  readonly leaseVersion: number;
}

export type KnowledgeIngestionWork =
  | {
      readonly kind: "PROCESS";
      readonly sourceId: KnowledgeSourceId;
      readonly versionId: KnowledgeVersionId;
      readonly artifact: KnowledgeArtifact;
      readonly artifactHash: string;
      readonly pipelineVersion: string;
    }
  | {
      readonly kind: "READY";
      readonly record: KnowledgeIngestionRecord;
    }
  | {
      readonly kind: "FAILED";
      readonly record: KnowledgeIngestionRecord;
    };

export interface KnowledgeIngestionPublication {
  readonly published: boolean;
  readonly corpusGeneration: number;
}

export interface KnowledgeIngestionRepository {
  admit(
    scope: TenantScope,
    input: AdmitKnowledgeIngestionInput,
  ): Promise<KnowledgeIngestionAdmission>;

  get(
    scope: TenantScope,
    ingestionId: KnowledgeIngestionId,
  ): Promise<KnowledgeIngestionRecord | null>;

  getSource(
    scope: TenantScope,
    sourceId: KnowledgeSourceId,
  ): Promise<KnowledgeSourceAdmissionContext | null>;

  begin(
    scope: TenantScope,
    fence: KnowledgeIngestionFence,
  ): Promise<KnowledgeIngestionWork>;

  publish(
    scope: TenantScope,
    fence: KnowledgeIngestionFence,
    artifact: ProcessedKnowledgeArtifact,
    outboxMaxAttempts: number,
  ): Promise<KnowledgeIngestionPublication>;

  fail(
    scope: TenantScope,
    fence: KnowledgeIngestionFence,
    input: {
      readonly failureCode:
        KnowledgeIngestionFailureCode | "KNOWLEDGE_INGESTION_FAILED";
      readonly safeDetail: Readonly<Record<string, unknown>>;
      readonly terminal: boolean;
    },
  ): Promise<boolean>;
}
