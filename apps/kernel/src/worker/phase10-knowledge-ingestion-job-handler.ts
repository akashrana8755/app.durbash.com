import type { ClaimedJob, JobHandler } from "@durbash/infra";
import {
  KNOWLEDGE_INGESTION_JOB_PAYLOAD_VERSION,
  KNOWLEDGE_INGESTION_JOB_TYPE,
  KNOWLEDGE_INGESTION_QUEUE,
  PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION,
  hashKnowledgeArtifact,
  type KnowledgeArtifactProcessor,
  type KnowledgeIngestionFailureCode,
  type KnowledgeIngestionFence,
  type KnowledgeIngestionRecord,
  type KnowledgeIngestionRepository,
  type ProcessedKnowledgeArtifact,
} from "@durbash/knowledge";
import {
  applicationFailure,
  isApplicationFailure,
  knowledgeIngestionId,
  knowledgeSourceId,
  knowledgeVersionId,
  type ActorContext,
  type ApplicationFailure,
  type KnowledgeIngestionId,
  type KnowledgeSourceId,
  type KnowledgeVersionId,
  type TenantUnitOfWork,
} from "@durbash/shared";

type KnowledgeIngestionWorkerRepository = Pick<
  KnowledgeIngestionRepository,
  "begin" | "publish" | "fail"
>;

type KnowledgeIngestionProcessor = Pick<KnowledgeArtifactProcessor, "process">;

type IngestionStage = "BEGIN" | "PROCESS" | "PUBLISH";

interface ParsedKnowledgeIngestionJob {
  readonly ingestionId: KnowledgeIngestionId;
  readonly sourceId: KnowledgeSourceId;
  readonly versionId: KnowledgeVersionId;
}

const INGESTION_FAILURE_CODES: ReadonlySet<string> =
  new Set<KnowledgeIngestionFailureCode>([
    "KNOWLEDGE_ARTIFACT_EMPTY",
    "KNOWLEDGE_ARTIFACT_TOO_LARGE",
    "KNOWLEDGE_ARTIFACT_MEDIA_TYPE_MISMATCH",
    "KNOWLEDGE_ARTIFACT_INVALID_UTF8",
    "KNOWLEDGE_MANUAL_FAQ_INVALID",
    "KNOWLEDGE_MANUAL_FAQ_LIMIT_EXCEEDED",
    "KNOWLEDGE_PDF_INVALID",
    "KNOWLEDGE_PDF_ENCRYPTED",
    "KNOWLEDGE_PDF_PAGE_LIMIT_EXCEEDED",
    "KNOWLEDGE_PDF_HAS_NO_EXTRACTABLE_TEXT",
    "KNOWLEDGE_EXTRACTED_CONTENT_EMPTY",
    "KNOWLEDGE_EXTRACTED_CONTENT_TOO_LARGE",
    "KNOWLEDGE_SECTION_LIMIT_EXCEEDED",
    "KNOWLEDGE_CHUNK_LIMIT_EXCEEDED",
    "KNOWLEDGE_INVALID_CHUNK_SIZE",
    "KNOWLEDGE_EXTRACTOR_NOT_CONFIGURED",
    "KNOWLEDGE_EXTRACTOR_CONTRACT_VIOLATION",
    "KNOWLEDGE_INGESTION_EMBEDDING_UNAVAILABLE",
    "KNOWLEDGE_INGESTION_EMBEDDING_FAILED",
  ]);

