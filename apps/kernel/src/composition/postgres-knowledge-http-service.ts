import { Value } from "@sinclair/typebox/value";
import { sql } from "kysely";

import {
  SubmitKnowledgeIngestionResponseSchema,
  type KnowledgeIngestionStatus,
  type KnowledgeSubmissionContent,
  type SubmitKnowledgeIngestionResponse,
  type SubmitKnowledgeSourceRequest,
  type SubmitKnowledgeVersionRequest,
} from "@durbash/contracts";
import type {
  IdempotencyRecord,
  IdempotencyReservation,
  IdempotencyStore,
} from "@durbash/infra";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  MAX_KNOWLEDGE_ARTIFACT_BYTES,
  PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION,
  encodeManualFaqArtifact,
  hashKnowledgeArtifact,
  validateKnowledgeArtifact,
  type KnowledgeArtifact,
  type KnowledgeIngestionRecord,
  type KnowledgeIngestionRepository,
  type KnowledgeSourceAdmissionContext,
} from "@durbash/knowledge";
import {
  applicationFailure,
  knowledgeBaseId,
  knowledgeSourceId,
  sha256,
  type ActorContext,
  type Clock,
  type IdGenerator,
  type KnowledgeSourceId,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";

import type { KnowledgeHttpService } from "../knowledge/index.js";

const DEFAULT_KNOWLEDGE_AUDIENCE = Object.freeze(["ASSIGNED_KNOWLEDGE_BASE"]);
const HTTP_IDEMPOTENCY_LEASE_MS = 30_000;
const HTTP_IDEMPOTENCY_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

interface PreparedArtifact {
  readonly artifact: KnowledgeArtifact;
  readonly artifactHash: string;
  readonly artifactMetadata: Readonly<Record<string, unknown>>;
}

export class PostgresKnowledgeHttpService implements KnowledgeHttpService {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly idempotency: IdempotencyStore,
    private readonly repository: KnowledgeIngestionRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly options: {
      readonly jobMaxAttempts: number;
      readonly outboxMaxAttempts: number;
    },
  ) {}

  submitSource(
    actor: ActorContext,
    idempotencyKey: string,
    request: SubmitKnowledgeSourceRequest,
  ): Promise<SubmitKnowledgeIngestionResponse> {
    assertIdempotencyKey(idempotencyKey);
    const prepared = prepareArtifact(request.content);
    const effectiveWindow = parseEffectiveWindow(
      request.effectiveFrom,
      request.effectiveUntil,
    );
    const title = normalizeTitle(request.title);
    const requestHash = sha256({
      command: "knowledge.source.create@1",
      request,
    });

    return this.unitOfWork.withActor(actor, async (scope) => {
      const reservation = await this.reserve(
        scope,
        actor,
        "knowledge.source.create@1",
        idempotencyKey,
        requestHash,
      );
      const replay = replaySubmission(reservation);
      if (replay !== null) return replay;

      const admission = await this.repository.admit(scope, {
        knowledgeBaseId: knowledgeBaseId(request.knowledgeBaseId),
        sourceId: knowledgeSourceId(this.ids.next()),
        sourceType: prepared.artifact.sourceType,
        title,
        sensitivity: request.sensitivity,
        authority: request.authority,
        audience: request.audience ?? DEFAULT_KNOWLEDGE_AUDIENCE,
        effectiveFrom: effectiveWindow.from,
        effectiveUntil: effectiveWindow.until,
        sourceMetadata: {},
        artifact: prepared.artifact,
        artifactMetadata: prepared.artifactMetadata,
        artifactHash: prepared.artifactHash,
        pipelineVersion: PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION,
        jobMaxAttempts: this.options.jobMaxAttempts,
        outboxMaxAttempts: this.options.outboxMaxAttempts,
        traceId: actor.traceId,
      });
      const record = await this.requireIngestion(scope, admission.ingestionId);
      const response: SubmitKnowledgeIngestionResponse = {
        ingestion: publicIngestion(record),
        replayed: admission.replayed,
      };
      if (!admission.replayed) {
        await writeAdmissionAudit(scope, actor, admission, record);
      }
      await this.complete(
        scope,
        actor,
        "knowledge.source.create@1",
        idempotencyKey,
        requestHash,
        record.ingestionId,
        response,
      );
      return response;
    });
  }

  submitVersion(
    actor: ActorContext,
    requestedSourceId: KnowledgeSourceId,
    idempotencyKey: string,
    request: SubmitKnowledgeVersionRequest,
  ): Promise<SubmitKnowledgeIngestionResponse> {
    assertIdempotencyKey(idempotencyKey);
    const prepared = prepareArtifact(request.content);
    const requestHash = sha256({
      command: "knowledge.source.version.submit@1",
      sourceId: requestedSourceId,
      request,
    });

    return this.unitOfWork.withActor(actor, async (scope) => {
      const reservation = await this.reserve(
        scope,
        actor,
        "knowledge.source.version.submit@1",
        idempotencyKey,
        requestHash,
      );
      const replay = replaySubmission(reservation);
      if (replay !== null) return replay;

      const source = await this.repository.getSource(scope, requestedSourceId);
      if (source === null || source.status === "ARCHIVED") {
        throw applicationFailure({
          code: "KNOWLEDGE_SOURCE_NOT_FOUND",
          category: "NOT_FOUND",
          retryable: false,
          safeMessage: "The Knowledge source was not found",
        });
      }
      assertSourceType(source, prepared.artifact.sourceType);
      const admission = await this.repository.admit(scope, {
        knowledgeBaseId: source.knowledgeBaseId,
        sourceId: source.sourceId,
        sourceType: source.sourceType,
        title: source.title,
        sensitivity: source.sensitivity,
        authority: source.authority,
        audience: source.audience,
        effectiveFrom: source.effectiveFrom,
        effectiveUntil: source.effectiveUntil,
        sourceMetadata: source.sourceMetadata,
        artifact: prepared.artifact,
        artifactMetadata: prepared.artifactMetadata,
        artifactHash: prepared.artifactHash,
        pipelineVersion: PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION,
        jobMaxAttempts: this.options.jobMaxAttempts,
        outboxMaxAttempts: this.options.outboxMaxAttempts,
        traceId: actor.traceId,
      });
      const record = await this.requireIngestion(scope, admission.ingestionId);
      const response: SubmitKnowledgeIngestionResponse = {
        ingestion: publicIngestion(record),
        replayed: admission.replayed,
      };
      if (!admission.replayed) {
        await writeAdmissionAudit(scope, actor, admission, record);
      }
      await this.complete(
        scope,
        actor,
        "knowledge.source.version.submit@1",
        idempotencyKey,
        requestHash,
        record.ingestionId,
        response,
      );
      return response;
    });
  }

  getIngestion(
    actor: ActorContext,
    ingestionId: Parameters<KnowledgeHttpService["getIngestion"]>[1],
  ): Promise<KnowledgeIngestionStatus> {
    return this.unitOfWork.withActor(actor, async (scope) =>
      publicIngestion(await this.requireIngestion(scope, ingestionId)),
    );
  }

  private async requireIngestion(
    scope: TenantScope,
    ingestionId: Parameters<KnowledgeHttpService["getIngestion"]>[1],
  ): Promise<KnowledgeIngestionRecord> {
    const record = await this.repository.get(scope, ingestionId);
    if (record === null) {
      throw applicationFailure({
        code: "KNOWLEDGE_INGESTION_NOT_FOUND",
        category: "NOT_FOUND",
        retryable: false,
        safeMessage: "The Knowledge ingestion was not found",
      });
    }
    return record;
  }

  private reserve(
    scope: TenantScope,
    actor: ActorContext,
    commandScope: string,
    idempotencyKey: string,
    requestHash: string,
  ): Promise<IdempotencyReservation> {
    const now = this.clock.now();
    return this.idempotency.reserve(scope, {
      scope: commandScope,
      idempotencyKey,
      requestHash,
      leaseOwner: `request:${actor.requestId}`,
      leaseUntil: new Date(now.getTime() + HTTP_IDEMPOTENCY_LEASE_MS),
      expiresAt: new Date(now.getTime() + HTTP_IDEMPOTENCY_RETENTION_MS),
    });
  }

  private async complete(
    scope: TenantScope,
    actor: ActorContext,
    commandScope: string,
    idempotencyKey: string,
    requestHash: string,
    resultReference: string,
    responseBody: SubmitKnowledgeIngestionResponse,
  ): Promise<void> {
    const completed = await this.idempotency.complete(scope, {
      scope: commandScope,
      idempotencyKey,
      requestHash,
      leaseOwner: `request:${actor.requestId}`,
      status: "SUCCEEDED",
      resultReference,
      responseStatus: 202,
      responseBody,
    });
    if (!completed) {
      throw applicationFailure({
        code: "IDEMPOTENCY_LOST",
        category: "CONFLICT",
        retryable: true,
        safeMessage: "The command lease was lost before completion",
      });
    }
  }
}

