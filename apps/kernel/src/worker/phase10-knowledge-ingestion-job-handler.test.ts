import type { ClaimedJob } from "@durbash/infra";
import {
  PHASE_NINE_EMBEDDING_DIMENSIONS,
  PHASE_NINE_EMBEDDING_MODEL_VERSION,
  PHASE_TEN_KNOWLEDGE_CHUNKER_VERSION,
  PHASE_TEN_KNOWLEDGE_NORMALIZER_VERSION,
  PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION,
  PHASE_TEN_TEXT_EXTRACTOR_VERSION,
  hashKnowledgeArtifact,
  type KnowledgeArtifact,
  type KnowledgeIngestionRecord,
  type KnowledgeIngestionRepository,
  type KnowledgeIngestionWork,
  type ProcessedKnowledgeArtifact,
} from "@durbash/knowledge";
import {
  applicationFailure,
  createTenantScope,
  isApplicationFailure,
  jobId,
  knowledgeBaseId,
  knowledgeIngestionId,
  knowledgeSourceId,
  knowledgeVersionId,
  principalId,
  requestId,
  sha256,
  traceId,
  workspaceId,
  type ActorContext,
  type ApplicationFailure,
  type TenantUnitOfWork,
} from "@durbash/shared";
import { describe, expect, it } from "vitest";

import { Phase10KnowledgeIngestionJobHandler } from "./phase10-knowledge-ingestion-job-handler.js";

const WORKSPACE_ID = workspaceId("01900000-0000-7000-8000-000000000101");
const PRINCIPAL_ID = principalId("01900000-0000-7000-8000-000000000102");
const JOB_ID = jobId("01900000-0000-7000-8000-000000000103");
const INGESTION_ID = knowledgeIngestionId(
  "01900000-0000-7000-8000-000000000104",
);
const SOURCE_ID = knowledgeSourceId("01900000-0000-7000-8000-000000000105");
const VERSION_ID = knowledgeVersionId("01900000-0000-7000-8000-000000000106");
const KNOWLEDGE_BASE_ID = knowledgeBaseId(
  "01900000-0000-7000-8000-000000000107",
);

const actor: ActorContext = {
  requestId: requestId("01900000-0000-7000-8000-000000000108"),
  traceId: traceId("01900000-0000-7000-8000-000000000109"),
  workspaceId: WORKSPACE_ID,
  principalId: PRINCIPAL_ID,
  principalType: "SERVICE",
  authenticationMethod: "API_KEY",
  membershipRole: "SERVICE",
  grantedPermissions: ["job:execute"],
  permissionsVersion: 1,
};

const SECRET_CONTENT = "tenant-private viewing instructions";
const artifact: KnowledgeArtifact = {
  sourceType: "TEXT",
  mediaType: "text/plain",
  bytes: new TextEncoder().encode(SECRET_CONTENT),
};
const ARTIFACT_HASH = hashKnowledgeArtifact(artifact.bytes);

type WorkerRepository = Pick<
  KnowledgeIngestionRepository,
  "begin" | "publish" | "fail"
>;

