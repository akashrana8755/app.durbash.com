import { sql } from "kysely";

import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  isApplicationFailure,
  knowledgeArtifactId,
  knowledgeBaseId,
  knowledgeChunkId,
  knowledgeIngestionId,
  knowledgeSourceId,
  knowledgeVersionId,
  jobId,
  type IdGenerator,
  type TenantScope,
} from "@durbash/shared";

import type {
  AdmitKnowledgeIngestionInput,
  KnowledgeIngestionAdmission,
  KnowledgeIngestionFence,
  KnowledgeIngestionPublication,
  KnowledgeIngestionRecord,
  KnowledgeIngestionRepository,
  KnowledgeIngestionState,
  KnowledgeIngestionWork,
  KnowledgeSourceAdmissionContext,
} from "../../application/ports/knowledge-ingestion-repository.js";
import {
  hashKnowledgeArtifact,
  validateKnowledgeArtifact,
} from "../../domain/knowledge-ingestion-rules.js";
import { validateKnowledgeEmbedding } from "../../domain/knowledge-embedding-rules.js";
import type {
  KnowledgeArtifact,
  KnowledgeArtifactMediaType,
  ProcessedKnowledgeArtifact,
} from "../../domain/knowledge-ingestion.js";
import type {
  KnowledgeAuthority,
  KnowledgeSensitivity,
  KnowledgeSourceType,
} from "../../domain/knowledge.js";

interface AdmissionRow {
  ingestion_run_id: string;
  source_id: string;
  document_version_id: string;
  artifact_id: string;
  job_id: string;
  ingestion_status: string;
  replayed: boolean;
}

interface IngestionRow {
  ingestion_run_id: string;
  knowledge_base_id: string;
  source_id: string;
  document_version_id: string;
  source_type: string;
  pipeline_version: string;
  status: string;
  chunk_count: string | number;
  instruction_like_pattern_count: string | number;
  failure_code: string | null;
  submitted_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
  updated_at: Date;
  corpus_generation: string | number | null;
}

interface SourceRow {
  knowledge_base_id: string;
  source_id: string;
  source_type: string;
  title: string;
  status: string;
  sensitivity: string;
  authority: string;
  audience: string[];
  effective_from: Date | null;
  effective_until: Date | null;
  metadata: unknown;
}

interface BeginRow {
  ingestion_run_id: string;
  source_id: string;
  document_version_id: string;
  artifact_id: string;
  knowledge_base_id: string;
  source_type: string;
  media_type: string;
  artifact_content: Uint8Array | null;
  artifact_content_hash: string;
  pipeline_version: string;
  parser_version: string;
  source_metadata: unknown;
  artifact_metadata: unknown;
  authority: string;
  sensitivity: string;
  audience: string[];
  effective_from: Date | null;
  effective_until: Date | null;
  ingestion_status: string;
}

interface PublicationRow {
  published: boolean;
  corpus_generation: string | number;
}

interface FailureRow {
  terminalized: boolean;
  ingestion_status: string;
}

export class PostgresKnowledgeIngestionRepository implements KnowledgeIngestionRepository {
  constructor(private readonly ids: IdGenerator) {}