function prepareArtifact(
  content: KnowledgeSubmissionContent,
): PreparedArtifact {
  let artifact: KnowledgeArtifact;
  let artifactMetadata: Readonly<Record<string, unknown>> = {};
  switch (content.sourceType) {
    case "TEXT":
      artifact = {
        sourceType: content.sourceType,
        mediaType: "text/plain",
        bytes: new TextEncoder().encode(content.text),
      };
      break;
    case "MARKDOWN":
      artifact = {
        sourceType: content.sourceType,
        mediaType: "text/markdown",
        bytes: new TextEncoder().encode(content.markdown),
      };
      break;
    case "PDF": {
      const bytes = decodeCanonicalBase64(content.artifactBase64);
      artifact = {
        sourceType: content.sourceType,
        mediaType: content.mediaType,
        bytes,
      };
      artifactMetadata =
        content.fileName === undefined ? {} : { fileName: content.fileName };
      break;
    }
    case "MANUAL_FAQ":
      artifact = {
        sourceType: content.sourceType,
        mediaType: "application/json",
        bytes: encodeManualFaqArtifact(content.entries),
      };
      break;
  }
  validateKnowledgeArtifact(artifact);
  return {
    artifact,
    artifactHash: hashKnowledgeArtifact(artifact.bytes),
    artifactMetadata,
  };
}