describe("Phase10KnowledgeIngestionJobHandler", () => {
  it("publishes through the job fence while processing outside transactions", async () => {
    const events: string[] = [];
    const transaction = { active: false };
    const fences: unknown[] = [];
    const repository: WorkerRepository = repositoryWith({
      async begin(_scope, fence) {
        expect(transaction.active).toBe(true);
        events.push("repository:begin");
        fences.push(fence);
        return processingWork();
      },
      async publish(_scope, fence, processed, outboxMaxAttempts) {
        expect(transaction.active).toBe(true);
        events.push("repository:publish");
        fences.push(fence);
        expect(processed).toBe(processedArtifact());
        expect(outboxMaxAttempts).toBe(7);
        return { published: true, corpusGeneration: 4 };
      },
      async fail() {
        throw new Error("failure recording was not expected");
      },
    });
    const processed = processedArtifact();
    const handler = new Phase10KnowledgeIngestionJobHandler(
      trackedUnitOfWork(transaction, events),
      repository,
      {
        async process(received) {
          expect(transaction.active).toBe(false);
          expect(received).toBe(artifact);
          events.push("processor:process");
          return processed;
        },
      },
      3,
      7,
    );

    const result = await handler.handle(claimedJob(), actor);

    expect(result).toEqual({
      ingestionId: INGESTION_ID,
      sourceId: SOURCE_ID,
      documentVersionId: VERSION_ID,
      status: "READY",
      published: true,
      replayed: false,
      chunkCount: 1,
      instructionLikePatternCount: 1,
      corpusGeneration: 4,
    });
    expect(events).toEqual([
      "transaction:start",
      "repository:begin",
      "transaction:end",
      "processor:process",
      "transaction:start",
      "repository:publish",
      "transaction:end",
    ]);
    expect(fences).toEqual([
      {
        ingestionId: INGESTION_ID,
        jobId: JOB_ID,
        workerId: "knowledge-worker-1",
        leaseVersion: 5,
      },
      {
        ingestionId: INGESTION_ID,
        jobId: JOB_ID,
        workerId: "knowledge-worker-1",
        leaseVersion: 5,
      },
    ]);
    expect(JSON.stringify(result)).not.toContain(SECRET_CONTENT);
  });

  it("accepts a fenced READY replay without processing or publishing", async () => {
    let processorCalls = 0;
    let publishCalls = 0;
    let failCalls = 0;
    const handler = new Phase10KnowledgeIngestionJobHandler(
      trackedUnitOfWork({ active: false }, []),
      repositoryWith({
        async begin() {
          return { kind: "READY", record: ingestionRecord("READY") };
        },
        async publish() {
          publishCalls += 1;
          return { published: false, corpusGeneration: 3 };
        },
        async fail() {
          failCalls += 1;
          return false;
        },
      }),
      {
        async process() {
          processorCalls += 1;
          return processedArtifact();
        },
      },
      3,
      7,
    );

    await expect(handler.handle(claimedJob(), actor)).resolves.toEqual({
      ingestionId: INGESTION_ID,
      sourceId: SOURCE_ID,
      documentVersionId: VERSION_ID,
      status: "READY",
      replayed: true,
      chunkCount: 2,
      instructionLikePatternCount: 1,
      corpusGeneration: 3,
    });
    expect(processorCalls).toBe(0);
    expect(publishCalls).toBe(0);
    expect(failCalls).toBe(0);
  });

  it("completes a persisted FAILED replay safely without rewriting it", async () => {
    let failCalls = 0;
    const handler = new Phase10KnowledgeIngestionJobHandler(
      trackedUnitOfWork({ active: false }, []),
      repositoryWith({
        async begin() {
          return { kind: "FAILED", record: ingestionRecord("FAILED") };
        },
        async fail() {
          failCalls += 1;
          return false;
        },
      }),
      { process: async () => processedArtifact() },
      3,
      7,
    );

    const result = await handler.handle(claimedJob(), actor);

    expect(result).toEqual({
      ingestionId: INGESTION_ID,
      sourceId: SOURCE_ID,
      documentVersionId: VERSION_ID,
      status: "FAILED",
      replayed: true,
      failureCode: "KNOWLEDGE_ARTIFACT_INVALID_UTF8",
      chunkCount: 0,
      instructionLikePatternCount: 0,
    });
    expect(failCalls).toBe(0);
    expect(JSON.stringify(result)).not.toContain(SECRET_CONTENT);
  });

  it.each([
    {
      name: "retryable before exhaustion",
      retryable: true,
      attemptCount: 2,
      expectedTerminal: false,
    },
    {
      name: "retryable at exhaustion",
      retryable: true,
      attemptCount: 3,
      expectedTerminal: true,
    },
    {
      name: "non-retryable before exhaustion",
      retryable: false,
      attemptCount: 1,
      expectedTerminal: true,
    },
  ])(
    "records a bounded $name failure diagnostic",
    async ({ retryable, attemptCount, expectedTerminal }) => {
      const failInputs: unknown[] = [];
      const failure = applicationFailure({
        code: "KNOWLEDGE_INGESTION_EMBEDDING_UNAVAILABLE",
        category: retryable ? "DEPENDENCY" : "VALIDATION",
        retryable,
        safeMessage: "Knowledge embedding is unavailable",
        details: { upstream: "safe-provider-code" },
      });
      const handler = new Phase10KnowledgeIngestionJobHandler(
        trackedUnitOfWork({ active: false }, []),
        repositoryWith({
          async fail(_scope, _fence, input) {
            failInputs.push(input);
            return input.terminal;
          },
        }),
        {
          async process() {
            throw failure;
          },
        },
        3,
        7,
      );

      const execution = handler.handle(claimedJob({ attemptCount }), actor);
      if (expectedTerminal) {
        await expect(execution).resolves.toEqual({
          ingestionId: INGESTION_ID,
          sourceId: SOURCE_ID,
          documentVersionId: VERSION_ID,
          status: "FAILED",
          replayed: false,
          failureCode: "KNOWLEDGE_INGESTION_EMBEDDING_UNAVAILABLE",
          chunkCount: 0,
          instructionLikePatternCount: 0,
        });
      } else {
        await expect(execution).rejects.toBe(failure);
      }
      expect(failInputs).toEqual([
        {
          failureCode: "KNOWLEDGE_INGESTION_EMBEDDING_UNAVAILABLE",
          safeDetail: {
            stage: "PROCESS",
            reason: "KNOWLEDGE_INGESTION_EMBEDDING_UNAVAILABLE",
            retryable,
            attempt: attemptCount,
          },
          terminal: expectedTerminal,
        },
      ]);
      expect(JSON.stringify(failInputs)).not.toContain(SECRET_CONTENT);
    },
  );

  it("fails closed when the persisted failure transition disagrees with the requested terminal state", async () => {
    const handler = new Phase10KnowledgeIngestionJobHandler(
      trackedUnitOfWork({ active: false }, []),
      repositoryWith({
        async fail() {
          return false;
        },
      }),
      {
        async process() {
          throw applicationFailure({
            code: "KNOWLEDGE_ARTIFACT_INVALID_UTF8",
            category: "VALIDATION",
            retryable: false,
            safeMessage: "The Knowledge artifact is invalid",
          });
        },
      },
      3,
      7,
    );

    await expect(handler.handle(claimedJob(), actor)).rejects.toMatchObject({
      code: "KNOWLEDGE_INGESTION_CONTRACT_INVALID",
      retryable: false,
    });
  });

  it("records an already-aborted job as a safe retryable BEGIN failure", async () => {
    const controller = new AbortController();
    controller.abort();
    let beginCalls = 0;
    const failInputs: unknown[] = [];
    const handler = new Phase10KnowledgeIngestionJobHandler(
      trackedUnitOfWork({ active: false }, []),
      repositoryWith({
        async begin() {
          beginCalls += 1;
          return processingWork();
        },
        async fail(_scope, _fence, input) {
          failInputs.push(input);
          return false;
        },
      }),
      { process: async () => processedArtifact() },
      3,
      7,
    );

    const failure = await captureFailure(
      handler.handle(claimedJob(), actor, controller.signal),
    );

    expect(failure).toMatchObject({
      code: "KNOWLEDGE_INGESTION_ABORTED",
      retryable: true,
    });
    expect(beginCalls).toBe(0);
    expect(failInputs).toEqual([
      {
        failureCode: "KNOWLEDGE_INGESTION_FAILED",
        safeDetail: {
          stage: "BEGIN",
          reason: "KNOWLEDGE_INGESTION_ABORTED",
          retryable: true,
          attempt: 1,
        },
        terminal: false,
      },
    ]);
  });

  it("fails closed before processing when persisted artifact identity is wrong", async () => {
    let processorCalls = 0;
    const failInputs: unknown[] = [];
    const handler = new Phase10KnowledgeIngestionJobHandler(
      trackedUnitOfWork({ active: false }, []),
      repositoryWith({
        async begin() {
          return {
            ...processingWork(),
            artifactHash: "0".repeat(64),
          };
        },
        async fail(_scope, _fence, input) {
          failInputs.push(input);
          return true;
        },
      }),
      {
        async process() {
          processorCalls += 1;
          return processedArtifact();
        },
      },
      3,
      7,
    );

    await expect(handler.handle(claimedJob(), actor)).resolves.toMatchObject({
      status: "FAILED",
      replayed: false,
      failureCode: "KNOWLEDGE_INGESTION_FAILED",
    });
    expect(processorCalls).toBe(0);
    expect(failInputs).toEqual([
      {
        failureCode: "KNOWLEDGE_INGESTION_FAILED",
        safeDetail: {
          stage: "BEGIN",
          reason: "KNOWLEDGE_INGESTION_CONTRACT_INVALID",
          retryable: false,
          attempt: 1,
        },
        terminal: true,
      },
    ]);
  });

  it("rejects any non-canonical job envelope before opening a transaction", async () => {
    const invalidJobs: readonly ClaimedJob[] = [
      claimedJob({ queueName: "other-queue" }),
      claimedJob({ jobType: "knowledge.other" }),
      claimedJob({ payloadVersion: 2 }),
      claimedJob({
        payload: { ...claimedJob().payload, unexpected: "field" },
      }),
      claimedJob({
        payload: { ...claimedJob().payload, ingestionId: "not-a-uuid" },
      }),
      claimedJob({ partitionKey: "wrong-source" }),
      claimedJob({ leaseOwner: " " }),
      claimedJob({ leaseVersion: 0 }),
      claimedJob({ attemptCount: 0 }),
    ];
    const events: string[] = [];
    const handler = new Phase10KnowledgeIngestionJobHandler(
      trackedUnitOfWork({ active: false }, events),
      repositoryWith(),
      { process: async () => processedArtifact() },
      3,
      7,
    );

    for (const invalidJob of invalidJobs) {
      const failure = await captureFailure(handler.handle(invalidJob, actor));
      expect(failure.code).toBe("KNOWLEDGE_INGESTION_JOB_INVALID");
    }
    expect(events).toEqual([]);
  });
});