  async admit(
    scope: TenantScope,
    input: AdmitKnowledgeIngestionInput,
  ): Promise<KnowledgeIngestionAdmission> {
    try {
      const result = await sql<AdmissionRow>`
        SELECT *
        FROM knowledge.admit_ingestion(
          ${scope.workspaceId}::uuid,
          ${input.knowledgeBaseId}::uuid,
          ${input.sourceId}::uuid,
          ${input.sourceType},
          ${input.title},
          ${input.sensitivity},
          ${input.authority},
          ${input.audience}::text[],
          ${input.effectiveFrom}::timestamptz,
          ${input.effectiveUntil}::timestamptz,
          ${JSON.stringify(input.sourceMetadata)}::jsonb,
          ${JSON.stringify(input.artifactMetadata)}::jsonb,
          ${input.artifact.mediaType},
          ${Buffer.from(input.artifact.bytes)}::bytea,
          ${input.artifactHash},
          ${input.pipelineVersion},
          ${input.jobMaxAttempts},
          ${input.outboxMaxAttempts},
          ${input.traceId}
        )
      `.execute(tenantDatabase(scope));
      const row = requireSingleRow(result.rows, "admission");
      return {
        ingestionId: knowledgeIngestionId(row.ingestion_run_id),
        sourceId: knowledgeSourceId(row.source_id),
        versionId: knowledgeVersionId(row.document_version_id),
        artifactId: knowledgeArtifactId(row.artifact_id),
        jobId: jobId(row.job_id),
        status: parseState(row.ingestion_status),
        replayed: row.replayed,
      };
    } catch (error) {
      throw mapAdmissionError(error);
    }
  }

  async get(
    scope: TenantScope,
    ingestionIdValue: Parameters<KnowledgeIngestionRepository["get"]>[1],
  ): Promise<KnowledgeIngestionRecord | null> {
    const result = await sql<IngestionRow>`
      SELECT run.ingestion_run_id,
             run.knowledge_base_id,
             run.source_id,
             run.document_version_id,
             source.source_type,
             run.pipeline_version,
             run.status,
             run.chunk_count,
             run.instruction_like_pattern_count,
             run.failure_code,
             run.submitted_at,
             run.started_at,
             run.completed_at,
             run.updated_at,
             run.corpus_generation
      FROM knowledge.ingestion_runs AS run
      JOIN knowledge.sources AS source
        ON source.workspace_id = run.workspace_id
       AND source.source_id = run.source_id
      WHERE run.workspace_id = ${scope.workspaceId}::uuid
        AND run.ingestion_run_id = ${ingestionIdValue}::uuid
      LIMIT 1
    `.execute(tenantDatabase(scope));
    const row = result.rows[0];
    return row === undefined ? null : mapIngestion(row);
  }

  async getSource(
    scope: TenantScope,
    sourceIdValue: Parameters<KnowledgeIngestionRepository["getSource"]>[1],
  ): Promise<KnowledgeSourceAdmissionContext | null> {
    const result = await sql<SourceRow>`
      SELECT knowledge_base_id,
             source_id,
             source_type,
             title,
             status,
             sensitivity,
             authority,
             audience,
             effective_from,
             effective_until,
             metadata
      FROM knowledge.sources
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND source_id = ${sourceIdValue}::uuid
      LIMIT 1
    `.execute(tenantDatabase(scope));
    const row = result.rows[0];
    if (row === undefined) return null;
    if (row.status !== "ACTIVE" && row.status !== "ARCHIVED") {
      throw persistedContractFailure("source status");
    }
    return {
      knowledgeBaseId: knowledgeBaseId(row.knowledge_base_id),
      sourceId: knowledgeSourceId(row.source_id),
      sourceType: parseSourceType(row.source_type),
      title: row.title,
      status: row.status,
      sensitivity: parseSensitivity(row.sensitivity),
      authority: parseAuthority(row.authority),
      audience: Object.freeze([...row.audience]),
      effectiveFrom: row.effective_from,
      effectiveUntil: row.effective_until,
      sourceMetadata: asRecord(row.metadata, "source metadata"),
    };
  }