function decodeCanonicalBase64(value: string): Uint8Array {
  if (
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(
      value,
    )
  ) {
    throw invalidPdfEncoding();
  }
  const decoded = Buffer.from(value, "base64");
  if (
    decoded.byteLength === 0 ||
    decoded.byteLength > MAX_KNOWLEDGE_ARTIFACT_BYTES ||
    decoded.toString("base64") !== value
  ) {
    throw invalidPdfEncoding();
  }
  return Uint8Array.from(decoded);
}

function invalidPdfEncoding(): Error {
  return applicationFailure({
    code: "KNOWLEDGE_PDF_ENCODING_INVALID",
    category: "VALIDATION",
    retryable: false,
    safeMessage:
      "The PDF artifact must be canonical base64 within the size limit",
  });
}

function parseEffectiveWindow(
  fromValue: string | undefined,
  untilValue: string | undefined,
): { readonly from: Date | null; readonly until: Date | null } {
  const from = parseOptionalDate(fromValue);
  const until = parseOptionalDate(untilValue);
  if (from !== null && until !== null && until.getTime() <= from.getTime()) {
    throw applicationFailure({
      code: "KNOWLEDGE_EFFECTIVE_WINDOW_INVALID",
      category: "VALIDATION",
      retryable: false,
      safeMessage:
        "The Knowledge effective-until time must follow effective-from",
    });
  }
  return { from, until };
}

function parseOptionalDate(value: string | undefined): Date | null {
  if (value === undefined) return null;
  const parts =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/u.exec(
      value,
    );
  if (parts === null || !hasValidCalendarParts(parts)) {
    throw invalidEffectiveTime();
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw invalidEffectiveTime();
  }
  return new Date(milliseconds);
}

function hasValidCalendarParts(parts: RegExpExecArray): boolean {
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const hour = Number(parts[4]);
  const minute = Number(parts[5]);
  const second = Number(parts[6]);
  const offsetHour = Number(parts[7] ?? 0);
  const offsetMinute = Number(parts[8] ?? 0);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31,
    leapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ][month - 1];
  return (
    year >= 1 &&
    daysInMonth !== undefined &&
    day >= 1 &&
    day <= daysInMonth &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    offsetHour <= 23 &&
    offsetMinute <= 59
  );
}

function invalidEffectiveTime(): Error {
  return applicationFailure({
    code: "KNOWLEDGE_EFFECTIVE_TIME_INVALID",
    category: "VALIDATION",
    retryable: false,
    safeMessage: "The Knowledge effective time is invalid",
  });
}

function normalizeTitle(value: string): string {
  const normalized = value.normalize("NFKC").trim();
  if (normalized.length === 0 || Buffer.byteLength(normalized, "utf8") > 512) {
    throw applicationFailure({
      code: "KNOWLEDGE_TITLE_INVALID",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The Knowledge source title is invalid",
    });
  }
  return normalized;
}