export class Phase10KnowledgeIngestionJobHandler implements JobHandler {
  readonly queueName = KNOWLEDGE_INGESTION_QUEUE;
  readonly jobType = KNOWLEDGE_INGESTION_JOB_TYPE;
  readonly payloadVersion = KNOWLEDGE_INGESTION_JOB_PAYLOAD_VERSION;

  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly repository: KnowledgeIngestionWorkerRepository,
    private readonly processor: KnowledgeIngestionProcessor,
    private readonly jobMaxAttempts: number,
    private readonly outboxMaxAttempts: number,
  ) {
    if (!isPositiveSafeInteger(jobMaxAttempts)) {
      throw new Error("Knowledge ingestion job max attempts must be positive");
    }
    if (!isPositiveSafeInteger(outboxMaxAttempts)) {
      throw new Error(
        "Knowledge ingestion outbox max attempts must be positive",
      );
    }
  }

  async handle(
    job: ClaimedJob,
    actor: ActorContext,
    signal?: AbortSignal,
  ): Promise<Readonly<Record<string, unknown>>> {
    const requested = parseKnowledgeIngestionJob(job);
    if (actor.workspaceId !== job.workspaceId) {
      throw ingestionWorkerFailure(
        "KNOWLEDGE_INGESTION_ACTOR_SCOPE_INVALID",
        "The Knowledge ingestion worker scope is invalid",
      );
    }

    const fence: KnowledgeIngestionFence = {
      ingestionId: requested.ingestionId,
      jobId: job.jobId,
      workerId: job.leaseOwner,
      leaseVersion: job.leaseVersion,
    };
    let stage: IngestionStage = "BEGIN";
    let terminalReplay = false;

    try {
      throwIfAborted(signal);
      const work = await this.unitOfWork.withActor(actor, (scope) =>
        this.repository.begin(scope, fence),
      );

      if (work.kind === "READY") {
        terminalReplay = true;
        validateTerminalRecord(work.record, requested, "READY");
        if (
          work.record.corpusGeneration === null ||
          work.record.chunkCount < 1
        ) {
          throw ingestionContractFailure("ready ingestion result");
        }
        return {
          ingestionId: work.record.ingestionId,
          sourceId: work.record.sourceId,
          documentVersionId: work.record.versionId,
          status: "READY",
          replayed: true,
          chunkCount: work.record.chunkCount,
          instructionLikePatternCount: work.record.instructionLikePatternCount,
          corpusGeneration: work.record.corpusGeneration,
        };
      }

      if (work.kind === "FAILED") {
        terminalReplay = true;
        validateTerminalRecord(work.record, requested, "FAILED");
        if (
          work.record.failureCode === null ||
          work.record.corpusGeneration !== null ||
          work.record.chunkCount !== 0
        ) {
          throw ingestionContractFailure("failed ingestion result");
        }
        return failedHandlerResult(
          requested,
          boundedFailureReason(work.record.failureCode),
          true,
          work.record.instructionLikePatternCount,
        );
      }

      validateProcessingWork(work, requested);
      stage = "PROCESS";
      throwIfAborted(signal);
      // Extraction, normalization, chunking, and embedding intentionally run
      // after the begin transaction has closed. Source bytes never cross into
      // a long-lived database transaction.
      const processed = await this.processor.process(work.artifact);
      throwIfAborted(signal);
      validateProcessedArtifact(
        processed,
        work.artifactHash,
        work.artifact.sourceType,
      );

      stage = "PUBLISH";
      const publication = await this.unitOfWork.withActor(actor, (scope) =>
        this.repository.publish(
          scope,
          fence,
          processed,
          this.outboxMaxAttempts,
        ),
      );

      return {
        ingestionId: requested.ingestionId,
        sourceId: requested.sourceId,
        documentVersionId: requested.versionId,
        status: "READY",
        published: publication.published,
        replayed: !publication.published,
        chunkCount: processed.diagnostics.chunkCount,
        instructionLikePatternCount:
          processed.diagnostics.instructionLikeContentCount,
        corpusGeneration: publication.corpusGeneration,
      };
    } catch (error) {
      const failure = safeWorkerFailure(error, signal);
      if (!terminalReplay) {
        const terminal =
          !failure.retryable || job.attemptCount >= this.jobMaxAttempts;
        const terminalized = await this.unitOfWork.withActor(actor, (scope) =>
          this.repository.fail(scope, fence, {
            failureCode: persistedFailureCode(failure.code),
            safeDetail: {
              stage,
              reason: boundedFailureReason(failure.code),
              retryable: failure.retryable,
              attempt: job.attemptCount,
            },
            terminal,
          }),
        );
        if (terminalized !== terminal) {
          throw ingestionContractFailure("failure transition");
        }
        if (terminalized) {
          return failedHandlerResult(
            requested,
            persistedFailureCode(failure.code),
            false,
          );
        }
      }
      throw failure;
    }
  }
}

function parseKnowledgeIngestionJob(
  job: ClaimedJob,
): ParsedKnowledgeIngestionJob {
  const payloadKeys = Object.keys(job.payload).sort();
  if (
    job.queueName !== KNOWLEDGE_INGESTION_QUEUE ||
    job.jobType !== KNOWLEDGE_INGESTION_JOB_TYPE ||
    job.payloadVersion !== KNOWLEDGE_INGESTION_JOB_PAYLOAD_VERSION ||
    payloadKeys.length !== 3 ||
    payloadKeys[0] !== "documentVersionId" ||
    payloadKeys[1] !== "ingestionId" ||
    payloadKeys[2] !== "sourceId" ||
    typeof job.payload["ingestionId"] !== "string" ||
    typeof job.payload["sourceId"] !== "string" ||
    typeof job.payload["documentVersionId"] !== "string" ||
    job.leaseOwner.trim() === "" ||
    !isPositiveSafeInteger(job.leaseVersion) ||
    !isPositiveSafeInteger(job.attemptCount)
  ) {
    throw invalidJobFailure();
  }

  try {
    const ingestionId = knowledgeIngestionId(job.payload["ingestionId"]);
    const sourceId = knowledgeSourceId(job.payload["sourceId"]);
    const versionId = knowledgeVersionId(job.payload["documentVersionId"]);
    if (job.partitionKey !== sourceId) throw invalidJobFailure();
    return { ingestionId, sourceId, versionId };
  } catch {
    throw invalidJobFailure();
  }
}