function claimedJob(overrides: Partial<ClaimedJob> = {}): ClaimedJob {
  return {
    workspaceId: WORKSPACE_ID,
    jobId: JOB_ID,
    queueName: "knowledge-ingestion",
    jobType: "knowledge.source.ingest",
    partitionKey: SOURCE_ID,
    payloadVersion: 1,
    payload: {
      ingestionId: INGESTION_ID,
      sourceId: SOURCE_ID,
      documentVersionId: VERSION_ID,
    },
    attemptCount: 1,
    leaseOwner: "knowledge-worker-1",
    leaseVersion: 5,
    leaseUntil: new Date("2030-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

function processingWork(): KnowledgeIngestionWork {
  return {
    kind: "PROCESS",
    sourceId: SOURCE_ID,
    versionId: VERSION_ID,
    artifact,
    artifactHash: ARTIFACT_HASH,
    pipelineVersion: PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION,
  };
}

function ingestionRecord(status: "READY" | "FAILED"): KnowledgeIngestionRecord {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    ingestionId: INGESTION_ID,
    knowledgeBaseId: KNOWLEDGE_BASE_ID,
    sourceId: SOURCE_ID,
    versionId: VERSION_ID,
    sourceType: "TEXT",
    pipelineVersion: PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION,
    status,
    chunkCount: status === "READY" ? 2 : 0,
    instructionLikePatternCount: status === "READY" ? 1 : 0,
    failureCode: status === "FAILED" ? "KNOWLEDGE_ARTIFACT_INVALID_UTF8" : null,
    submittedAt: now,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    corpusGeneration: status === "READY" ? 3 : null,
  };
}

let processedArtifactValue: ProcessedKnowledgeArtifact | undefined;

function processedArtifact(): ProcessedKnowledgeArtifact {
  processedArtifactValue ??= {
    sourceType: "TEXT",
    artifactHash: ARTIFACT_HASH,
    processedContentHash: sha256(SECRET_CONTENT),
    pipelineVersion: PHASE_TEN_KNOWLEDGE_PIPELINE_VERSION,
    parserVersion: PHASE_TEN_TEXT_EXTRACTOR_VERSION,
    normalizerVersion: PHASE_TEN_KNOWLEDGE_NORMALIZER_VERSION,
    chunkerVersion: PHASE_TEN_KNOWLEDGE_CHUNKER_VERSION,
    normalizedContent: SECRET_CONTENT,
    chunks: [
      {
        chunkIndex: 0,
        content: SECRET_CONTENT,
        contentHash: sha256(SECRET_CONTENT),
        tokenCount: 9,
        locations: [{ kind: "TEXT", startLine: 1, endLine: 1 }],
        instructionLikeContentCount: 1,
        embedding: {
          purpose: "CHUNK",
          modelVersion: PHASE_NINE_EMBEDDING_MODEL_VERSION,
          dimensions: PHASE_NINE_EMBEDDING_DIMENSIONS,
          contentHash: sha256(SECRET_CONTENT),
          values: [
            1,
            ...new Array<number>(PHASE_NINE_EMBEDDING_DIMENSIONS - 1).fill(0),
          ],
        },
      },
    ],
    diagnostics: {
      artifactByteCount: artifact.bytes.byteLength,
      extractedCharacterCount: SECRET_CONTENT.length,
      sectionCount: 1,
      chunkCount: 1,
      instructionLikeContentCount: 1,
    },
  };
  return processedArtifactValue;
}

function repositoryWith(
  overrides: Partial<WorkerRepository> = {},
): WorkerRepository {
  return {
    async begin() {
      return processingWork();
    },
    async publish() {
      return { published: true, corpusGeneration: 1 };
    },
    async fail() {
      return false;
    },
    ...overrides,
  };
}

function trackedUnitOfWork(
  state: { active: boolean },
  events: string[],
): TenantUnitOfWork {
  const run = async <T>(
    identity: Pick<ActorContext, "workspaceId" | "principalId">,
    work: Parameters<TenantUnitOfWork["withActor"]>[1],
  ): Promise<T> => {
    if (state.active) throw new Error("nested transaction was not expected");
    events.push("transaction:start");
    state.active = true;
    try {
      return (await work(createTenantScope(identity))) as T;
    } finally {
      state.active = false;
      events.push("transaction:end");
    }
  };
  return {
    withActor: (receivedActor, work) => run(receivedActor, work),
    withIdentity: (identity, work) => run(identity, work),
  };
}

async function captureFailure(
  promise: Promise<unknown>,
): Promise<ApplicationFailure> {
  try {
    await promise;
    throw new Error("Expected an ApplicationFailure");
  } catch (error) {
    if (!isApplicationFailure(error)) throw error;
    return error;
  }
}