  async begin(
    scope: TenantScope,
    fence: KnowledgeIngestionFence,
  ): Promise<KnowledgeIngestionWork> {
    try {
      const result = await sql<BeginRow>`
        SELECT *
        FROM knowledge.begin_ingestion(
          ${scope.workspaceId}::uuid,
          ${fence.ingestionId}::uuid,
          ${fence.jobId}::uuid,
          ${fence.workerId},
          ${fence.leaseVersion}::bigint
        )
      `.execute(tenantDatabase(scope));
      const row = requireSingleRow(result.rows, "processing admission");
      const state = parseState(row.ingestion_status);
      if (state === "READY" || state === "FAILED") {
        const record = await this.get(scope, fence.ingestionId);
        if (record === null || record.status !== state) {
          throw persistedContractFailure("terminal ingestion replay");
        }
        return { kind: state, record };
      }
      if (state !== "PROCESSING" || row.artifact_content === null) {
        throw persistedContractFailure("processing ingestion");
      }
      const artifact: KnowledgeArtifact = {
        sourceType: parseSourceType(row.source_type),
        mediaType: parseMediaType(row.media_type),
        bytes: Uint8Array.from(row.artifact_content),
      };
      validateKnowledgeArtifact(artifact);
      if (hashKnowledgeArtifact(artifact.bytes) !== row.artifact_content_hash) {
        throw persistedContractFailure("artifact hash");
      }
      return {
        kind: "PROCESS",
        sourceId: knowledgeSourceId(row.source_id),
        versionId: knowledgeVersionId(row.document_version_id),
        artifact,
        artifactHash: row.artifact_content_hash,
        pipelineVersion: row.pipeline_version,
      };
    } catch (error) {
      throw mapWorkerDatabaseError(error, "begin");
    }
  }

  async publish(
    scope: TenantScope,
    fence: KnowledgeIngestionFence,
    artifact: ProcessedKnowledgeArtifact,
    outboxMaxAttempts: number,
  ): Promise<KnowledgeIngestionPublication> {
    validatePublicationArtifact(artifact);
    const chunks = artifact.chunks.map((chunk) => ({
      chunkId: knowledgeChunkId(this.ids.next()),
      ordinal: chunk.chunkIndex,
      content: chunk.content,
      contentHash: chunk.contentHash,
      tokenCount: chunk.tokenCount,
      metadata: publicationMetadata(chunk),
      embedding: chunk.embedding.values,
    }));
    try {
      const result = await sql<PublicationRow>`
        SELECT *
        FROM knowledge.publish_ingestion(
          ${scope.workspaceId}::uuid,
          ${fence.ingestionId}::uuid,
          ${fence.jobId}::uuid,
          ${fence.workerId},
          ${fence.leaseVersion}::bigint,
          ${artifact.normalizedContent},
          ${artifact.processedContentHash},
          ${artifact.parserVersion},
          ${artifact.normalizerVersion},
          ${artifact.chunkerVersion},
          ${artifact.chunks[0]?.embedding.modelVersion ?? ""},
          ${artifact.chunks[0]?.embedding.dimensions ?? 0},
          ${JSON.stringify(chunks)}::jsonb,
          ${artifact.diagnostics.instructionLikeContentCount},
          ${outboxMaxAttempts}
        )
      `.execute(tenantDatabase(scope));
      const row = requireSingleRow(result.rows, "publication");
      return {
        published: row.published,
        corpusGeneration: safeCount(
          row.corpus_generation,
          "corpus generation",
          1,
        ),
      };
    } catch (error) {
      throw mapWorkerDatabaseError(error, "publish");
    }
  }

  async fail(
    scope: TenantScope,
    fence: KnowledgeIngestionFence,
    input: Parameters<KnowledgeIngestionRepository["fail"]>[2],
  ): Promise<boolean> {
    try {
      const result = await sql<FailureRow>`
        SELECT *
        FROM knowledge.fail_ingestion(
          ${scope.workspaceId}::uuid,
          ${fence.ingestionId}::uuid,
          ${fence.jobId}::uuid,
          ${fence.workerId},
          ${fence.leaseVersion}::bigint,
          ${input.failureCode},
          ${JSON.stringify(input.safeDetail)}::jsonb,
          ${input.terminal}
        )
      `.execute(tenantDatabase(scope));
      const row = requireSingleRow(result.rows, "failure recording");
      parseState(row.ingestion_status);
      return row.terminalized;
    } catch (error) {
      throw mapWorkerDatabaseError(error, "fail");
    }
  }
}

