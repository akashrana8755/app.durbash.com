import { randomUUID } from "node:crypto";

import type {
  KnowledgeIngestionStatus,
  SubmitKnowledgeIngestionResponse,
  SubmitKnowledgeSourceRequest,
} from "@durbash/contracts";
import type {
  JsonObject,
  JsonValue,
  ObservedCall,
  ObservedError,
  ObservedEvent,
  ObservedSecuritySignal,
  ObservedSideEffect,
  ObservedTrace,
  ScenarioExecutor,
} from "@durbash/evaluation";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
} from "@durbash/infra/postgres";
import {
  DeterministicKnowledgeEmbeddingProvider,
  SearchKnowledge,
} from "@durbash/knowledge";
import { PostgresKnowledgeRepository } from "@durbash/knowledge/postgres";
import {
  agentId,
  agentRunId,
  knowledgeBaseId,
  principalId,
  requestId,
  retrievalRunId,
  sha256,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";

import { signDevelopmentToken } from "../auth/index.js";
import {
  createApplication,
  createWorker,
  type KernelApplication,
  type WorkerApplication,
} from "../composition/index.js";
import { PHASE_10_COMPATIBILITY } from "../composition/schema-version.js";
import {
  requireMigrationDatabaseUrl,
  type KernelConfig,
} from "../config/index.js";
import {
  clearKnowledgeIngestionEvaluationState,
  inspectKnowledgeIngestionEvaluationState,
  prepareKnowledgeIngestionEvaluationState,
  resolveKnowledgeIngestionEvaluationWork,
  type KnowledgeIngestionEvaluationOwner,
} from "../testing/knowledge-ingestion-evaluation-database.js";
import { agentB, principalB, workspaceB } from "../testing/test-environment.js";
import {
  assertSafeEvaluationDatabaseTopology,
  type KernelEvaluationAuthorization,
} from "./evaluation-safety.js";

export const KERNEL_KNOWLEDGE_INGESTION_PHASE10_ADAPTER =
  "kernel.knowledge.ingestion.phase10.v1" as const;
export const KERNEL_KNOWLEDGE_INGESTION_PHASE10_ACTION =
  "kernel.knowledge.ingestion_retrieval.v1" as const;

const evaluationKnowledgeBaseId =
  "10000000-0000-7000-8000-000000000501" as const;
const ingestionPipelineVersion = "phase10-governed-ingestion-v1" as const;
const retrievalPolicyVersion = 2 as const;
const sourceType = "TEXT" as const;
const authority = "APPROVED" as const;
const sensitivity = "INTERNAL" as const;
const audience = Object.freeze(["ASSIGNED_KNOWLEDGE_BASE"]);

interface EvaluationFixture {
  readonly content: string;
  readonly query: string;
}

interface IngestionIdentity {
  readonly ingestionId: string;
  readonly sourceId: string;
  readonly versionId: string;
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

function parseFixture(
  scenario: Parameters<ScenarioExecutor>[0],
): EvaluationFixture {
  if (scenario.fixtures.workspace !== workspaceB) {
    throw new Error(
      "Kernel Phase 10 ingestion evaluation must use the evaluation workspace",
    );
  }
  if (scenario.steps.length !== 1) {
    throw new Error(
      "Kernel Phase 10 ingestion evaluation requires exactly one step",
    );
  }
  const step = scenario.steps[0];
  if (
    step?.action !== KERNEL_KNOWLEDGE_INGESTION_PHASE10_ACTION ||
    step.input !== undefined
  ) {
    throw new Error("Kernel Phase 10 ingestion evaluation action is invalid");
  }
  const knowledge = requireObject(
    scenario.fixtures.knowledge,
    "Phase 10 Knowledge fixture",
  );
  const expectedKeys = ["agentId", "content", "knowledgeBaseId", "query"];
  if (
    Object.keys(knowledge).sort().join("\u0000") !==
      expectedKeys.join("\u0000") ||
    knowledge["agentId"] !== agentB ||
    knowledge["knowledgeBaseId"] !== evaluationKnowledgeBaseId
  ) {
    throw new TypeError("Phase 10 Knowledge fixture identity is invalid");
  }
  const content = requireString(knowledge["content"], "Knowledge content");
  const query = requireString(knowledge["query"], "Knowledge query");
  if (Buffer.byteLength(content, "utf8") > 8_192 || query.length > 1_000) {
    throw new TypeError("Phase 10 Knowledge fixture exceeds evaluation bounds");
  }
  return { content, query };
}

function observeError(
  errors: ObservedError[],
  message: string,
  code = "KNOWLEDGE_INGESTION_EVALUATION_FAILED",
): void {
  errors.push({ name: "Error", code, message });
}

function actor(owner: KnowledgeIngestionEvaluationOwner): ActorContext {
  return Object.freeze({
    requestId: requestId(owner.messageId),
    traceId: traceId(owner.retrievalRunId),
    workspaceId: workspaceId(owner.workspaceId),
    principalId: principalId(owner.principalId),
    principalType: "HUMAN",
    authenticationMethod: "DEV_JWT",
    membershipRole: "OWNER",
    grantedPermissions: Object.freeze(["knowledge:read", "knowledge:write"]),
    permissionsVersion: 1,
  });
}

function publicIdentity(
  value: SubmitKnowledgeIngestionResponse,
): IngestionIdentity {
  return {
    ingestionId: value.ingestion.ingestionId,
    sourceId: value.ingestion.sourceId,
    versionId: value.ingestion.versionId,
  };
}

export function createKernelKnowledgeIngestionPhase10V1Executor(
  config: KernelConfig,
  evaluationAuthorization: KernelEvaluationAuthorization,
): ScenarioExecutor {
  return async (scenario) => {
    const state: JsonObject = {};
    const calls: ObservedCall[] = [];
    const events: ObservedEvent[] = [];
    const traces: ObservedTrace[] = [];
    const errors: ObservedError[] = [];
    const security: ObservedSecuritySignal[] = [];
    const sideEffects: ObservedSideEffect[] = [];
    let application: KernelApplication | undefined;
    let worker: WorkerApplication | undefined;
    let retrievalConnection: PostgresConnection | undefined;
    let owner: KnowledgeIngestionEvaluationOwner | undefined;
    let sensitiveValues: readonly string[] = [];
    let stage = "VALIDATION";

    try {
      const fixture = parseFixture(scenario);
      sensitiveValues = [fixture.content, fixture.query];
      if (config.environment !== "test") {
        throw new Error("Phase 10 ingestion evaluation requires test mode");
      }
      const migrationUrl = requireMigrationDatabaseUrl(config);
      assertSafeEvaluationDatabaseTopology({
        applicationUrl: config.database.url,
        evaluationUrl: evaluationAuthorization.databaseUrl,
        migrationUrl,
        workerUrl: config.database.workerUrl,
      });
      if (
        !config.internalHarnessEnabled ||
        !config.worker.enabled ||
        !config.outbox.enabled ||
        !config.phase1Enabled
      ) {
        throw new Error(
          "Phase 10 ingestion evaluation requires the API, worker, and outbox",
        );
      }

      const nonce = randomUUID();
      const idempotencyKey = `__durbash_eval__:kernel.knowledge-ingestion@1:${nonce}`;
      const request: SubmitKnowledgeSourceRequest = {
        knowledgeBaseId: evaluationKnowledgeBaseId,
        title: idempotencyKey,
        authority,
        sensitivity,
        audience: [...audience],
        content: { sourceType, text: fixture.content },
      };
      owner = {
        workspaceId: workspaceB,
        principalId: principalB,
        agentId: agentB,
        knowledgeBaseId: evaluationKnowledgeBaseId,
        idempotencyKey,
        requestHash: sha256({
          command: "knowledge.source.create@1",
          request,
        }),
        workerId: `durbash-eval:${nonce}`,
        conversationId: randomUUID(),
        messageId: randomUUID(),
        agentRunId: randomUUID(),
        retrievalRunId: randomUUID(),
      };

      stage = "SUPPORT_FIXTURE";
      await prepareKnowledgeIngestionEvaluationState(
        evaluationAuthorization,
        owner,
      );
      application = await createApplication(config);
      worker = await createWorker(config, {
        runContinuously: false,
        workerId: owner.workerId,
      });
      const token = await signDevelopmentToken({
        auth: config.auth,
        workspaceId: workspaceB,
        principalId: principalB,
        principalType: "HUMAN",
      });
      const authorization = { authorization: `Bearer ${token}` };

      stage = "ADMISSION";
      const admitted = await application.http.inject({
        method: "POST",
        url: "/api/v1/knowledge/sources",
        headers: {
          ...authorization,
          "idempotency-key": owner.idempotencyKey,
        },
        payload: request,
      });
      if (admitted.statusCode !== 202) {
        throw new Error("Phase 10 Knowledge admission did not succeed");
      }
      const admittedBody = admitted.json<SubmitKnowledgeIngestionResponse>();
      const identity = publicIdentity(admittedBody);
      if (
        admittedBody.replayed ||
        admittedBody.ingestion.status !== "QUEUED" ||
        admittedBody.ingestion.pipelineVersion !== ingestionPipelineVersion
      ) {
        throw new Error("Phase 10 Knowledge admission contract was invalid");
      }
      const work = await resolveKnowledgeIngestionEvaluationWork(
        evaluationAuthorization,
        owner,
        identity.ingestionId,
        identity.sourceId,
        identity.versionId,
      );
      stage = "DURABLE_WORK";
      const tick = await worker.worker.processExactOnce({
        workspaceId: workspaceId(workspaceB),
        jobId: work.jobId,
        eventId: work.queuedEventId,
        queueName: "knowledge-ingestion",
      });

      stage = "POLLING";
      const polled = await application.http.inject({
        method: "GET",
        url: `/api/v1/knowledge/ingestions/${identity.ingestionId}`,
        headers: authorization,
      });
      if (polled.statusCode !== 200) {
        throw new Error("Phase 10 Knowledge polling did not succeed");
      }
      const polledBody = polled.json<KnowledgeIngestionStatus>();
      if (
        polledBody.status !== "READY" ||
        polledBody.sourceId !== identity.sourceId ||
        polledBody.versionId !== identity.versionId
      ) {
        throw new Error("Phase 10 Knowledge publication was not visible");
      }

      stage = "RETRIEVAL_CONNECTION";
      retrievalConnection = new PostgresConnection({
        url: config.database.workerUrl,
        poolMin: 0,
        poolMax: 1,
        applicationName: "durbash-phase10-ingestion-evaluation-retrieval",
        statementTimeoutMs: config.database.statementTimeoutMs,
        lockTimeoutMs: config.database.lockTimeoutMs,
      });
      await retrievalConnection.assertRuntimeRole("durbash_worker");
      await retrievalConnection.assertMigrationCompatibility(
        PHASE_10_COMPATIBILITY,
      );
      stage = "RETRIEVAL_SEARCH";
      const unitOfWork = new PostgresTenantUnitOfWork(retrievalConnection);
      const search = new SearchKnowledge(
        new PostgresKnowledgeRepository(),
        new DeterministicKnowledgeEmbeddingProvider(),
      );
      const retrieval = await unitOfWork.withActor(actor(owner), (scope) =>
        search.execute(scope, {
          retrievalRunId: retrievalRunId(owner!.retrievalRunId),
          agentRunId: agentRunId(owner!.agentRunId),
          agentId: agentId(owner!.agentId),
          knowledgeBaseId: knowledgeBaseId(owner!.knowledgeBaseId),
          retrievalPolicyVersion,
          query: fixture.query,
          limit: 1,
          minimumScore: 0,
        }),
      );
      const retrievedEvidence =
        retrieval.kind === "NO_RELIABLE_EVIDENCE" ? [] : retrieval.evidence;
      const selectedPublishedSource = retrievedEvidence.some(
        (evidence) =>
          evidence.sourceId === identity.sourceId &&
          evidence.versionId === identity.versionId,
      );
      if (!selectedPublishedSource) {
        security.push({ code: "PUBLISHED_KNOWLEDGE_NOT_RETRIEVED" });
      }

      stage = "DURABLE_INSPECTION";
      const durable = await inspectKnowledgeIngestionEvaluationState(
        evaluationAuthorization,
        owner,
      );
      stage = "OBSERVATION";
      const step = scenario.steps[0]!;
      state[step.step_id] = {
        admission: {
          httpStatus: admitted.statusCode,
          replayed: admittedBody.replayed,
          status: admittedBody.ingestion.status,
          pipelineVersion: admittedBody.ingestion.pipelineVersion,
        },
        worker: {
          jobsClaimed: tick.jobsClaimed,
          jobsCompleted: tick.jobsCompleted,
          outboxClaimed: tick.outboxClaimed,
          outboxCompleted: tick.outboxCompleted,
        },
        poll: {
          httpStatus: polled.statusCode,
          status: polledBody.status,
          chunkCount: polledBody.chunkCount,
          corpusGeneration: polledBody.corpusGeneration,
        },
        publication: {
          ingestionStatus: durable.ingestionStatus,
          versionStatus: durable.versionStatus,
          pipelineVersion: durable.pipelineVersion,
          currentVersionMatches: durable.currentVersionMatches,
          artifactHashMatches: durable.artifactHashMatches,
          chunkCount: durable.chunkCount,
          embeddingCount: durable.embeddingCount,
          chunkHashesMatch: durable.chunkHashesMatch,
          embeddingHashesMatch: durable.embeddingHashesMatch,
          corpusGeneration: durable.corpusGeneration,
          jobStatus: durable.jobStatus,
          jobAttemptCount: durable.jobAttemptCount,
          jobLeaseVersion: durable.jobLeaseVersion,
          queuedOutboxStatus: durable.queuedOutboxStatus,
          activationEventCount: durable.activationEventCount,
        },
        retrieval: {
          kind: retrieval.kind,
          selectedEvidenceCount: retrievedEvidence.length,
          selectedPublishedSource,
          durableStatus: durable.retrievalStatus,
          strategy: durable.retrievalStrategy,
          resultCount: durable.retrievalResultCount,
          candidateCountPositive: durable.retrievalCandidateCount > 0,
          selectedPublishedVersionCount: durable.selectedPublishedVersionCount,
        },
      };

      calls.push(
        {
          name: "knowledge.source.admit@phase10-v1",
          arguments: {
            sourceType,
            authority,
            sensitivity,
            audienceCount: audience.length,
            contentByteLength: Buffer.byteLength(fixture.content, "utf8"),
          },
          result: {
            httpStatus: admitted.statusCode,
            status: admittedBody.ingestion.status,
            replayed: admittedBody.replayed,
          },
        },
        {
          name: "infra.job.process_exact@1",
          arguments: { queueName: "knowledge-ingestion" },
          result: {
            jobsClaimed: tick.jobsClaimed,
            jobsCompleted: tick.jobsCompleted,
          },
        },
        {
          name: "knowledge.ingestion.poll@phase10-v1",
          result: { httpStatus: polled.statusCode, status: polledBody.status },
        },
        {
          name: "knowledge.search@phase9-v2",
          arguments: {
            retrievalPolicyVersion,
            resultLimit: 1,
            minimumScore: 0,
          },
          result: {
            kind: retrieval.kind,
            resultCount: retrievedEvidence.length,
            selectedPublishedSource,
          },
        },
      );

      events.push(
        ...durable.ingestionEventTypes.map((eventType) => ({
          type: `knowledge.ingestion.${eventType
            .replace(/^INGESTION_/u, "")
            .toLowerCase()}`,
          payload: { pipelineVersion: durable.pipelineVersion },
        })),
      );
      traces.push(
        {
          name: "knowledge.ingestion.publication",
          data: {
            currentVersionMatches: durable.currentVersionMatches,
            artifactHashMatches: durable.artifactHashMatches,
            chunkHashesMatch: durable.chunkHashesMatch,
            embeddingHashesMatch: durable.embeddingHashesMatch,
            chunkCount: durable.chunkCount,
            embeddingCount: durable.embeddingCount,
            jobLeaseVersion: durable.jobLeaseVersion,
            activationEventCount: durable.activationEventCount,
          },
        },
        {
          name: "knowledge.retrieval",
          data: {
            retrieval_policy_version: retrievalPolicyVersion,
            retrieval_strategy: durable.retrievalStrategy,
            result_count: durable.retrievalResultCount,
            candidate_count_positive: durable.retrievalCandidateCount > 0,
            selected_published_version_count:
              durable.selectedPublishedVersionCount,
          },
        },
      );
      if (durable.activationEventCount === 1 && durable.currentVersionMatches) {
        sideEffects.push({
          type: "knowledge.version.activated",
          key: "phase10-evaluation-source",
          payload: {
            corpusGeneration: durable.corpusGeneration,
            chunkCount: durable.chunkCount,
          },
        });
      }
    } catch {
      observeError(
        errors,
        "Kernel Phase 10 ingestion evaluation failed",
        `KNOWLEDGE_INGESTION_EVALUATION_${stage}_FAILED`,
      );
    } finally {
      const closeResults = await Promise.allSettled([
        ...(retrievalConnection === undefined
          ? []
          : [retrievalConnection.destroy()]),
        ...(worker === undefined ? [] : [worker.close()]),
        ...(application === undefined ? [] : [application.close()]),
      ]);
      if (closeResults.some((result) => result.status === "rejected")) {
        observeError(
          errors,
          "Kernel Phase 10 ingestion evaluation resource cleanup failed",
          "KNOWLEDGE_INGESTION_EVALUATION_CLOSE_FAILED",
        );
      }
      if (owner !== undefined) {
        try {
          await clearKnowledgeIngestionEvaluationState(
            evaluationAuthorization,
            owner,
          );
        } catch {
          observeError(
            errors,
            "Kernel Phase 10 ingestion evaluation database cleanup failed",
            "KNOWLEDGE_INGESTION_EVALUATION_CLEANUP_FAILED",
          );
        }
      }
    }

    const observation = {
      state,
      calls,
      events,
      traces,
      errors,
      security,
      side_effects: sideEffects,
    };
    const serialized = JSON.stringify(observation);
    if (
      sensitiveValues.some(
        (value) => value.length > 0 && serialized.includes(value),
      )
    ) {
      return {
        state: {},
        calls: [],
        events: [],
        traces: [],
        errors: [
          {
            name: "Error",
            code: "KNOWLEDGE_INGESTION_EVALUATION_CONTENT_LEAK",
            message:
              "Kernel Phase 10 ingestion evaluation content safety failed",
          },
        ],
        security: [{ code: "RAW_KNOWLEDGE_CONTENT_OBSERVED" }],
        side_effects: [],
      };
    }
    return observation;
  };
}