function validateTerminalRecord(
  record: KnowledgeIngestionRecord,
  requested: ParsedKnowledgeIngestionJob,
  status: "READY" | "FAILED",
): void {
  if (
    record.ingestionId !== requested.ingestionId ||
    record.sourceId !== requested.sourceId ||
    record.versionId !== requested.versionId ||
    record.status !== status ||
    record.pipelineVersion !== PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION
  ) {
    throw ingestionContractFailure("terminal ingestion result");
  }
}

function validateProcessingWork(
  work: Extract<
    Awaited<ReturnType<KnowledgeIngestionWorkerRepository["begin"]>>,
    { readonly kind: "PROCESS" }
  >,
  requested: ParsedKnowledgeIngestionJob,
): void {
  if (
    work.sourceId !== requested.sourceId ||
    work.versionId !== requested.versionId ||
    work.pipelineVersion !== PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION ||
    hashKnowledgeArtifact(work.artifact.bytes) !== work.artifactHash
  ) {
    throw ingestionContractFailure("processing admission");
  }
}

function validateProcessedArtifact(
  processed: ProcessedKnowledgeArtifact,
  artifactHash: string,
  sourceType: ProcessedKnowledgeArtifact["sourceType"],
): void {
  if (
    processed.pipelineVersion !== PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION ||
    processed.artifactHash !== artifactHash ||
    processed.sourceType !== sourceType
  ) {
    throw ingestionContractFailure("processed artifact");
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) {
    throw applicationFailure({
      code: "KNOWLEDGE_INGESTION_ABORTED",
      category: "DEPENDENCY",
      retryable: true,
      safeMessage:
        "Knowledge ingestion was interrupted while the worker drained",
    });
  }
}

function safeWorkerFailure(
  error: unknown,
  signal?: AbortSignal,
): ApplicationFailure {
  if (signal?.aborted === true) {
    return applicationFailure({
      code: "KNOWLEDGE_INGESTION_ABORTED",
      category: "DEPENDENCY",
      retryable: true,
      safeMessage:
        "Knowledge ingestion was interrupted while the worker drained",
    });
  }
  if (isApplicationFailure(error)) return error;
  return applicationFailure({
    code: "KNOWLEDGE_INGESTION_FAILED",
    category: "INTERNAL",
    retryable: false,
    safeMessage: "Knowledge ingestion failed",
  });
}

function persistedFailureCode(
  code: string,
): KnowledgeIngestionFailureCode | "KNOWLEDGE_INGESTION_FAILED" {
  return INGESTION_FAILURE_CODES.has(code)
    ? (code as KnowledgeIngestionFailureCode)
    : "KNOWLEDGE_INGESTION_FAILED";
}

function boundedFailureReason(code: string | null): string {
  return code !== null && /^[A-Z][A-Z0-9_]{0,127}$/u.test(code)
    ? code
    : "KNOWLEDGE_INGESTION_FAILED";
}

function failedHandlerResult(
  requested: ParsedKnowledgeIngestionJob,
  failureCode: string,
  replayed: boolean,
  instructionLikePatternCount = 0,
): Readonly<Record<string, unknown>> {
  return {
    ingestionId: requested.ingestionId,
    sourceId: requested.sourceId,
    documentVersionId: requested.versionId,
    status: "FAILED",
    replayed,
    failureCode,
    chunkCount: 0,
    instructionLikePatternCount,
  };
}

function invalidJobFailure(): ApplicationFailure {
  return ingestionWorkerFailure(
    "KNOWLEDGE_INGESTION_JOB_INVALID",
    "The Knowledge ingestion job is invalid",
  );
}

function ingestionContractFailure(description: string): ApplicationFailure {
  return ingestionWorkerFailure(
    "KNOWLEDGE_INGESTION_CONTRACT_INVALID",
    `The Knowledge ${description} is invalid`,
  );
}

function ingestionWorkerFailure(
  code: string,
  safeMessage: string,
): ApplicationFailure {
  return applicationFailure({
    code,
    category: "INTERNAL",
    retryable: false,
    safeMessage,
  });
}

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}