function mapIngestion(row: IngestionRow): KnowledgeIngestionRecord {
  const status = parseState(row.status);
  const failureCode = row.failure_code;
  if ((status === "FAILED") !== (failureCode !== null)) {
    throw persistedContractFailure("failure status");
  }
  return {
    ingestionId: knowledgeIngestionId(row.ingestion_run_id),
    knowledgeBaseId: knowledgeBaseId(row.knowledge_base_id),
    sourceId: knowledgeSourceId(row.source_id),
    versionId: knowledgeVersionId(row.document_version_id),
    sourceType: parseSourceType(row.source_type),
    pipelineVersion: row.pipeline_version,
    status,
    chunkCount: safeCount(row.chunk_count, "chunk count"),
    instructionLikePatternCount: safeCount(
      row.instruction_like_pattern_count,
      "instruction-like pattern count",
    ),
    failureCode,
    submittedAt: requireDate(row.submitted_at, "submitted time"),
    startedAt: nullableDate(row.started_at, "started time"),
    completedAt: nullableDate(row.completed_at, "completed time"),
    updatedAt: requireDate(row.updated_at, "updated time"),
    corpusGeneration:
      row.corpus_generation === null
        ? null
        : safeCount(row.corpus_generation, "corpus generation", 1),
  };
}

function publicationMetadata(
  chunk: ProcessedKnowledgeArtifact["chunks"][number],
): Readonly<Record<string, unknown>> {
  const locations = chunk.locations.map(compactLocation);
  const selected =
    locations.length <= 8
      ? locations
      : [...locations.slice(0, 7), locations[locations.length - 1]];
  return {
    sourceLocations: selected,
    locationCount: locations.length,
    locationsTruncated: selected.length !== locations.length,
    instructionLikeContentCount: chunk.instructionLikeContentCount,
  };
}

function compactLocation(
  location: ProcessedKnowledgeArtifact["chunks"][number]["locations"][number],
): Readonly<Record<string, unknown>> {
  if (location.kind !== "MARKDOWN") return location;
  return {
    ...location,
    headingPath: location.headingPath
      .slice(-4)
      .map((heading) => heading.slice(0, 128)),
  };
}

function parseState(value: string): KnowledgeIngestionState {
  if (
    value === "QUEUED" ||
    value === "PROCESSING" ||
    value === "READY" ||
    value === "FAILED"
  ) {
    return value;
  }
  throw persistedContractFailure("ingestion status");
}

function parseSourceType(value: string): KnowledgeSourceType {
  if (
    value === "TEXT" ||
    value === "MARKDOWN" ||
    value === "PDF" ||
    value === "MANUAL_FAQ"
  ) {
    return value;
  }
  throw persistedContractFailure("source type");
}

function parseMediaType(value: string): KnowledgeArtifactMediaType {
  if (
    value === "text/plain" ||
    value === "text/markdown" ||
    value === "application/pdf" ||
    value === "application/json"
  ) {
    return value;
  }
  throw persistedContractFailure("artifact media type");
}

function parseSensitivity(value: string): KnowledgeSensitivity {
  if (
    value === "PUBLIC" ||
    value === "INTERNAL" ||
    value === "CONFIDENTIAL" ||
    value === "RESTRICTED"
  ) {
    return value;
  }
  throw persistedContractFailure("source sensitivity");
}

function parseAuthority(value: string): KnowledgeAuthority {
  if (value === "APPROVED" || value === "INTERNAL_REFERENCE") return value;
  throw persistedContractFailure("source authority");
}

function asRecord(
  value: unknown,
  description: string,
): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw persistedContractFailure(description);
  }
  return value as Readonly<Record<string, unknown>>;
}

function requireSingleRow<T>(rows: readonly T[], operation: string): T {
  if (rows.length !== 1 || rows[0] === undefined) {
    throw persistedContractFailure(`${operation} result`);
  }
  return rows[0];
}