function assertIdempotencyKey(value: string): void {
  if (
    value.length === 0 ||
    value.length > 128 ||
    Array.from(value).some((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint <= 31 || codePoint === 127;
    })
  ) {
    throw applicationFailure({
      code: "IDEMPOTENCY_KEY_INVALID",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The idempotency key is invalid",
    });
  }
}

function assertSourceType(
  source: KnowledgeSourceAdmissionContext,
  submitted: KnowledgeArtifact["sourceType"],
): void {
  if (source.sourceType !== submitted) {
    throw applicationFailure({
      code: "KNOWLEDGE_SOURCE_TYPE_MISMATCH",
      category: "CONFLICT",
      retryable: false,
      safeMessage: "A Knowledge source version must keep its source type",
    });
  }
}

function publicIngestion(
  record: KnowledgeIngestionRecord,
): KnowledgeIngestionStatus {
  return {
    ingestionId: record.ingestionId,
    knowledgeBaseId: record.knowledgeBaseId,
    sourceId: record.sourceId,
    versionId: record.versionId,
    sourceType: record.sourceType,
    pipelineVersion: record.pipelineVersion,
    status: record.status,
    chunkCount: record.chunkCount,
    instructionLikePatternCount: record.instructionLikePatternCount,
    failureCode: record.failureCode,
    submittedAt: record.submittedAt.toISOString(),
    startedAt: record.startedAt?.toISOString() ?? null,
    completedAt: record.completedAt?.toISOString() ?? null,
    updatedAt: record.updatedAt.toISOString(),
    corpusGeneration: record.corpusGeneration,
  } as KnowledgeIngestionStatus;
}

function replaySubmission(
  reservation: IdempotencyReservation,
): SubmitKnowledgeIngestionResponse | null {
  const record = replayRecord(reservation);
  if (record === null) return null;
  if (
    record.responseStatus !== 202 ||
    !Value.Check(SubmitKnowledgeIngestionResponseSchema, record.responseBody) ||
    record.responseBody.ingestion.ingestionId !== record.resultReference
  ) {
    throw missingIdempotencyResult();
  }
  return { ...record.responseBody, replayed: true };
}

function replayRecord(
  reservation: IdempotencyReservation,
): IdempotencyRecord | null {
  switch (reservation.kind) {
    case "ACQUIRED":
      return null;
    case "CONFLICT":
      throw applicationFailure({
        code: "IDEMPOTENCY_CONFLICT",
        category: "CONFLICT",
        retryable: false,
        safeMessage: "The idempotency key was used for a different request",
      });
    case "IN_PROGRESS":
      throw applicationFailure({
        code: "IDEMPOTENCY_IN_PROGRESS",
        category: "CONFLICT",
        retryable: true,
        safeMessage: "The idempotent command is already in progress",
      });
    case "REPLAY":
      if (reservation.record.resultReference === null) {
        throw missingIdempotencyResult();
      }
      return reservation.record;
  }
}

function missingIdempotencyResult(): Error {
  return applicationFailure({
    code: "IDEMPOTENCY_RESULT_MISSING",
    category: "INTERNAL",
    retryable: false,
    safeMessage: "The earlier command result is unavailable",
  });
}

async function writeAdmissionAudit(
  scope: TenantScope,
  actor: ActorContext,
  admission: Awaited<ReturnType<KnowledgeIngestionRepository["admit"]>>,
  record: KnowledgeIngestionRecord,
): Promise<void> {
  await sql`
    INSERT INTO audit.audit_events (
      workspace_id,
      actor_type,
      actor_principal_id,
      action,
      target_type,
      target_id,
      request_id,
      correlation_id,
      after_state,
      metadata
    ) VALUES (
      ${scope.workspaceId}::uuid,
      ${actor.principalType},
      ${actor.principalId}::uuid,
      'knowledge.ingestion.submitted',
      'knowledge_ingestion',
      ${admission.ingestionId},
      ${actor.requestId},
      ${actor.traceId},
      ${JSON.stringify({
        knowledgeBaseId: record.knowledgeBaseId,
        sourceId: admission.sourceId,
        versionId: admission.versionId,
        artifactId: admission.artifactId,
        jobId: admission.jobId,
        sourceType: record.sourceType,
        pipelineVersion: record.pipelineVersion,
        status: record.status,
      })}::jsonb,
      ${JSON.stringify({ authenticationMethod: actor.authenticationMethod })}::jsonb
    )
  `.execute(tenantDatabase(scope));
}