function safeCount(
  value: string | number,
  description: string,
  minimum = 0,
): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw persistedContractFailure(description);
  }
  return parsed;
}

function requireDate(value: Date, description: string): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw persistedContractFailure(description);
  }
  return value;
}

function nullableDate(value: Date | null, description: string): Date | null {
  return value === null ? null : requireDate(value, description);
}

function persistedContractFailure(description: string): Error {
  return applicationFailure({
    code: "KNOWLEDGE_INGESTION_PERSISTED_CONTRACT_INVALID",
    category: "INTERNAL",
    retryable: false,
    safeMessage: `The persisted Knowledge ${description} is invalid`,
  });
}

function mapAdmissionError(error: unknown): Error {
  if (isApplicationFailureLike(error)) return error;
  const code = databaseErrorCode(error);
  if (code === "42501") {
    return applicationFailure({
      code: "KNOWLEDGE_WRITE_NOT_AUTHORIZED",
      category: "AUTHORIZATION",
      retryable: false,
      safeMessage: "Knowledge ingestion is not authorized",
    });
  }
  if (code === "23505" || code === "55000" || code === "40001") {
    return applicationFailure({
      code: "KNOWLEDGE_INGESTION_CONFLICT",
      category: "CONFLICT",
      retryable: code === "40001",
      safeMessage: "The Knowledge ingestion conflicts with current state",
    });
  }
  if (code === "22023" || code === "23514") {
    return applicationFailure({
      code: "KNOWLEDGE_INGESTION_INVALID",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The Knowledge ingestion request is invalid",
    });
  }
  return applicationFailure({
    code: "KNOWLEDGE_INGESTION_ADMISSION_FAILED",
    category: "INTERNAL",
    retryable: true,
    safeMessage: "Knowledge ingestion could not be admitted",
  });
}

function mapWorkerDatabaseError(error: unknown, operation: string): Error {
  if (isApplicationFailureLike(error)) return error;
  const code = databaseErrorCode(error);
  if (code === "40001") {
    return applicationFailure({
      code: "KNOWLEDGE_INGESTION_LEASE_LOST",
      category: "DEPENDENCY",
      retryable: true,
      safeMessage: "The Knowledge ingestion lease is no longer current",
    });
  }
  if (code === "22023" || code === "23514" || code === "55000") {
    return applicationFailure({
      code: "KNOWLEDGE_INGESTION_STATE_INVALID",
      category: "INTERNAL",
      retryable: false,
      safeMessage: `Knowledge ingestion ${operation} failed validation`,
    });
  }
  return applicationFailure({
    code: "KNOWLEDGE_INGESTION_DATABASE_FAILED",
    category: "DEPENDENCY",
    retryable: true,
    safeMessage: `Knowledge ingestion ${operation} could not be persisted`,
  });
}

function databaseErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return null;
  }
  return typeof error.code === "string" ? error.code : null;
}

function isApplicationFailureLike(error: unknown): error is Error {
  return isApplicationFailure(error);
}

function validatePublicationArtifact(
  artifact: ProcessedKnowledgeArtifact,
): void {
  if (
    artifact.chunks.length === 0 ||
    artifact.chunks.length !== artifact.diagnostics.chunkCount
  ) {
    throw persistedContractFailure("publication chunk count");
  }
  let instructionLikeContentCount = 0;
  for (const [index, chunk] of artifact.chunks.entries()) {
    if (chunk.chunkIndex !== index) {
      throw persistedContractFailure("publication chunk ordinal");
    }
    try {
      validateKnowledgeEmbedding(chunk.embedding, "CHUNK", chunk.content);
    } catch {
      throw persistedContractFailure("publication embedding");
    }
    instructionLikeContentCount += chunk.instructionLikeContentCount;
  }
  if (
    instructionLikeContentCount !==
    artifact.diagnostics.instructionLikeContentCount
  ) {
    throw persistedContractFailure("publication diagnostics");
  }
}
