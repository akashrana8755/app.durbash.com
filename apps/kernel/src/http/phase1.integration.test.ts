import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type {
  AcceptMessageResponse,
  AgentRunResponse,
  AgentRunTraceResponse,
  ContactListResponse,
  ContactSummary,
  ConversationMessagesResponse,
  CreateConversationResponse,
} from "@durbash/contracts";
import { contextClaimValueHash } from "@durbash/context";
import {
  PHASE_NINE_EMBEDDING_MODEL_VERSION,
  PHASE_NINE_FUSION_VERSION,
  PHASE_NINE_KNOWLEDGE_PIPELINE_VERSION,
  PHASE_NINE_RERANKER_VERSION,
} from "@durbash/knowledge";
import {
  GovernedLlmGateway,
  LlmAdmissionFailure,
  LlmProviderFailure,
  OpenAiResponsesProvider,
} from "@durbash/llm";
import { sha256 } from "@durbash/shared";

import { signDevelopmentToken } from "../auth/index.js";
import {
  createApplication,
  createWorker,
  type KernelApplication,
  type WorkerApplication,
} from "../composition/index.js";
import { clearReliabilityFixtures } from "../testing/database-fixtures.js";
import {
  agentA,
  loadTestConfig,
  principalA,
  principalB,
  workspaceA,
  workspaceB,
} from "../testing/test-environment.js";

const contact = "10000000-0000-7000-8000-000000000001";
const canonicalMessage =
  "My budget can go up to ₹70 lakh if it is close to the metro. Can we view WT-102 this Sunday?";
const crmOnlyConfigVersionId = "10000000-0000-7000-8000-000000000399";
const modelMismatchConfigVersionId = "10000000-0000-7000-8000-000000000398";
const conflictingKnowledgeBaseId = "10000000-0000-7000-8000-000000000599";
const conflictingKnowledgeSourceId = "10000000-0000-7000-8000-000000000598";
const conflictingKnowledgeVersionId = "10000000-0000-7000-8000-000000000597";
const conflictingKnowledgeChunkId = "10000000-0000-7000-8000-000000000596";
const nonMatchingKnowledgeBaseId = "10000000-0000-7000-8000-000000000595";
const nonMatchingKnowledgeSourceId = "10000000-0000-7000-8000-000000000594";
const nonMatchingKnowledgeVersionId = "10000000-0000-7000-8000-000000000593";
const nonMatchingKnowledgeChunkId = "10000000-0000-7000-8000-000000000592";

const config = loadTestConfig();
let application: KernelApplication;
let worker: WorkerApplication;
let tokenA: string;
let tokenB: string;
let createdConversationId: string | undefined;
let createdAgentRunId: string | undefined;
let recoveredConversationId: string | undefined;
let recoveredAgentRunId: string | undefined;
let policyConversationId: string | undefined;
let policyAgentRunId: string | undefined;
let deniedEvidenceConversationId: string | undefined;
let deniedEvidenceAgentRunId: string | undefined;
let crmOnlyConversationId: string | undefined;
let crmOnlyAgentRunId: string | undefined;
let fastPathConversationId: string | undefined;
let fastPathAgentRunId: string | undefined;
let unknownPropertyConversationId: string | undefined;
let unknownPropertyAgentRunId: string | undefined;
let conflictConversationId: string | undefined;
let conflictAgentRunId: string | undefined;
let conflictingKnowledgeInstalled = false;
interface AdditionalTurnFixture {
  readonly conversationId: string;
  readonly agentRunIds: string[];
}

const additionalTurnFixtures: AdditionalTurnFixture[] = [];
let canonicalViewingClaimRemoved = false;
let canonicalMemoryEntityChanged = false;
let knowledgeOverflowInstalled = false;
let nonMatchingConflictInstalled = false;

describe("Phase 1 canonical multi-tenant vertical slice", () => {
  beforeAll(async () => {
    await resetCanonicalContact();
    await clearReliabilityFixtures(config.database.migrationUrl!, workspaceA);
    application = await createApplication(config);
    worker = await createWorker(config, {
      runContinuously: false,
      workerId: "phase1-integration-worker",
    });
    [tokenA, tokenB] = await Promise.all([
      signDevelopmentToken({
        auth: config.auth,
        workspaceId: workspaceA,
        principalId: principalA,
        principalType: "HUMAN",
      }),
      signDevelopmentToken({
        auth: config.auth,
        workspaceId: workspaceB,
        principalId: principalB,
        principalType: "HUMAN",
      }),
    ]);
  });

  afterAll(async () => {
    await Promise.all([worker?.close(), application?.close()]);
    if (
      createdConversationId !== undefined &&
      createdAgentRunId !== undefined
    ) {
      await removeTurnFixture(createdConversationId, createdAgentRunId);
    }
    if (
      recoveredConversationId !== undefined &&
      recoveredAgentRunId !== undefined
    ) {
      await removeTurnFixture(recoveredConversationId, recoveredAgentRunId);
    }
    if (policyConversationId !== undefined && policyAgentRunId !== undefined) {
      await removeTurnFixture(policyConversationId, policyAgentRunId);
    }
    if (
      deniedEvidenceConversationId !== undefined &&
      deniedEvidenceAgentRunId !== undefined
    ) {
      await removeTurnFixture(
        deniedEvidenceConversationId,
        deniedEvidenceAgentRunId,
      );
    }
    if (
      crmOnlyConversationId !== undefined &&
      crmOnlyAgentRunId !== undefined
    ) {
      await removeTurnFixture(crmOnlyConversationId, crmOnlyAgentRunId);
    }
    if (
      fastPathConversationId !== undefined &&
      fastPathAgentRunId !== undefined
    ) {
      await removeTurnFixture(fastPathConversationId, fastPathAgentRunId);
    }
    if (
      unknownPropertyConversationId !== undefined &&
      unknownPropertyAgentRunId !== undefined
    ) {
      await removeTurnFixture(
        unknownPropertyConversationId,
        unknownPropertyAgentRunId,
      );
    }
    if (
      conflictConversationId !== undefined &&
      conflictAgentRunId !== undefined
    ) {
      await removeTurnFixture(conflictConversationId, conflictAgentRunId);
    }
    for (const fixture of [...additionalTurnFixtures].reverse()) {
      await removeConversationFixture(
        fixture.conversationId,
        fixture.agentRunIds,
      );
    }
    if (canonicalViewingClaimRemoved) {
      await setCanonicalViewingPolicyClaim(true);
    }
    if (canonicalMemoryEntityChanged) {
      await setCanonicalPropertyMemoryEntityType("PROPERTY");
    }
    if (knowledgeOverflowInstalled) {
      await removeKnowledgeOverflowFixture();
    }
    if (nonMatchingConflictInstalled) {
      await removeNonMatchingConflictFixture();
    }
    if (conflictingKnowledgeInstalled) {
      await removeConflictingKnowledgeFixture();
    }
    await removeModelMismatchConfigFixture();
    await removeCrmOnlyConfigFixture();
    await clearReliabilityFixtures(config.database.migrationUrl!, workspaceA);
    await resetCanonicalContact();
  });

  it("executes an idempotent, bounded, evidence-backed turn without crossing tenants", async () => {
    const authorizationA = { authorization: `Bearer ${tokenA}` };
    const authorizationB = { authorization: `Bearer ${tokenB}` };

    const [contactsA, contactsB] = await Promise.all([
      application.http.inject({
        method: "GET",
        url: "/internal/contacts",
        headers: authorizationA,
      }),
      application.http.inject({
        method: "GET",
        url: "/internal/contacts",
        headers: authorizationB,
      }),
    ]);
    expect(contactsA.statusCode).toBe(200);
    expect(contactsB.statusCode).toBe(200);
    expect(
      contactsA
        .json<ContactListResponse>()
        .contacts.find((value) => value.contactId === contact)?.displayName,
    ).toBe("Amit");
    expect(
      contactsB
        .json<ContactListResponse>()
        .contacts.find((value) => value.contactId === contact)?.displayName,
    ).toBe("Neha");

    const createRequest = {
      method: "POST" as const,
      url: "/internal/conversations",
      headers: {
        ...authorizationA,
        "idempotency-key": "phase1-integration-conversation",
      },
      payload: { contactId: contact, agentId: agentA },
    };
    const created = await application.http.inject(createRequest);
    const createReplay = await application.http.inject(createRequest);
    expect(created.statusCode).toBe(201);
    expect(createReplay.statusCode).toBe(201);
    const createdBody = created.json<CreateConversationResponse>();
    createdConversationId = createdBody.conversation.conversationId;
    expect(createdBody.replayed).toBe(false);
    expect(createReplay.json<CreateConversationResponse>()).toEqual({
      conversation: createdBody.conversation,
      replayed: true,
    });

    const messageRequest = {
      method: "POST" as const,
      url: `/internal/conversations/${createdConversationId}/messages`,
      headers: {
        ...authorizationA,
        "idempotency-key": "phase1-integration-message",
      },
      payload: {
        clientMessageId: "phase1-integration-client-message",
        text: canonicalMessage,
      },
    };
    const accepted = await application.http.inject(messageRequest);
    const messageReplay = await application.http.inject(messageRequest);
    const messageConflict = await application.http.inject({
      ...messageRequest,
      payload: { ...messageRequest.payload, text: "changed payload" },
    });
    const channelReplay = await application.http.inject({
      ...messageRequest,
      headers: {
        ...authorizationA,
        "idempotency-key": "phase1-integration-channel-replay",
      },
    });
    const channelConflict = await application.http.inject({
      ...messageRequest,
      headers: {
        ...authorizationA,
        "idempotency-key": "phase1-integration-channel-conflict",
      },
      payload: { ...messageRequest.payload, text: "changed channel payload" },
    });
    expect(accepted.statusCode).toBe(202);
    expect(messageReplay.statusCode).toBe(202);
    expect(messageConflict.statusCode).toBe(409);
    expect(channelReplay.statusCode).toBe(202);
    expect(channelConflict.statusCode).toBe(409);
    const acceptedBody = accepted.json<AcceptMessageResponse>();
    createdAgentRunId = acceptedBody.agentRunId;
    expect(acceptedBody).toMatchObject({ status: "CREATED", replayed: false });
    expect(messageReplay.json<AcceptMessageResponse>()).toEqual({
      ...acceptedBody,
      replayed: true,
    });
    expect(channelReplay.json<AcceptMessageResponse>()).toEqual({
      ...acceptedBody,
      replayed: true,
    });

    const foreignBeforeExecution = await application.http.inject({
      method: "GET",
      url: `/internal/agent-runs/${createdAgentRunId}`,
      headers: authorizationB,
    });
    expect(foreignBeforeExecution.statusCode).toBe(404);
    expect(foreignBeforeExecution.body).not.toContain(createdAgentRunId);

    const firstTick = await worker.worker.pollOnce();
    const runAfterFirstTick = await application.http.inject({
      method: "GET",
      url: `/internal/agent-runs/${createdAgentRunId}`,
      headers: authorizationA,
    });
    const secondTick = await worker.worker.pollOnce();
    expect(runAfterFirstTick.json<AgentRunResponse>()).toMatchObject({
      status: "COMPLETED",
      failureCode: null,
      statePolicyVersion: 1,
      stateProcessingStatus: "PENDING",
      stateProcessedAt: null,
    });
    expect(firstTick.jobsCompleted).toBe(1);
    expect(secondTick.jobsCompleted).toBe(1);

    const [createReplayAfterMutation, messageReplayAfterCompletion] =
      await Promise.all([
        application.http.inject(createRequest),
        application.http.inject(messageRequest),
      ]);
    expect(
      createReplayAfterMutation.json<CreateConversationResponse>(),
    ).toEqual({
      conversation: createdBody.conversation,
      replayed: true,
    });
    expect(messageReplayAfterCompletion.json<AcceptMessageResponse>()).toEqual({
      ...acceptedBody,
      replayed: true,
    });

    const [runResponse, messagesResponse, contactResponse, traceResponse] =
      await Promise.all([
        application.http.inject({
          method: "GET",
          url: `/internal/agent-runs/${createdAgentRunId}`,
          headers: authorizationA,
        }),
        application.http.inject({
          method: "GET",
          url: `/internal/conversations/${createdConversationId}/messages`,
          headers: authorizationA,
        }),
        application.http.inject({
          method: "GET",
          url: `/internal/contacts/${contact}`,
          headers: authorizationA,
        }),
        application.http.inject({
          method: "GET",
          url: `/internal/agent-runs/${createdAgentRunId}/trace`,
          headers: authorizationA,
        }),
      ]);

    expect(runResponse.statusCode).toBe(200);
    const completedRun = runResponse.json<AgentRunResponse>();
    expect(completedRun).toMatchObject({
      status: "COMPLETED",
      modelCalls: 3,
      toolCalls: 2,
      totalSteps: 5,
      failureCode: null,
      statePolicyVersion: 1,
      stateProcessingStatus: "COMPLETED",
    });
    expect(completedRun.stateProcessedAt).not.toBeNull();
    const messages =
      messagesResponse.json<ConversationMessagesResponse>().messages;
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      direction: "INBOUND",
      authorType: "CONTACT",
      text: canonicalMessage,
    });
    expect(messages[1]).toMatchObject({
      direction: "OUTBOUND",
      authorType: "AGENT",
      agentRunId: createdAgentRunId,
    });
    expect(messages[1]?.text).toContain("₹70 lakh");
    expect(messages[1]?.text).toContain("WT-102");
    expect(messages[1]?.text).toContain("10:00 AM or 2:00 PM");
    expect(messages[1]?.text).toContain("haven’t scheduled anything");

    const updatedContact = contactResponse.json<ContactSummary>();
    expect(
      updatedContact.fields.find((field) => field.key === "budget_max")?.value,
    ).toEqual({ amount: 7_000_000, currency: "INR" });

    expect(traceResponse.statusCode).toBe(200);
    const trace = traceResponse.json<AgentRunTraceResponse>();
    expect(trace.contextBuilds).toHaveLength(2);
    expect(trace.contextItems.length).toBeGreaterThan(0);
    for (const build of trace.contextBuilds) {
      expect(build).toMatchObject({
        policy_version: 2,
        execution_path: "DEEP",
        planner_version: "phase2-context-plan-v1",
        token_estimator_version: "approximate-chars-v1",
      });
      const planTrace = requireTraceRecord(build["plan_trace"], "plan trace");
      expect(planTrace).toMatchObject({
        version: "phase2-context-plan-v1",
        planner: "DETERMINISTIC",
        path: "DEEP",
      });
      expect(planTrace["enabledSources"]).toEqual(
        expect.arrayContaining([
          "SYSTEM_POLICY",
          "AGENT_CONFIG",
          "CONVERSATION",
          "CRM",
          "MEMORY",
          "KNOWLEDGE",
        ]),
      );
      expect(planTrace["rationaleCodes"]).toEqual(
        expect.arrayContaining([
          "ACTION_REQUESTED",
          "CRM_FIELDS_REQUIRED",
          "KNOWLEDGE_RETRIEVAL_REQUIRED",
        ]),
      );
      const routes = requireTraceRecords(planTrace["routes"], "plan routes");
      expect(findTraceRoute(routes, "CRM")).toMatchObject({
        status: "ENABLED",
        crmFields: [
          "display_name",
          "contact_version",
          "budget_max",
          "preferred_location",
          "selected_property_reference",
        ],
      });
      expect(findTraceRoute(routes, "MEMORY")).toMatchObject({
        status: "ENABLED",
      });
      expect(findTraceRoute(routes, "KNOWLEDGE")).toMatchObject({
        status: "ENABLED",
      });
      const resolutionTrace = requireTraceRecord(
        build["resolution_trace"],
        "resolution trace",
      );
      expect(resolutionTrace["originalQueryHash"]).toMatch(/^[0-9a-f]{64}$/);
      expect(resolutionTrace["rewrittenQueryHash"]).toMatch(/^[0-9a-f]{64}$/);
      expect(Array.isArray(resolutionTrace["resolutions"])).toBe(true);
      expect(build["conflict_trace"]).toEqual(expect.any(Object));
      expect(build["degradations"]).toEqual(expect.any(Array));
      const sourceUsage = requireTraceRecord(
        build["source_usage"],
        "source usage",
      );
      for (const source of [
        "SYSTEM_POLICY",
        "AGENT_CONFIG",
        "CONVERSATION",
        "CRM",
        "MEMORY",
        "KNOWLEDGE",
      ]) {
        expect(typeof sourceUsage[source]).toBe("number");
      }
      expect(JSON.stringify(planTrace)).not.toContain(canonicalMessage);
    }
    for (const item of trace.contextItems) {
      expect(item).not.toHaveProperty("content_projection");
    }
    expect(
      [
        ...new Set(
          trace.contextItems
            .filter((item) => item.source_type === "CRM")
            .map((item) => item.fact_key)
            .filter((value): value is string => value !== null),
        ),
      ].sort(),
    ).toEqual([
      "contact.budget_max",
      "contact.contact_version",
      "contact.display_name",
      "contact.preferred_location",
    ]);
    expect(trace.modelInvocations).toHaveLength(3);
    expect(trace.toolExecutions).toHaveLength(2);
    expect(trace.crmChanges).toHaveLength(1);
    expect(trace.crmFieldCandidates).toHaveLength(0);
    expect(trace.retrievalRuns).toHaveLength(1);
    expect(trace.retrievalRuns[0]).toMatchObject({
      retrieval_policy_version: 2,
      retrieval_strategy: "HYBRID",
      pipeline_version: PHASE_NINE_KNOWLEDGE_PIPELINE_VERSION,
      embedding_model_version: PHASE_NINE_EMBEDDING_MODEL_VERSION,
      embedding_dimensions: 96,
      embedding_failure_code: null,
      minimum_score: 0.5,
      fusion_version: PHASE_NINE_FUSION_VERSION,
      reranker_version: PHASE_NINE_RERANKER_VERSION,
    });
    expect(trace.retrievalRuns[0]?.["query_embedding_hash"]).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(
      Number(trace.retrievalRuns[0]?.["lexical_candidate_count"]),
    ).toBeGreaterThan(0);
    expect(
      Number(trace.retrievalRuns[0]?.["semantic_candidate_count"]),
    ).toBeGreaterThan(0);
    expect(
      Number(trace.retrievalRuns[0]?.["merged_candidate_count"]),
    ).toBeGreaterThan(0);
    const hybridKnowledgeItems = trace.contextItems.filter(
      (item) => item.source_type === "KNOWLEDGE",
    );
    expect(hybridKnowledgeItems.length).toBeGreaterThan(0);
    for (const item of hybridKnowledgeItems) {
      expect(item.sensitivity).toBe("INTERNAL");
      const rankingSignals = requireTraceRecord(
        item.ranking_signals,
        "hybrid Knowledge ranking signals",
      );
      expect(Number(rankingSignals["relevance"])).toBeGreaterThanOrEqual(0.5);
      expect(Number(rankingSignals["relevance"])).toBeLessThanOrEqual(1);
    }
    expect(trace.memoryCandidates).toHaveLength(1);
    expect(trace.memoryCandidates[0]).toMatchObject({
      status: "ACCEPTED",
      decision_reason: "CREATED",
    });
    expect(trace.stateProcessingRuns).toHaveLength(1);
    expect(trace.stateProcessingRuns[0]).toMatchObject({
      policy_version: 1,
      extractor_version: "deterministic-state-extractor-v1",
      status: "COMPLETED",
      crm_candidate_count: 0,
      memory_candidate_count: 1,
      applied_count: 1,
    });
    expect(trace.events.map((event) => event["to_status"])).toContain(
      "COMPLETED",
    );
    expect(
      trace.toolExecutions.some(
        (execution) =>
          execution["tool_name"] === "viewing.check_availability@1" &&
          (
            execution["result_summary"] as Record<string, unknown> | undefined
          )?.["scheduled"] === false,
      ),
    ).toBe(true);

    await addContextTraceRedactionCanaries(createdAgentRunId);
    const originalPermissions = await replacePrincipalPermissions([
      "agent:trace",
      "conversation:read",
    ]);
    try {
      const restrictedTraceResponse = await application.http.inject({
        method: "GET",
        url: `/internal/agent-runs/${createdAgentRunId}/trace`,
        headers: authorizationA,
      });
      expect(restrictedTraceResponse.statusCode).toBe(200);
      const restrictedTrace =
        restrictedTraceResponse.json<AgentRunTraceResponse>();
      expect(restrictedTrace.crmChanges).toEqual([]);
      expect(restrictedTrace.crmFieldCandidates).toEqual([]);
      expect(restrictedTrace.retrievalRuns).toEqual([]);
      expect(restrictedTrace.memoryCandidates).toEqual([]);
      expect(restrictedTrace.stateProcessingRuns).toHaveLength(1);
      const restrictedStateRun = requireTraceRecord(
        restrictedTrace.stateProcessingRuns[0],
        "restricted state processing run",
      );
      expect(restrictedStateRun).toMatchObject({
        crm_candidate_count: { redacted: true },
        memory_candidate_count: { redacted: true },
        applied_count: { redacted: true },
        rejected_count: { redacted: true },
        conflict_count: { redacted: true },
      });
      const restrictedStateDecisionTrace = requireTraceRecord(
        restrictedStateRun["decision_trace"],
        "restricted state decision trace",
      );
      expect(restrictedStateDecisionTrace).toMatchObject({
        crm: { redacted: true },
        memory: { redacted: true },
      });
      expect(restrictedStateDecisionTrace["rejected"]).toEqual([]);
      for (const build of restrictedTrace.contextBuilds) {
        expect(build["source_usage"]).toMatchObject({
          CRM: { redacted: true },
          MEMORY: { redacted: true },
          KNOWLEDGE: { redacted: true },
        });
      }
      const restrictedContextItems = restrictedTrace.contextItems.filter(
        (item) => ["CRM", "MEMORY", "KNOWLEDGE"].includes(item.source_type),
      );
      expect(restrictedContextItems.length).toBeGreaterThan(0);
      for (const item of restrictedContextItems) {
        expect(item.source_id).toBe("[REDACTED]");
        expect(item.provenance).toEqual({ redacted: true });
        expect(item.supporting_provenance).toEqual([]);
        expect(item.dedupe_key).toBeNull();
        expect(item.fact_key).toBeNull();
        expect(item.fact_value_hash).toBeNull();
        expect(item.conflict_keys).toEqual([]);
        expect(item).not.toHaveProperty("content_projection");
      }
      const serializedContextTrace = JSON.stringify({
        builds: restrictedTrace.contextBuilds,
        items: restrictedTrace.contextItems,
      });
      for (const canary of [
        "crm-source-canary",
        "memory-source-canary",
        "knowledge-source-canary",
        "raw-query-canary",
        "a".repeat(64),
        "b".repeat(64),
        "c".repeat(64),
      ]) {
        expect(serializedContextTrace).not.toContain(canary);
      }
      expect(restrictedTrace.toolExecutions).toHaveLength(2);
      for (const execution of restrictedTrace.toolExecutions) {
        expect(execution["arguments_redacted"]).toEqual({ redacted: true });
        expect(execution["result_summary"]).toEqual({ redacted: true });
      }
    } finally {
      await replacePrincipalPermissions(originalPermissions);
    }

    const mixedPermissions = await replacePrincipalPermissions([
      "agent:trace",
      "conversation:read",
      "crm:read",
    ]);
    try {
      const mixedTraceResponse = await application.http.inject({
        method: "GET",
        url: `/internal/agent-runs/${createdAgentRunId}/trace`,
        headers: authorizationA,
      });
      const mixedTrace = mixedTraceResponse.json<AgentRunTraceResponse>();
      const serializedConflictTrace = JSON.stringify(
        mixedTrace.contextBuilds.map((build) => build["conflict_trace"]),
      );
      expect(serializedConflictTrace).toContain("e".repeat(64));
      expect(serializedConflictTrace).not.toContain("d".repeat(64));
      expect(serializedConflictTrace).not.toContain("f".repeat(64));
    } finally {
      await replacePrincipalPermissions(mixedPermissions);
    }

    const foreignTrace = await application.http.inject({
      method: "GET",
      url: `/internal/agent-runs/${createdAgentRunId}/trace`,
      headers: authorizationB,
    });
    expect(foreignTrace.statusCode).toBe(404);
    expect(foreignTrace.body).not.toContain(createdAgentRunId);
  });

  it("rejects an unavailable active model before persisting the turn", async () => {
    const conversationId = createdConversationId!;
    const idempotencyKey = "phase11-model-admission-mismatch";
    const before = await readModelAdmissionCardinality(
      conversationId,
      idempotencyKey,
    );
    const previous = await activateModelMismatchConfigFixture();
    try {
      const response = await application.http.inject({
        method: "POST",
        url: `/internal/conversations/${conversationId}/messages`,
        headers: {
          authorization: `Bearer ${tokenA}`,
          "idempotency-key": idempotencyKey,
        },
        payload: {
          clientMessageId: "phase11-model-admission-mismatch-client",
          text: "This request must not be persisted.",
        },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json<{ error: { code: string } }>()).toMatchObject({
        error: { code: "AGENT_MODEL_CONFIG_UNAVAILABLE" },
      });
      expect(
        await readModelAdmissionCardinality(conversationId, idempotencyKey),
      ).toEqual(before);
    } finally {
      await restoreAgentConfig(previous);
      await removeModelMismatchConfigFixture();
    }
  });

  it("uses the v2 FAST path without loading memory or knowledge", async () => {
    const authorization = { authorization: `Bearer ${tokenA}` };
    const conversationResponse = await application.http.inject({
      method: "POST",
      url: "/internal/conversations",
      headers: {
        ...authorization,
        "idempotency-key": "phase2-fast-path-conversation",
      },
      payload: { contactId: contact, agentId: agentA },
    });
    expect(conversationResponse.statusCode).toBe(201);
    fastPathConversationId =
      conversationResponse.json<CreateConversationResponse>().conversation
        .conversationId;

    const accepted = await application.http.inject({
      method: "POST",
      url: `/internal/conversations/${fastPathConversationId}/messages`,
      headers: {
        ...authorization,
        "idempotency-key": "phase2-fast-path-message",
      },
      payload: {
        clientMessageId: "phase2-fast-path-client-message",
        text: "Thanks",
      },
    });
    expect(accepted.statusCode).toBe(202);
    fastPathAgentRunId = accepted.json<AcceptMessageResponse>().agentRunId;

    const firstTick = await worker.worker.pollOnce();
    const secondTick = await worker.worker.pollOnce();
    expect(firstTick.jobsCompleted).toBe(1);
    expect(secondTick.jobsCompleted).toBe(1);

    const [runResponse, traceResponse] = await Promise.all([
      application.http.inject({
        method: "GET",
        url: `/internal/agent-runs/${fastPathAgentRunId}`,
        headers: authorization,
      }),
      application.http.inject({
        method: "GET",
        url: `/internal/agent-runs/${fastPathAgentRunId}/trace`,
        headers: authorization,
      }),
    ]);
    expect(runResponse.json<AgentRunResponse>()).toMatchObject({
      status: "COMPLETED",
      modelCalls: 1,
      toolCalls: 0,
      failureCode: null,
    });

    const trace = traceResponse.json<AgentRunTraceResponse>();
    expect(trace.contextBuilds).toHaveLength(1);
    const fastBuild = trace.contextBuilds[0];
    expect(fastBuild).toMatchObject({
      policy_version: 2,
      execution_path: "FAST",
      planner_version: "phase2-context-plan-v1",
      source_usage: {
        MEMORY: 0,
        KNOWLEDGE: 0,
      },
    });
    const fastPlanTrace = requireTraceRecord(
      fastBuild?.["plan_trace"],
      "FAST plan trace",
    );
    expect(fastPlanTrace).toMatchObject({
      version: "phase2-context-plan-v1",
      path: "FAST",
      enabledSources: ["SYSTEM_POLICY", "AGENT_CONFIG", "CONVERSATION", "CRM"],
    });
    const fastRoutes = requireTraceRecords(
      fastPlanTrace["routes"],
      "FAST plan routes",
    );
    expect(findTraceRoute(fastRoutes, "CRM")).toMatchObject({
      status: "ENABLED",
      reason: "FAST_PATH_IDENTITY",
      crmFields: ["display_name"],
    });
    expect(findTraceRoute(fastRoutes, "MEMORY")).toMatchObject({
      status: "DISABLED",
      reason: "PLANNER_OMITTED",
    });
    expect(findTraceRoute(fastRoutes, "KNOWLEDGE")).toMatchObject({
      status: "DISABLED",
      reason: "PLANNER_OMITTED",
    });
    expect(trace.retrievalRuns).toEqual([]);
    expect(
      trace.contextItems.some((item) =>
        ["MEMORY", "KNOWLEDGE"].includes(item.source_type),
      ),
    ).toBe(false);
    expect(
      trace.contextItems
        .filter((item) => item.source_type === "CRM")
        .map((item) => item.fact_key),
    ).toEqual(["contact.display_name"]);
  });

  it("does not action an explicit property outside authorized contact memory", async () => {
    const authorization = { authorization: `Bearer ${tokenA}` };
    const conversationResponse = await application.http.inject({
      method: "POST",
      url: "/internal/conversations",
      headers: {
        ...authorization,
        "idempotency-key": "phase2-unknown-property-conversation",
      },
      payload: { contactId: contact, agentId: agentA },
    });
    expect(conversationResponse.statusCode).toBe(201);
    unknownPropertyConversationId =
      conversationResponse.json<CreateConversationResponse>().conversation
        .conversationId;

    const accepted = await application.http.inject({
      method: "POST",
      url: `/internal/conversations/${unknownPropertyConversationId}/messages`,
      headers: {
        ...authorization,
        "idempotency-key": "phase2-unknown-property-message",
      },
      payload: {
        clientMessageId: "phase2-unknown-property-client-message",
        text: "Can we view ZZ-999 this Sunday?",
      },
    });
    expect(accepted.statusCode).toBe(202);
    unknownPropertyAgentRunId =
      accepted.json<AcceptMessageResponse>().agentRunId;

    expect((await worker.worker.pollOnce()).jobsCompleted).toBe(1);
    expect((await worker.worker.pollOnce()).jobsCompleted).toBe(1);

    const [runResponse, traceResponse, messagesResponse] = await Promise.all([
      application.http.inject({
        method: "GET",
        url: `/internal/agent-runs/${unknownPropertyAgentRunId}`,
        headers: authorization,
      }),
      application.http.inject({
        method: "GET",
        url: `/internal/agent-runs/${unknownPropertyAgentRunId}/trace`,
        headers: authorization,
      }),
      application.http.inject({
        method: "GET",
        url: `/internal/conversations/${unknownPropertyConversationId}/messages`,
        headers: authorization,
      }),
    ]);
    expect(runResponse.json<AgentRunResponse>()).toMatchObject({
      status: "COMPLETED",
      modelCalls: 1,
      toolCalls: 0,
      failureCode: null,
    });
    const trace = traceResponse.json<AgentRunTraceResponse>();
    expect(trace.toolExecutions).toEqual([]);
    expect(trace.retrievalRuns).toHaveLength(1);
    expect(trace.contextBuilds[0]?.["degradations"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceType: "MEMORY",
          detailCode: "REFERENCE_NOT_IN_ACTIVE_MEMORY",
        }),
      ]),
    );
    expect(
      messagesResponse.json<ConversationMessagesResponse>().messages.at(-1)
        ?.text,
    ).toContain("don’t have enough reliable evidence");
  });

  it("executes a viewing-only turn from lowercase admitted intent", async () => {
    const outcome = await executeAdditionalTurn(
      "phase2-viewing-only-lowercase",
      "Can we view wt-102 this Sunday?",
    );

    expect(outcome.run).toMatchObject({
      status: "COMPLETED",
      modelCalls: 2,
      toolCalls: 1,
      failureCode: null,
    });
    expect(
      outcome.trace.toolExecutions.map((execution) => execution["tool_name"]),
    ).toEqual(["viewing.check_availability@1"]);
    const serializedResolutionTrace = JSON.stringify(
      outcome.trace.contextBuilds[0]?.["resolution_trace"],
    );
    expect(serializedResolutionTrace).toContain(sha256("WT-102"));
    expect(serializedResolutionTrace).not.toContain("WT-102");
  });

  it("fails closed for negated, wrong-day, incomplete, and multi-reference viewing text", async () => {
    const cases = [
      ["negated", "I cannot view WT-102 this Sunday."],
      ["wrong-day", "Can we view WT-102 this Monday?"],
      ["incomplete", "Is WT-102 available?"],
      ["multi-reference", "Can we view WT-102 or ZZ-999 this Sunday?"],
    ] as const;

    for (const [key, text] of cases) {
      const outcome = await executeAdditionalTurn(`phase2-${key}`, text);
      expect(outcome.run).toMatchObject({
        status: "COMPLETED",
        modelCalls: 1,
        toolCalls: 0,
        failureCode: null,
      });
      expect(outcome.trace.toolExecutions).toEqual([]);
      if (key === "multi-reference") {
        expect(outcome.trace.contextBuilds[0]?.["degradations"]).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              sourceType: "MEMORY",
              detailCode: "REFERENCE_NOT_IN_ACTIVE_MEMORY",
            }),
          ]),
        );
      }
    }
  });

  it("does not authorize viewing from unrelated FOUND knowledge", async () => {
    await setCanonicalViewingPolicyClaim(false);
    canonicalViewingClaimRemoved = true;
    try {
      const outcome = await executeAdditionalTurn(
        "phase2-unrelated-found",
        "Can we view WT-102 this Sunday?",
      );
      expect(outcome.run).toMatchObject({
        status: "COMPLETED",
        modelCalls: 1,
        toolCalls: 0,
        failureCode: null,
      });
      expect(outcome.trace.retrievalRuns).toHaveLength(1);
      expect(outcome.trace.retrievalRuns[0]?.["status"]).toBe("FOUND");
      expect(outcome.trace.toolExecutions).toEqual([]);
    } finally {
      await setCanonicalViewingPolicyClaim(true);
      canonicalViewingClaimRemoved = false;
    }
  });

  it("keeps policy-v1 unrelated FOUND evidence non-actioning", async () => {
    const previousConfig = await activatePublishedConfig(
      "00000000-0000-7000-8000-000000000305",
      3,
    );
    await setCanonicalViewingPolicyClaim(false);
    canonicalViewingClaimRemoved = true;
    try {
      const outcome = await executeAdditionalTurn(
        "phase1-unrelated-found",
        "Can we view WT-102 this Sunday?",
      );
      expect(outcome.run).toMatchObject({
        status: "COMPLETED",
        modelCalls: 1,
        toolCalls: 0,
        failureCode: null,
      });
      expect(outcome.trace.contextBuilds[0]).toMatchObject({
        policy_version: 1,
        planner_version: "phase1-static-v1",
      });
      expect(outcome.trace.retrievalRuns[0]?.["status"]).toBe("FOUND");
    } finally {
      await setCanonicalViewingPolicyClaim(true);
      canonicalViewingClaimRemoved = false;
      await restoreAgentConfig(previousConfig);
    }
  });

  it("does not authorize a property reference carried by non-property Memory", async () => {
    await setCanonicalPropertyMemoryEntityType("CONTACT");
    canonicalMemoryEntityChanged = true;
    try {
      const outcome = await executeAdditionalTurn(
        "phase2-wrong-memory-entity",
        "Can we view WT-102 this Sunday?",
      );
      expect(outcome.run).toMatchObject({
        status: "COMPLETED",
        modelCalls: 1,
        toolCalls: 0,
        failureCode: null,
      });
      expect(outcome.trace.toolExecutions).toEqual([]);

      const previousConfig = await activatePublishedConfig(
        "00000000-0000-7000-8000-000000000305",
        3,
      );
      try {
        const legacyOutcome = await executeAdditionalTurn(
          "phase1-wrong-memory-entity",
          "Can we view WT-102 this Sunday?",
        );
        expect(legacyOutcome.run).toMatchObject({
          status: "COMPLETED",
          modelCalls: 1,
          toolCalls: 0,
          failureCode: null,
        });
      } finally {
        await restoreAgentConfig(previousConfig);
      }
    } finally {
      await setCanonicalPropertyMemoryEntityType("PROPERTY");
      canonicalMemoryEntityChanged = false;
    }
  });

  it("denies action for a non-selected conflicting policy claim", async () => {
    await installNonMatchingConflictFixture();
    nonMatchingConflictInstalled = true;
    const outcome = await executeAdditionalTurn(
      "phase2-nonmatching-policy-conflict",
      "Can we view WT-102 this Sunday?",
    );
    expect(outcome.run).toMatchObject({
      status: "COMPLETED",
      modelCalls: 1,
      toolCalls: 0,
      failureCode: null,
    });
    expect(outcome.trace.retrievalRuns).toHaveLength(2);
    expect(
      outcome.trace.retrievalRuns.some(
        (retrieval) => retrieval["status"] === "NO_RELIABLE_EVIDENCE",
      ),
    ).toBe(true);
    expect(outcome.trace.contextBuilds[0]?.["degradations"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "UNRESOLVED_CONFLICT",
          detailCode: "KNOWLEDGE_CLAIM_CONFLICT",
        }),
      ]),
    );
    await removeTurnFixture(outcome.conversationId, outcome.agentRunId);
    await removeNonMatchingConflictFixture();
    nonMatchingConflictInstalled = false;
  });

  it("caps assigned knowledge bases and reports truncation", async () => {
    await installKnowledgeOverflowFixture();
    knowledgeOverflowInstalled = true;
    const outcome = await executeAdditionalTurn(
      "phase2-knowledge-overflow",
      "Can we view WT-102 this Sunday?",
    );
    expect(outcome.run).toMatchObject({
      status: "COMPLETED",
      modelCalls: 1,
      toolCalls: 0,
      failureCode: null,
    });
    expect(outcome.trace.retrievalRuns).toHaveLength(8);
    expect(outcome.trace.contextBuilds[0]?.["degradations"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceType: "KNOWLEDGE",
          detailCode: "KNOWLEDGE_BASE_LIMIT",
        }),
      ]),
    );
    await removeTurnFixture(outcome.conversationId, outcome.agentRunId);
    await removeKnowledgeOverflowFixture();
    knowledgeOverflowInstalled = false;
  });

  it("bounds reference-resolution trace near the admitted input limit", async () => {
    const references = Array.from(
      { length: 640 },
      (_, index) => `AA-${String(index + 1_000)}`,
    );
    const text = `Compare ${references.join(" and ")} for Sunday viewing.`;
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(8_192);

    const outcome = await executeAdditionalTurn(
      "phase2-bounded-resolution-trace",
      text,
    );
    expect(outcome.run).toMatchObject({
      status: "COMPLETED",
      modelCalls: 1,
      toolCalls: 0,
      failureCode: null,
    });
    const resolutionTrace = requireTraceRecord(
      outcome.trace.contextBuilds[0]?.["resolution_trace"],
      "bounded resolution trace",
    );
    expect(
      requireTraceRecords(resolutionTrace["resolutions"], "resolutions"),
    ).toHaveLength(32);
    expect(
      Buffer.byteLength(JSON.stringify(resolutionTrace), "utf8"),
    ).toBeLessThan(65_536);
    expect(outcome.trace.contextBuilds[0]?.["degradations"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "QUERY_TRUNCATED",
          detailCode: "REFERENCE_RESOLUTION_LIMIT",
        }),
      ]),
    );
  });

  it("blocks an action when assigned knowledge bases contain conflicting claims", async () => {
    await installConflictingKnowledgeFixture();
    conflictingKnowledgeInstalled = true;
    const authorization = { authorization: `Bearer ${tokenA}` };
    const conversationResponse = await application.http.inject({
      method: "POST",
      url: "/internal/conversations",
      headers: {
        ...authorization,
        "idempotency-key": "phase2-conflicting-knowledge-conversation",
      },
      payload: { contactId: contact, agentId: agentA },
    });
    expect(conversationResponse.statusCode).toBe(201);
    conflictConversationId =
      conversationResponse.json<CreateConversationResponse>().conversation
        .conversationId;

    const accepted = await application.http.inject({
      method: "POST",
      url: `/internal/conversations/${conflictConversationId}/messages`,
      headers: {
        ...authorization,
        "idempotency-key": "phase2-conflicting-knowledge-message",
      },
      payload: {
        clientMessageId: "phase2-conflicting-knowledge-client-message",
        text: "Can we view WT-102 this Sunday?",
      },
    });
    expect(accepted.statusCode).toBe(202);
    conflictAgentRunId = accepted.json<AcceptMessageResponse>().agentRunId;

    expect((await worker.worker.pollOnce()).jobsCompleted).toBe(1);
    expect((await worker.worker.pollOnce()).jobsCompleted).toBe(1);

    const [runResponse, traceResponse] = await Promise.all([
      application.http.inject({
        method: "GET",
        url: `/internal/agent-runs/${conflictAgentRunId}`,
        headers: authorization,
      }),
      application.http.inject({
        method: "GET",
        url: `/internal/agent-runs/${conflictAgentRunId}/trace`,
        headers: authorization,
      }),
    ]);
    expect(runResponse.json<AgentRunResponse>()).toMatchObject({
      status: "COMPLETED",
      modelCalls: 1,
      toolCalls: 0,
      failureCode: null,
    });
    const trace = traceResponse.json<AgentRunTraceResponse>();
    expect(trace.toolExecutions).toEqual([]);
    expect(trace.retrievalRuns).toHaveLength(2);
    expect(trace.contextItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source_type: "KNOWLEDGE",
          source_id: conflictingKnowledgeChunkId,
          sensitivity: "RESTRICTED",
        }),
      ]),
    );
    expect(trace.contextBuilds[0]?.["degradations"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "UNRESOLVED_CONFLICT",
          detailCode: "COMPETING_EVIDENCE",
        }),
      ]),
    );
    const conflictTrace = requireTraceRecord(
      trace.contextBuilds[0]?.["conflict_trace"],
      "conflict trace",
    );
    const conflicts = requireTraceRecords(
      conflictTrace["conflicts"],
      "conflicts",
    );
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      status: "UNRESOLVED",
      resolutionReason: "COMPETING_EVIDENCE",
    });
    expect(conflicts[0]?.["claimKeyHash"]).toMatch(/^[0-9a-f]{64}$/);
    expect(conflicts[0]).not.toHaveProperty("winnerReference");
    expect(conflicts[0]).not.toHaveProperty("supersededReferences");
    expect(JSON.stringify(conflictTrace)).not.toContain(
      "viewing.availability.authorization",
    );

    const originalPermissions = await replacePrincipalPermissions([
      "agent:trace",
      "conversation:read",
    ]);
    try {
      const restrictedResponse = await application.http.inject({
        method: "GET",
        url: `/internal/agent-runs/${conflictAgentRunId}/trace`,
        headers: authorization,
      });
      expect(restrictedResponse.statusCode).toBe(200);
      const restricted = restrictedResponse.json<AgentRunTraceResponse>();
      expect(
        JSON.stringify(restricted.contextBuilds[0]?.["conflict_trace"]),
      ).not.toContain(conflictingKnowledgeChunkId);
      const restrictedConflict = requireTraceRecord(
        restricted.contextBuilds[0]?.["conflict_trace"],
        "restricted conflict trace",
      );
      expect(JSON.stringify(restrictedConflict)).not.toContain(
        conflicts[0]?.["claimKeyHash"],
      );
    } finally {
      await replacePrincipalPermissions(originalPermissions);
    }
  });

  it("terminalizes an interrupted write run and emits reconciliation evidence", async () => {
    const authorization = { authorization: `Bearer ${tokenA}` };
    const conversationResponse = await application.http.inject({
      method: "POST",
      url: "/internal/conversations",
      headers: {
        ...authorization,
        "idempotency-key": "phase1-recovery-conversation",
      },
      payload: { contactId: contact, agentId: agentA },
    });
    expect(conversationResponse.statusCode).toBe(201);
    recoveredConversationId =
      conversationResponse.json<CreateConversationResponse>().conversation
        .conversationId;

    const accepted = await application.http.inject({
      method: "POST",
      url: `/internal/conversations/${recoveredConversationId}/messages`,
      headers: {
        ...authorization,
        "idempotency-key": "phase1-recovery-message",
      },
      payload: {
        clientMessageId: "phase1-recovery-client-message",
        text: "Please tell me what information you still need.",
      },
    });
    expect(accepted.statusCode).toBe(202);
    recoveredAgentRunId = accepted.json<AcceptMessageResponse>().agentRunId;
    await expirePartialRunWithCommittedWrite(recoveredAgentRunId);

    const tick = await worker.worker.pollOnce();
    expect(tick.jobsClaimed).toBe(1);
    expect(tick.jobsCompleted).toBe(1);

    const [runResponse, messagesResponse] = await Promise.all([
      application.http.inject({
        method: "GET",
        url: `/internal/agent-runs/${recoveredAgentRunId}`,
        headers: authorization,
      }),
      application.http.inject({
        method: "GET",
        url: `/internal/conversations/${recoveredConversationId}/messages`,
        headers: authorization,
      }),
    ]);
    const recoveredRun = runResponse.json<AgentRunResponse>();
    expect(recoveredRun).toMatchObject({
      status: "FAILED",
      failureCode: "AGENT_RUN_INTERRUPTED",
      modelCalls: 0,
      toolCalls: 0,
      statePolicyVersion: 1,
      stateProcessingStatus: "SKIPPED",
    });
    expect(recoveredRun.stateProcessedAt).not.toBeNull();
    expect(
      messagesResponse.json<ConversationMessagesResponse>().messages,
    ).toHaveLength(1);
    const recoveryEvidence = await loadRecoveryEvidence(recoveredAgentRunId);
    expect(recoveryEvidence.failure_detail).toMatchObject({
      reconciliationRequired: true,
      writeToolExecutions: [
        {
          toolExecutionId: "10000000-0000-7000-8000-000000000902",
          status: "SUCCEEDED",
        },
      ],
      crmChangeIds: ["10000000-0000-7000-8000-000000000901"],
    });
    expect(recoveryEvidence.failure_audit_count).toBe(1);
    expect(recoveryEvidence.failure_outbox_count).toBe(1);

    const originalPermissions = await replacePrincipalPermissions([
      "agent:trace",
      "conversation:read",
    ]);
    try {
      const restrictedTraceResponse = await application.http.inject({
        method: "GET",
        url: `/internal/agent-runs/${recoveredAgentRunId}/trace`,
        headers: authorization,
      });
      expect(restrictedTraceResponse.statusCode).toBe(200);
      const restrictedTrace =
        restrictedTraceResponse.json<AgentRunTraceResponse>();
      const historicalEvent = restrictedTrace.events.find(
        (event) => event["event_type"] === "LEGACY_RECONCILIATION_DETAIL",
      );
      expect(historicalEvent?.["payload"]).toMatchObject({
        reconciliationRequired: true,
        writeToolExecutionCount: 1,
        crmChangeCount: 1,
        nested: {
          writeToolExecutions: [{ status: "SUCCEEDED" }],
        },
      });
      expect(
        (historicalEvent?.["payload"] as Record<string, unknown> | undefined)?.[
          "nested"
        ],
      ).not.toHaveProperty("crmChangeIds");
      const serializedEvents = JSON.stringify(restrictedTrace.events);
      expect(serializedEvents).not.toContain(
        "10000000-0000-7000-8000-000000000901",
      );
      expect(serializedEvents).not.toContain(
        "10000000-0000-7000-8000-000000000902",
      );
    } finally {
      await replacePrincipalPermissions(originalPermissions);
    }
  });

  it("does not turn negated or disputed text into a CRM write or memory", async () => {
    await resetCanonicalContact();
    const authorization = { authorization: `Bearer ${tokenA}` };
    const conversationResponse = await application.http.inject({
      method: "POST",
      url: "/internal/conversations",
      headers: {
        ...authorization,
        "idempotency-key": "phase1-denied-evidence-conversation",
      },
      payload: { contactId: contact, agentId: agentA },
    });
    deniedEvidenceConversationId =
      conversationResponse.json<CreateConversationResponse>().conversation
        .conversationId;
    const accepted = await application.http.inject({
      method: "POST",
      url: `/internal/conversations/${deniedEvidenceConversationId}/messages`,
      headers: {
        ...authorization,
        "idempotency-key": "phase1-denied-evidence-message",
      },
      payload: {
        clientMessageId: "phase1-denied-evidence-client-message",
        text: "My budget is ₹70 lakh? No, keep it at ₹60 lakh. Metro is irrelevant.",
      },
    });
    deniedEvidenceAgentRunId =
      accepted.json<AcceptMessageResponse>().agentRunId;

    const firstTick = await worker.worker.pollOnce();
    const secondTick = await worker.worker.pollOnce();
    expect(firstTick.jobsCompleted).toBe(1);
    expect(secondTick.jobsCompleted).toBe(1);
    const [runResponse, contactResponse, traceResponse] = await Promise.all([
      application.http.inject({
        method: "GET",
        url: `/internal/agent-runs/${deniedEvidenceAgentRunId}`,
        headers: authorization,
      }),
      application.http.inject({
        method: "GET",
        url: `/internal/contacts/${contact}`,
        headers: authorization,
      }),
      application.http.inject({
        method: "GET",
        url: `/internal/agent-runs/${deniedEvidenceAgentRunId}/trace`,
        headers: authorization,
      }),
    ]);
    expect(runResponse.json<AgentRunResponse>()).toMatchObject({
      status: "COMPLETED",
      modelCalls: 1,
      toolCalls: 0,
    });
    expect(
      contactResponse
        .json<ContactSummary>()
        .fields.find((field) => field.key === "budget_max")?.value,
    ).toEqual({ amount: 6_000_000, currency: "INR" });
    const trace = traceResponse.json<AgentRunTraceResponse>();
    expect(trace.toolExecutions).toHaveLength(0);
    expect(trace.crmChanges).toHaveLength(0);
    expect(trace.memoryCandidates).toHaveLength(0);
  });

  it("never plans a tool outside the admitted configuration allowlist", async () => {
    if (
      createdConversationId !== undefined &&
      createdAgentRunId !== undefined
    ) {
      await removeTurnFixture(createdConversationId, createdAgentRunId);
      createdConversationId = undefined;
      createdAgentRunId = undefined;
    }
    await resetCanonicalContact();
    const authorization = { authorization: `Bearer ${tokenA}` };
    const previousConfig = await activateCrmOnlyConfigFixture();
    try {
      const conversationResponse = await application.http.inject({
        method: "POST",
        url: "/internal/conversations",
        headers: {
          ...authorization,
          "idempotency-key": "phase1-crm-only-conversation",
        },
        payload: { contactId: contact, agentId: agentA },
      });
      expect(conversationResponse.statusCode).toBe(201);
      crmOnlyConversationId =
        conversationResponse.json<CreateConversationResponse>().conversation
          .conversationId;
      const accepted = await application.http.inject({
        method: "POST",
        url: `/internal/conversations/${crmOnlyConversationId}/messages`,
        headers: {
          ...authorization,
          "idempotency-key": "phase1-crm-only-message",
        },
        payload: {
          clientMessageId: "phase1-crm-only-client-message",
          text: canonicalMessage,
        },
      });
      expect(accepted.statusCode).toBe(202);
      crmOnlyAgentRunId = accepted.json<AcceptMessageResponse>().agentRunId;
    } finally {
      await restoreAgentConfig(previousConfig);
    }

    const firstTick = await worker.worker.pollOnce();
    await worker.worker.pollOnce();
    expect(firstTick.jobsCompleted).toBe(1);

    const [runResponse, contactResponse, traceResponse, messagesResponse] =
      await Promise.all([
        application.http.inject({
          method: "GET",
          url: `/internal/agent-runs/${crmOnlyAgentRunId}`,
          headers: authorization,
        }),
        application.http.inject({
          method: "GET",
          url: `/internal/contacts/${contact}`,
          headers: authorization,
        }),
        application.http.inject({
          method: "GET",
          url: `/internal/agent-runs/${crmOnlyAgentRunId}/trace`,
          headers: authorization,
        }),
        application.http.inject({
          method: "GET",
          url: `/internal/conversations/${crmOnlyConversationId}/messages`,
          headers: authorization,
        }),
      ]);
    expect(runResponse.json<AgentRunResponse>()).toMatchObject({
      status: "COMPLETED",
      modelCalls: 2,
      toolCalls: 1,
      failureCode: null,
    });
    expect(
      contactResponse
        .json<ContactSummary>()
        .fields.find((field) => field.key === "budget_max")?.value,
    ).toEqual({ amount: 7_000_000, currency: "INR" });
    const trace = traceResponse.json<AgentRunTraceResponse>();
    expect(
      trace.toolExecutions.map((execution) => execution["tool_name"]),
    ).toEqual(["crm.update_contact_fields@1"]);
    expect(trace.retrievalRuns).toHaveLength(1);
    expect(
      trace.contextItems.some((item) => item.source_type === "MEMORY"),
    ).toBe(true);
    expect(
      trace.contextItems.some((item) => item.source_type === "KNOWLEDGE"),
    ).toBe(true);
    for (const build of trace.contextBuilds) {
      expect(build).toMatchObject({
        policy_version: 1,
        execution_path: "DEEP",
        planner_version: "phase1-static-v1",
      });
    }
    const initialBuild = trace.contextBuilds.find(
      (build) => build["reason"] === "INITIAL",
    );
    const afterToolBuild = trace.contextBuilds.find(
      (build) => build["reason"] === "AFTER_TOOL",
    );
    expect(afterToolBuild?.["package_hash"]).not.toBe(
      initialBuild?.["package_hash"],
    );
    const refreshedBudget = trace.contextItems.find(
      (item) =>
        item.context_build_id === afterToolBuild?.["context_build_id"] &&
        item.fact_key === "contact.budget_max" &&
        item.selected,
    );
    expect(refreshedBudget?.fact_value_hash).toBe(
      contextClaimValueHash({
        key: "contact.budget_max",
        value: '{"amount":7000000,"currency":"INR"}',
      }),
    );
    const messages =
      messagesResponse.json<ConversationMessagesResponse>().messages;
    expect(messages.at(-1)?.text).toContain(
      "don’t have authoritative viewing availability",
    );
    expect(messages.at(-1)?.text).not.toContain("10:00 AM");
  });

  it("rechecks the live CRM field policy before an agent write", async () => {
    await resetCanonicalContact();
    const authorization = { authorization: `Bearer ${tokenA}` };
    const conversationResponse = await application.http.inject({
      method: "POST",
      url: "/internal/conversations",
      headers: {
        ...authorization,
        "idempotency-key": "phase1-policy-conversation",
      },
      payload: { contactId: contact, agentId: agentA },
    });
    policyConversationId =
      conversationResponse.json<CreateConversationResponse>().conversation
        .conversationId;
    const accepted = await application.http.inject({
      method: "POST",
      url: `/internal/conversations/${policyConversationId}/messages`,
      headers: {
        ...authorization,
        "idempotency-key": "phase1-policy-message",
      },
      payload: {
        clientMessageId: "phase1-policy-client-message",
        text: canonicalMessage,
      },
    });
    policyAgentRunId = accepted.json<AcceptMessageResponse>().agentRunId;

    await setBudgetWritePolicy("DENY");
    try {
      const tick = await worker.worker.pollOnce();
      expect(tick.jobsCompleted).toBe(1);
      expect((await worker.worker.pollOnce()).jobsCompleted).toBe(1);
      const [runResponse, contactResponse, traceResponse, messagesResponse] =
        await Promise.all([
          application.http.inject({
            method: "GET",
            url: `/internal/agent-runs/${policyAgentRunId}`,
            headers: authorization,
          }),
          application.http.inject({
            method: "GET",
            url: `/internal/contacts/${contact}`,
            headers: authorization,
          }),
          application.http.inject({
            method: "GET",
            url: `/internal/agent-runs/${policyAgentRunId}/trace`,
            headers: authorization,
          }),
          application.http.inject({
            method: "GET",
            url: `/internal/conversations/${policyConversationId}/messages`,
            headers: authorization,
          }),
        ]);
      const policyRun = runResponse.json<AgentRunResponse>();
      expect(policyRun).toMatchObject({
        status: "COMPLETED",
        failureCode: null,
      });
      expect(policyRun.modelCalls).toBeGreaterThanOrEqual(2);
      expect(policyRun.toolCalls).toBeGreaterThanOrEqual(1);
      expect(
        traceResponse
          .json<AgentRunTraceResponse>()
          .toolExecutions.find(
            (execution) =>
              execution["tool_name"] === "crm.update_contact_fields@1",
          ),
      ).toMatchObject({
        status: "FAILED_FINAL",
        terminal_reason_code: "CRM_FIELD_POLICY_DENIED",
        attempt_count: 1,
      });
      expect(
        messagesResponse.json<ConversationMessagesResponse>().messages.at(-1)
          ?.text,
      ).not.toContain("updated your maximum budget");
      expect(
        contactResponse
          .json<ContactSummary>()
          .fields.find((field) => field.key === "budget_max")?.value,
      ).toEqual({ amount: 6_000_000, currency: "INR" });
    } finally {
      await setBudgetWritePolicy("ALLOW_EXPLICIT");
    }
  });

  it("extracts an explicit preferred channel through the audited CRM boundary", async () => {
    await resetCanonicalContact();
    const executed = await executeAdditionalTurn(
      "phase3-preferred-channel",
      "Please don't call me; use WhatsApp instead.",
    );
    expect(executed.run).toMatchObject({
      status: "COMPLETED",
      modelCalls: 1,
      toolCalls: 0,
    });
    expect(executed.trace.crmFieldCandidates).toEqual([
      expect.objectContaining({
        field_key: "preferred_channel",
        classification: "OBSERVED",
        confidence: 1,
        status: "APPLIED",
        decision_reason: "EXPLICIT_EVIDENCE_APPLIED",
      }),
    ]);
    expect(executed.trace.memoryCandidates).toEqual([]);
    expect(executed.trace.stateProcessingRuns[0]).toMatchObject({
      status: "COMPLETED",
      crm_candidate_count: 1,
      memory_candidate_count: 0,
      applied_count: 1,
    });

    const contactResponse = await application.http.inject({
      method: "GET",
      url: `/internal/contacts/${contact}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(
      contactResponse
        .json<ContactSummary>()
        .fields.find((field) => field.key === "preferred_channel"),
    ).toMatchObject({
      value: "WHATSAPP",
      classification: "OBSERVED",
      confidence: 1,
    });
  });

  it("traces vague budget language without creating false precision", async () => {
    await resetCanonicalContact();
    const executed = await executeAdditionalTurn(
      "phase3-vague-budget",
      "My budget is flexible.",
    );

    expect(executed.trace.crmChanges).toEqual([]);
    expect(executed.trace.crmFieldCandidates).toEqual([]);
    expect(executed.trace.memoryCandidates).toEqual([]);
    const stateRun = requireTraceRecord(
      executed.trace.stateProcessingRuns[0],
      "state processing run",
    );
    expect(stateRun).toMatchObject({
      status: "COMPLETED",
      applied_count: 0,
      rejected_count: 1,
    });
    const decisionTrace = requireTraceRecord(
      stateRun["decision_trace"],
      "state decision trace",
    );
    expect(decisionTrace["rejected"]).toEqual([
      expect.objectContaining({
        target: "CRM",
        key: "budget_max",
        reason: "FALSE_PRECISION_DENIED",
      }),
    ]);
    const originalPermissions = await replacePrincipalPermissions([
      "agent:trace",
      "conversation:read",
    ]);
    try {
      const restrictedResponse = await application.http.inject({
        method: "GET",
        url: `/internal/agent-runs/${executed.agentRunId}/trace`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      expect(restrictedResponse.statusCode).toBe(200);
      const restrictedTrace = restrictedResponse.json<AgentRunTraceResponse>();
      const restrictedStateRun = requireTraceRecord(
        restrictedTrace.stateProcessingRuns[0],
        "restricted vague-budget state run",
      );
      expect(restrictedStateRun).toMatchObject({
        crm_candidate_count: { redacted: true },
        memory_candidate_count: { redacted: true },
        applied_count: { redacted: true },
        rejected_count: { redacted: true },
        conflict_count: { redacted: true },
      });
      const restrictedDecisionTrace = requireTraceRecord(
        restrictedStateRun["decision_trace"],
        "restricted vague-budget decision trace",
      );
      expect(restrictedDecisionTrace).toMatchObject({
        crm: { redacted: true },
        memory: { redacted: true },
        rejected: [],
      });
      const serializedRestrictedState = JSON.stringify(restrictedStateRun);
      expect(serializedRestrictedState).not.toContain("budget_max");
      expect(serializedRestrictedState).not.toContain("FALSE_PRECISION_DENIED");
    } finally {
      await replacePrincipalPermissions(originalPermissions);
    }
    const contactResponse = await application.http.inject({
      method: "GET",
      url: `/internal/contacts/${contact}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(
      contactResponse
        .json<ContactSummary>()
        .fields.find((field) => field.key === "budget_max")?.value,
    ).toEqual({ amount: 6_000_000, currency: "INR" });
  });

  it("advances one conversation summary monotonically, removes corrected facts, and replays completed state", async () => {
    await resetCanonicalContact();
    const fixture = await createTrackedConversation(
      "phase3-incremental-summary",
    );
    try {
      const uncertainty = await executeConversationTurn(
        fixture,
        "phase3-summary-uncertainty",
        "My budget is flexible.",
      );
      const firstSummary = await readConversationSummary(
        fixture.conversationId,
      );
      expect(firstSummary).toEqual({
        summary:
          "Budget flexibility was mentioned without an exact maximum, so the numeric budget remained unchanged.",
        through_sequence: 2,
        version: 1,
        source_agent_run_id: uncertainty.agentRunId,
      });

      const preference = await executeConversationTurn(
        fixture,
        "phase3-summary-preference",
        "I prefer a home close to the metro.",
      );
      const secondSummary = await readConversationSummary(
        fixture.conversationId,
      );
      expect(secondSummary).toEqual({
        summary:
          "Budget flexibility was mentioned without an exact maximum, so the numeric budget remained unchanged. Prefers a home close to the metro.",
        through_sequence: 4,
        version: 2,
        source_agent_run_id: preference.agentRunId,
      });

      const correction = await executeConversationTurn(
        fixture,
        "phase3-summary-correction",
        "I no longer want to be near the metro; I prefer a quiet area away from it.",
      );
      const correctedSummary = await readConversationSummary(
        fixture.conversationId,
      );
      expect(correctedSummary).toEqual({
        summary:
          "Budget flexibility was mentioned without an exact maximum, so the numeric budget remained unchanged. Prefers a quiet area away from the metro.",
        through_sequence: 6,
        version: 3,
        source_agent_run_id: correction.agentRunId,
      });
      expect(correctedSummary.summary).not.toContain(
        "Prefers a home close to the metro.",
      );
      const correctionStateRun = requireTraceRecord(
        correction.trace.stateProcessingRuns[0],
        "summary correction state run",
      );
      expect(
        requireTraceRecord(
          correctionStateRun["decision_trace"],
          "summary correction decision trace",
        )["summary"],
      ).toEqual({ outcome: "UPDATED", throughSequence: 6, version: 3 });

      const jobBeforeReplay = await requeueCompletedPostTurnJob(
        correction.agentRunId,
      );
      const replayTick = await worker.worker.pollOnce();
      expect(replayTick.jobsCompleted).toBe(1);
      const [jobAfterReplay, summaryAfterReplay, replayCardinality] =
        await Promise.all([
          readPostTurnJobState(correction.agentRunId),
          readConversationSummary(fixture.conversationId),
          readPhaseThreeReplayCardinality(correction.agentRunId),
        ]);
      expect(jobAfterReplay).toMatchObject({
        status: "SUCCEEDED",
        attempt_count: jobBeforeReplay.attempt_count + 1,
      });
      expect(jobAfterReplay.result).toMatchObject({
        agentRunId: correction.agentRunId,
        replayed: true,
      });
      expect(summaryAfterReplay).toEqual(correctedSummary);
      expect(replayCardinality).toEqual({
        state_processing_run_count: 1,
        memory_candidate_count: 1,
      });
    } finally {
      await removeTrackedConversationFixture(fixture);
    }
  });

  it("creates, reinforces, and supersedes relationship memory with evidence lineage", async () => {
    await resetCanonicalContact();
    const created = await executeAdditionalTurn(
      "phase3-memory-created",
      "I prefer a home close to the metro.",
    );
    const reinforced = await executeAdditionalTurn(
      "phase3-memory-reinforced",
      "I prefer a home close to the metro.",
    );
    const superseded = await executeAdditionalTurn(
      "phase3-memory-superseded",
      "I no longer want to be near the metro; I prefer a quiet area away from it.",
    );

    const transitSemanticKeyHash =
      created.trace.memoryCandidates[0]?.["semantic_key_hash"];
    expect(transitSemanticKeyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(created.trace.memoryCandidates[0]).toMatchObject({
      semantic_key_hash: transitSemanticKeyHash,
      status: "ACCEPTED",
      decision_reason: "CREATED",
    });
    expect(reinforced.trace.memoryCandidates[0]).toMatchObject({
      semantic_key_hash: transitSemanticKeyHash,
      status: "ACCEPTED",
      decision_reason: "REINFORCED",
    });
    expect(superseded.trace.memoryCandidates[0]).toMatchObject({
      semantic_key_hash: transitSemanticKeyHash,
      status: "ACCEPTED",
      decision_reason: "SUPERSEDED",
    });
    for (const trace of [created.trace, reinforced.trace, superseded.trace]) {
      expect(trace.memoryCandidates[0]).not.toHaveProperty("semantic_key");
    }

    const memories = await readTransitMemoryState();
    expect(memories).toHaveLength(2);
    expect(memories.find((memory) => memory.status === "ACTIVE")).toMatchObject(
      {
        content: "Prefers a quiet area away from the metro.",
        reinforcement_count: 0,
        evidence_count: 1,
      },
    );
    expect(
      memories.find((memory) => memory.status === "SUPERSEDED"),
    ).toMatchObject({
      content: "Prefers a home close to the metro.",
      reinforcement_count: 1,
      evidence_count: 2,
    });
  });

  it("creates one durable Phase 4 CRM task with content-safe execution traces", async () => {
    const taskTitle = "Follow up with customer";
    const outcome = await executeAdditionalTurn(
      "phase4-create-follow-up-task",
      "Create a follow-up task.",
    );

    expect(outcome.run).toMatchObject({
      status: "COMPLETED",
      modelCalls: 2,
      toolCalls: 1,
      totalSteps: 3,
      failureCode: null,
    });

    const messagesResponse = await application.http.inject({
      method: "GET",
      url: `/internal/conversations/${outcome.conversationId}/messages`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(messagesResponse.statusCode).toBe(200);
    const messages =
      messagesResponse.json<ConversationMessagesResponse>().messages;
    expect(messages.at(-1)).toMatchObject({
      direction: "OUTBOUND",
      authorType: "AGENT",
      agentRunId: outcome.agentRunId,
    });
    expect(messages.at(-1)?.text).toContain(
      `created the internal task “${taskTitle}”`,
    );
    expect(messages.at(-1)?.text).toContain(
      "haven’t scheduled an appointment or reminder",
    );

    const state = await readPhaseFourTaskActionState(outcome.agentRunId);
    expect(state.action).toMatchObject({
      task_count: 1,
      task_change_count: 1,
      tool_execution_count: 1,
      title: taskTitle,
      task_status: "OPEN",
      due_at: null,
      assignee_type: "UNASSIGNED",
      source_agent_run_id: outcome.agentRunId,
      tool_name: "crm.create_task@1",
      tool_status: "SUCCEEDED",
      risk_level: "LOW_RISK_WRITE",
      side_effect_class: "INTERNAL_WRITE",
      max_result_bytes: 8_192,
      attempt_count: 1,
      replay_count: 0,
    });
    expect(state.action.result).toMatchObject({
      taskId: state.action.task_id,
      contactId: contact,
      title: taskTitle,
      status: "OPEN",
      dueAt: null,
      version: 1,
      replayed: false,
    });
    expect(state.action.change_entity_id).toBe(state.action.task_id);
    expect(state.action.change_tool_execution_id).toBe(
      state.action.tool_execution_id,
    );
    expect(state.action.result_hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(state.events).toHaveLength(5);
    expect(state.events.map((event) => event.event_type)).toEqual([
      "DECISION",
      "RESERVATION",
      "ATTEMPT",
      "ATTEMPT",
      "COMPLETION",
    ]);
    expect(
      state.events.filter((event) => event.event_type === "ATTEMPT"),
    ).toEqual([
      expect.objectContaining({ attempt_number: 1 }),
      expect.objectContaining({ attempt_number: 1 }),
    ]);
    expect(JSON.stringify(state.events)).not.toContain(taskTitle);

    const taskExecution = outcome.trace.toolExecutions.find(
      (execution) => execution["tool_name"] === "crm.create_task@1",
    );
    expect(taskExecution).toMatchObject({
      tool_registry_version: 2,
      authorization_policy_version: 1,
      risk_level: "LOW_RISK_WRITE",
      side_effect_class: "INTERNAL_WRITE",
      authorization_decision: "EXECUTE",
      validation_status: "PASSED",
      status: "SUCCEEDED",
      max_result_bytes: 8_192,
      attempt_count: 1,
      replay_count: 0,
      handler_name: "crm.create-task",
      result_summary: {
        taskId: state.action.task_id,
        contactId: contact,
        status: "OPEN",
        version: 1,
        replayed: false,
      },
    });
    expect(taskExecution).not.toHaveProperty("result_summary.title");
    expect(outcome.trace.toolExecutionEvents).toHaveLength(5);
    expect(
      outcome.trace.toolExecutionEvents.map((event) => event["event_type"]),
    ).toEqual(["DECISION", "RESERVATION", "ATTEMPT", "ATTEMPT", "COMPLETION"]);
    expect(
      JSON.stringify({
        executions: outcome.trace.toolExecutions,
        events: outcome.trace.toolExecutionEvents,
      }),
    ).not.toContain(taskTitle);

    await assertPhaseFourTenantIsolationAndAppendOnlyEvents({
      agentRunId: outcome.agentRunId,
      taskId: state.action.task_id,
      toolExecutionEventId: state.events[0]!.tool_execution_event_id,
    });

    const foreignTrace = await application.http.inject({
      method: "GET",
      url: `/internal/agent-runs/${outcome.agentRunId}/trace`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(foreignTrace.statusCode).toBe(404);
    expect(foreignTrace.body).not.toContain(outcome.agentRunId);
  });

  it("persists every physical model attempt and bounds transient retries", async () => {
    let adapterInvocationCount = 0;
    const retryWorker = await createWorker(config, {
      runContinuously: false,
      workerId: "phase8-model-retry-worker",
      llmAdapterFactory: (deterministicResponse) => ({
        invoke: async () => {
          adapterInvocationCount += 1;
          if (adapterInvocationCount === 1) {
            throw new LlmProviderFailure({
              code: "UNAVAILABLE",
              retryable: true,
              safeMessage: "The model provider is unavailable",
            });
          }
          return structuredClone(deterministicResponse);
        },
      }),
    });
    try {
      const fixture = await createTrackedConversation("phase8-model-retry");
      const outcome = await executeConversationTurn(
        fixture,
        "phase8-model-retry",
        "Hello",
        retryWorker,
      );
      expect(adapterInvocationCount).toBe(2);
      expect(outcome.run).toMatchObject({
        status: "COMPLETED",
        modelCalls: 1,
        toolCalls: 0,
        totalSteps: 1,
        failureCode: null,
      });
      expect(outcome.trace.modelInvocations).toEqual([
        expect.objectContaining({
          invocation_number: 1,
          logical_invocation_number: 1,
          attempt_number: 1,
          status: "FAILED",
          output_type: "ERROR",
          provider_invocation_id_hash: null,
          error: { code: "UNAVAILABLE", retryable: true },
        }),
        expect.objectContaining({
          invocation_number: 2,
          logical_invocation_number: 1,
          attempt_number: 2,
          status: "SUCCEEDED",
          output_type: "FINAL_RESPONSE",
          error: null,
        }),
      ]);
      expect(
        outcome.trace.modelInvocations[1]?.["provider_invocation_id_hash"],
      ).toMatch(/^[0-9a-f]{64}$/u);
      expect(
        outcome.trace.events.some(
          (event) => event["event_type"] === "MODEL_PROVIDER_RETRY_SCHEDULED",
        ),
      ).toBe(true);
      expect(await readModelAttemptCounters(outcome.agentRunId)).toEqual({
        provider_retry_count: 1,
        invalid_output_repair_count: 0,
      });
    } finally {
      await retryWorker.close();
    }
  });

  it("persists invalid output and repairs it under the admitted run limit", async () => {
    const capturedRequests: Array<{
      readonly messages: readonly {
        readonly role: string;
        readonly content: string;
        readonly reference?: string;
      }[];
    }> = [];
    let adapterInvocationCount = 0;
    const repairWorker = await createWorker(config, {
      runContinuously: false,
      workerId: "phase8-model-repair-worker",
      llmAdapterFactory: (deterministicResponse) => ({
        invoke: async (request) => {
          capturedRequests.push(structuredClone(request));
          adapterInvocationCount += 1;
          if (adapterInvocationCount === 1) {
            return {
              ...structuredClone(deterministicResponse),
              providerInvocationId: "scripted-invalid-output-1",
              output: {
                type: "INVALID",
                errors: ["output contract mismatch"],
              },
            };
          }
          return structuredClone(deterministicResponse);
        },
      }),
    });
    try {
      const fixture = await createTrackedConversation("phase8-model-repair");
      const outcome = await executeConversationTurn(
        fixture,
        "phase8-model-repair",
        "Hello again",
        repairWorker,
      );
      expect(adapterInvocationCount).toBe(2);
      expect(outcome.run).toMatchObject({
        status: "COMPLETED",
        modelCalls: 1,
        toolCalls: 0,
        totalSteps: 1,
        failureCode: null,
      });
      expect(capturedRequests[0]?.messages).toHaveLength(1);
      expect(capturedRequests[1]?.messages).toHaveLength(2);
      expect(capturedRequests[1]?.messages[1]).toEqual({
        role: "SYSTEM",
        content:
          "The previous output failed the response contract. Return exactly one valid final response, refusal, escalation, or non-empty tool-call list.",
        reference: "repair-1",
      });
      expect(outcome.trace.modelInvocations).toEqual([
        expect.objectContaining({
          invocation_number: 1,
          logical_invocation_number: 1,
          attempt_number: 1,
          status: "FAILED",
          output_type: "INVALID",
          error: { code: "INVALID_RESPONSE", retryable: false },
        }),
        expect.objectContaining({
          invocation_number: 2,
          logical_invocation_number: 1,
          attempt_number: 2,
          status: "SUCCEEDED",
          output_type: "FINAL_RESPONSE",
          error: null,
        }),
      ]);
      expect(outcome.trace.modelInvocations[0]?.["request_hash"]).not.toBe(
        outcome.trace.modelInvocations[1]?.["request_hash"],
      );
      expect(
        outcome.trace.events.some(
          (event) => event["event_type"] === "MODEL_OUTPUT_REPAIR_SCHEDULED",
        ),
      ).toBe(true);
      expect(await readModelAttemptCounters(outcome.agentRunId)).toEqual({
        provider_retry_count: 0,
        invalid_output_repair_count: 1,
      });
    } finally {
      await repairWorker.close();
    }
  });

  it("stops after the admitted provider-retry and output-repair budgets", async () => {
    for (const testCase of [
      {
        key: "phase8-provider-retry-exhausted",
        kind: "PROVIDER" as const,
        failureCode: "LLM_PROVIDER_UNAVAILABLE",
        outputType: "ERROR",
        counters: {
          provider_retry_count: 1,
          invalid_output_repair_count: 0,
        },
      },
      {
        key: "phase8-output-repair-exhausted",
        kind: "INVALID" as const,
        failureCode: "AGENT_INVALID_MODEL_OUTPUT",
        outputType: "INVALID",
        counters: {
          provider_retry_count: 0,
          invalid_output_repair_count: 1,
        },
      },
    ]) {
      let adapterInvocationCount = 0;
      const exhaustedWorker = await createWorker(config, {
        runContinuously: false,
        workerId: `${testCase.key}-worker`,
        llmAdapterFactory: (deterministicResponse) => ({
          invoke: async () => {
            adapterInvocationCount += 1;
            if (testCase.kind === "PROVIDER") {
              throw new LlmProviderFailure({
                code: "UNAVAILABLE",
                retryable: true,
                safeMessage: "The model provider is unavailable",
              });
            }
            return {
              ...structuredClone(deterministicResponse),
              providerInvocationId: `scripted-invalid-exhausted-${adapterInvocationCount}`,
              output: {
                type: "INVALID",
                errors: ["output contract mismatch"],
              },
            };
          },
        }),
      });
      try {
        const fixture = await createTrackedConversation(testCase.key);
        const outcome = await executeConversationTurn(
          fixture,
          testCase.key,
          "Do not exceed the admitted attempt budget",
          exhaustedWorker,
          false,
        );
        expect(adapterInvocationCount).toBe(2);
        expect(outcome.run).toMatchObject({
          status: "FAILED",
          outputMessageId: null,
          failureCode: testCase.failureCode,
        });
        expect(outcome.trace.modelInvocations).toEqual([
          expect.objectContaining({
            invocation_number: 1,
            logical_invocation_number: 1,
            attempt_number: 1,
            status: "FAILED",
            output_type: testCase.outputType,
          }),
          expect.objectContaining({
            invocation_number: 2,
            logical_invocation_number: 1,
            attempt_number: 2,
            status: "FAILED",
            output_type: testCase.outputType,
          }),
        ]);
        expect(await readModelAttemptCounters(outcome.agentRunId)).toEqual(
          testCase.counters,
        );
      } finally {
        await exhaustedWorker.close();
      }
    }
  });

  it("fails an invalid model request once without retrying or repairing", async () => {
    let adapterInvocationCount = 0;
    const invalidRequestWorker = await createWorker(config, {
      runContinuously: false,
      workerId: "phase8-invalid-model-request-worker",
      llmAdapterFactory: () => ({
        invoke: async () => {
          adapterInvocationCount += 1;
          throw new LlmProviderFailure({
            code: "INVALID_REQUEST",
            retryable: false,
            safeMessage: "The model request was invalid",
          });
        },
      }),
    });
    try {
      const fixture = await createTrackedConversation(
        "phase8-invalid-model-request",
      );
      const outcome = await executeConversationTurn(
        fixture,
        "phase8-invalid-model-request",
        "Exercise the invalid request boundary",
        invalidRequestWorker,
        false,
      );
      expect(adapterInvocationCount).toBe(1);
      expect(outcome.run).toMatchObject({
        status: "FAILED",
        outputMessageId: null,
        failureCode: "AGENT_INVALID_MODEL_REQUEST",
      });
      expect(outcome.trace.modelInvocations).toEqual([
        expect.objectContaining({
          invocation_number: 1,
          logical_invocation_number: 1,
          attempt_number: 1,
          status: "FAILED",
          output_type: "ERROR",
          provider_invocation_id_hash: null,
          error: { code: "INVALID_REQUEST", retryable: false },
        }),
      ]);
      expect(await readModelAttemptCounters(outcome.agentRunId)).toEqual({
        provider_retry_count: 0,
        invalid_output_repair_count: 0,
      });
    } finally {
      await invalidRequestWorker.close();
    }
  });

  it("records a local provider-admission rejection without inventing a physical attempt", async () => {
    let adapterInvocationCount = 0;
    const governed = new GovernedLlmGateway(
      {
        invoke: () => {
          adapterInvocationCount += 1;
          return Promise.reject(new Error("inner adapter must not be reached"));
        },
      },
      {
        maxConcurrentInvocations: 1,
        rateLimitWindowMs: 60_000,
        maxRequestsPerWindow: 1,
        maxOutputTokensPerWindow: 1,
        circuitBreakerFailureThreshold: 1,
        circuitBreakerCooldownMs: 60_000,
      },
    );
    const quotaWorker = await createWorker(config, {
      runContinuously: false,
      workerId: "phase11-model-admission-rejection-worker",
      llmAdapterFactory: () => governed,
    });
    try {
      const fixture = await createTrackedConversation(
        "phase11-model-admission-rejection",
      );
      const outcome = await executeConversationTurn(
        fixture,
        "phase11-model-admission-rejection",
        "Exercise the local provider admission boundary",
        quotaWorker,
        false,
      );

      expect(adapterInvocationCount).toBe(0);
      expect(outcome.run).toMatchObject({
        status: "FAILED",
        outputMessageId: null,
        modelCalls: 0,
        toolCalls: 0,
        totalSteps: 0,
        failureCode: "LLM_PROVIDER_QUOTA_EXCEEDED",
      });
      expect(outcome.trace.modelInvocations).toEqual([]);
      expect(
        outcome.trace.events.find(
          (event) =>
            event["event_type"] === "MODEL_PROVIDER_ADMISSION_REJECTED",
        ),
      ).toMatchObject({
        from_status: "MODEL_RUNNING",
        to_status: "MODEL_RUNNING",
        payload: {
          logicalInvocationNumber: 1,
          failureCode: "QUOTA_EXCEEDED",
          providerAttempted: false,
          retryScheduled: false,
        },
      });
      expect(await readModelAttemptCounters(outcome.agentRunId)).toEqual({
        provider_retry_count: 0,
        invalid_output_repair_count: 0,
      });
    } finally {
      await quotaWorker.close();
    }
  });

  it("retains a physical attempt when an adapter asserts admission provenance after dispatch", async () => {
    let adapterInvocationCount = 0;
    const providerQuotaWorker = await createWorker(config, {
      runContinuously: false,
      workerId: "phase11-provider-quota-failure-worker",
      llmAdapterFactory: () => ({
        invoke: async () => {
          adapterInvocationCount += 1;
          throw new LlmAdmissionFailure(
            "QUOTA_EXCEEDED",
            "Private adapter quota detail",
          );
        },
      }),
    });
    try {
      const fixture = await createTrackedConversation(
        "phase11-provider-quota-failure",
      );
      const outcome = await executeConversationTurn(
        fixture,
        "phase11-provider-quota-failure",
        "Exercise post-dispatch quota classification",
        providerQuotaWorker,
        false,
      );

      expect(adapterInvocationCount).toBe(1);
      expect(outcome.run).toMatchObject({
        status: "FAILED",
        modelCalls: 0,
        totalSteps: 0,
        failureCode: "LLM_PROVIDER_QUOTA_EXCEEDED",
      });
      expect(outcome.trace.modelInvocations).toEqual([
        expect.objectContaining({
          invocation_number: 1,
          logical_invocation_number: 1,
          attempt_number: 1,
          status: "FAILED",
          output_type: "ERROR",
          error: { code: "QUOTA_EXCEEDED", retryable: false },
        }),
      ]);
      expect(
        outcome.trace.events.some(
          (event) =>
            event["event_type"] === "MODEL_PROVIDER_ADMISSION_REJECTED",
        ),
      ).toBe(false);
      expect(
        outcome.trace.events.find(
          (event) => event["event_type"] === "MODEL_ATTEMPT_FAILED",
        ),
      ).toMatchObject({
        payload: {
          physicalInvocationNumber: 1,
          logicalInvocationNumber: 1,
          attemptNumber: 1,
          failureCode: "QUOTA_EXCEEDED",
          retryScheduled: false,
        },
      });
    } finally {
      await providerQuotaWorker.close();
    }
  });

  it("records provider-specific preflight rejection without transport or a physical attempt", async () => {
    let transportInvocationCount = 0;
    const providerPreflightWorker = await createWorker(config, {
      runContinuously: false,
      workerId: "phase11-provider-preflight-worker",
      llmAdapterFactory: () =>
        new OpenAiResponsesProvider({
          apiKey: "test-openai-key-never-log",
          project: "project-phase11-test",
          region: "global",
          maxRawResponseBytes: 32_768,
          fetch: async () => {
            transportInvocationCount += 1;
            throw new Error("transport must not be invoked");
          },
        }),
    });
    try {
      const fixture = await createTrackedConversation(
        "phase11-provider-preflight",
      );
      const outcome = await executeConversationTurn(
        fixture,
        "phase11-provider-preflight",
        "Exercise provider-specific preflight",
        providerPreflightWorker,
        false,
      );

      expect(transportInvocationCount).toBe(0);
      expect(outcome.run).toMatchObject({
        status: "FAILED",
        outputMessageId: null,
        modelCalls: 0,
        toolCalls: 0,
        totalSteps: 0,
        failureCode: "AGENT_INVALID_MODEL_REQUEST",
      });
      expect(outcome.trace.modelInvocations).toEqual([]);
      expect(
        outcome.trace.events.find(
          (event) =>
            event["event_type"] === "MODEL_PROVIDER_ADMISSION_REJECTED",
        ),
      ).toMatchObject({
        from_status: "MODEL_RUNNING",
        to_status: "MODEL_RUNNING",
        payload: {
          logicalInvocationNumber: 1,
          failureCode: "INVALID_REQUEST",
          providerAttempted: false,
          retryScheduled: false,
        },
      });
    } finally {
      await providerPreflightWorker.close();
    }
  });

  it("records a pre-dispatch worker drain without a physical model attempt", async () => {
    const controller = new AbortController();
    let adapterFactoryCalls = 0;
    let adapterInvocationCount = 0;
    const preDispatchDrainWorker = await createWorker(config, {
      runContinuously: false,
      workerId: "phase11-pre-dispatch-drain-worker",
      llmAdapterFactory: (deterministicResponse) => {
        adapterFactoryCalls += 1;
        controller.abort(new Error("private worker drain reason"));
        return {
          invoke: async () => {
            adapterInvocationCount += 1;
            return deterministicResponse;
          },
        };
      },
    });
    let running = Promise.resolve();
    try {
      const fixture = await createTrackedConversation(
        "phase11-pre-dispatch-drain",
      );
      const agentRunId = await acceptTrackedMessage(
        fixture,
        "phase11-pre-dispatch-drain",
        "Cancel before provider dispatch",
      );
      running = preDispatchDrainWorker.worker.run(controller.signal);
      await running;

      expect(adapterFactoryCalls).toBe(1);
      expect(adapterInvocationCount).toBe(0);
      const outcome = await readTurnOutcome(
        fixture.conversationId,
        agentRunId,
        { authorization: `Bearer ${tokenA}` },
      );
      expect(outcome.run).toMatchObject({
        status: "FAILED",
        outputMessageId: null,
        modelCalls: 0,
        toolCalls: 0,
        totalSteps: 0,
        failureCode: "AGENT_WORKER_DRAINED",
      });
      expect(outcome.trace.modelInvocations).toEqual([]);
      expect(
        outcome.trace.events.find(
          (event) =>
            event["event_type"] === "MODEL_PROVIDER_ADMISSION_REJECTED",
        ),
      ).toMatchObject({
        from_status: "MODEL_RUNNING",
        to_status: "MODEL_RUNNING",
        payload: {
          logicalInvocationNumber: 1,
          failureCode: "TIMEOUT",
          providerAttempted: false,
          retryScheduled: false,
        },
      });
      expect(await readModelAttemptCounters(agentRunId)).toEqual({
        provider_retry_count: 0,
        invalid_output_repair_count: 0,
      });
    } finally {
      controller.abort();
      await running;
      await preDispatchDrainWorker.close();
    }
  });

  it("forwards worker drain cancellation into an active model attempt", async () => {
    let receivedSignal: AbortSignal | undefined;
    let markAdapterStarted!: () => void;
    const adapterStarted = new Promise<void>((resolve) => {
      markAdapterStarted = resolve;
    });
    const drainWorker = await createWorker(config, {
      runContinuously: false,
      workerId: "phase8-model-drain-worker",
      llmAdapterFactory: () => ({
        invoke: async (_request, options) => {
          receivedSignal = options?.signal;
          markAdapterStarted();
          return new Promise(() => undefined);
        },
      }),
    });
    const controller = new AbortController();
    let running = Promise.resolve();
    try {
      const fixture = await createTrackedConversation("phase8-model-drain");
      const agentRunId = await acceptTrackedMessage(
        fixture,
        "phase8-model-drain",
        "Wait for the worker drain signal",
      );
      running = drainWorker.worker.run(controller.signal);
      await adapterStarted;
      expect(receivedSignal?.aborted).toBe(false);
      controller.abort(new Error("private worker drain reason"));
      await running;
      expect(receivedSignal?.aborted).toBe(true);

      const outcome = await readTurnOutcome(
        fixture.conversationId,
        agentRunId,
        { authorization: `Bearer ${tokenA}` },
      );
      expect(outcome.run).toMatchObject({
        status: "FAILED",
        outputMessageId: null,
        failureCode: "AGENT_WORKER_DRAINED",
      });
      expect(outcome.trace.modelInvocations).toEqual([
        expect.objectContaining({
          invocation_number: 1,
          logical_invocation_number: 1,
          attempt_number: 1,
          status: "TIMED_OUT",
          output_type: "ERROR",
          error: { code: "TIMEOUT", retryable: true },
        }),
      ]);
      expect(await readModelAttemptCounters(agentRunId)).toEqual({
        provider_retry_count: 0,
        invalid_output_repair_count: 0,
      });
    } finally {
      controller.abort();
      await running;
      await drainWorker.close();
    }
  });

  it("terminalizes a response that completes after the admitted run duration", async () => {
    const maxRunDurationMs = 1_000;
    let adapterInvocationCount = 0;
    const deadlineWorker = await createWorker(
      loadTestConfig({
        LLM_INVOCATION_TIMEOUT_MS: "5000",
        LLM_LEASE_SAFETY_MARGIN_MS: "50",
      }),
      {
        runContinuously: false,
        workerId: "phase8-post-call-duration-worker",
        llmAdapterFactory: (deterministicResponse) => ({
          invoke: async () => {
            adapterInvocationCount += 1;
            Atomics.wait(
              new Int32Array(new SharedArrayBuffer(4)),
              0,
              0,
              maxRunDurationMs + 100,
            );
            return structuredClone(deterministicResponse);
          },
        }),
      },
    );
    try {
      const fixture = await createTrackedConversation(
        "phase8-post-call-duration",
      );
      const agentRunId = await acceptTrackedMessage(
        fixture,
        "phase8-post-call-duration",
        "Complete only within the admitted duration",
      );
      await setRunMaxDuration(agentRunId, maxRunDurationMs);
      expect((await deadlineWorker.worker.pollOnce()).jobsCompleted).toBe(1);
      expect(adapterInvocationCount).toBe(1);

      const outcome = await readTurnOutcome(
        fixture.conversationId,
        agentRunId,
        { authorization: `Bearer ${tokenA}` },
      );
      expect(outcome.run).toMatchObject({
        status: "LIMIT_REACHED",
        outputMessageId: null,
        modelCalls: 1,
        toolCalls: 0,
        totalSteps: 1,
        failureCode: null,
      });
      expect(outcome.trace.modelInvocations).toEqual([
        expect.objectContaining({
          invocation_number: 1,
          logical_invocation_number: 1,
          attempt_number: 1,
          status: "SUCCEEDED",
          output_type: "FINAL_RESPONSE",
        }),
      ]);
      expect(outcome.trace.events.at(-1)).toMatchObject({
        event_type: "RUN_LIMIT_REACHED",
        from_status: "MODEL_RUNNING",
        to_status: "LIMIT_REACHED",
        payload: { reasonCode: "MAX_RUN_DURATION_REACHED" },
      });
    } finally {
      await deadlineWorker.close();
    }
  });

  it("rechecks the run deadline after persisting tool calls and before tool execution", async () => {
    const maxRunDurationMs = 1_000;
    let markAdapterStarted!: () => void;
    let releaseAdapterResponse!: () => void;
    let markAdapterReturned!: () => void;
    const adapterStarted = new Promise<void>((resolve) => {
      markAdapterStarted = resolve;
    });
    const adapterResponseReleased = new Promise<void>((resolve) => {
      releaseAdapterResponse = resolve;
    });
    const adapterReturned = new Promise<void>((resolve) => {
      markAdapterReturned = resolve;
    });
    const deadlineWorker = await createWorker(
      loadTestConfig({
        LLM_INVOCATION_TIMEOUT_MS: "5000",
        LLM_LEASE_SAFETY_MARGIN_MS: "50",
      }),
      {
        runContinuously: false,
        workerId: "phase8-pre-tool-deadline-worker",
        llmAdapterFactory: (deterministicResponse) => ({
          invoke: async () => {
            markAdapterStarted();
            await adapterResponseReleased;
            markAdapterReturned();
            return {
              ...structuredClone(deterministicResponse),
              providerInvocationId: "scripted-pre-tool-deadline-1",
              output: {
                type: "TOOL_CALLS",
                calls: [
                  {
                    id: "phase8-pre-tool-deadline-call",
                    name: "viewing.check_availability@1",
                    arguments: {
                      propertyReference: "WT-102",
                      day: "SUNDAY",
                    },
                  },
                ],
              },
            };
          },
        }),
      },
    );
    const lockClient = new pg.Client({
      connectionString: config.database.migrationUrl!,
    });
    let transactionOpen = false;
    let pollPromise: ReturnType<typeof deadlineWorker.worker.pollOnce> | null =
      null;
    try {
      const fixture = await createTrackedConversation(
        "phase8-pre-tool-deadline",
      );
      const agentRunId = await acceptTrackedMessage(
        fixture,
        "phase8-pre-tool-deadline",
        "Can we view WT-102 this Sunday?",
      );
      await setRunMaxDuration(agentRunId, maxRunDurationMs);
      pollPromise = deadlineWorker.worker.pollOnce();
      await adapterStarted;

      await lockClient.connect();
      await lockClient.query("BEGIN");
      transactionOpen = true;
      await lockClient.query("SET LOCAL ROLE durbash_owner");
      await lockClient.query(
        `SELECT agent_run_id
           FROM agent_runtime.agent_runs
          WHERE workspace_id = $1::uuid
            AND agent_run_id = $2::uuid
          FOR UPDATE`,
        [workspaceA, agentRunId],
      );
      releaseAdapterResponse();
      await adapterReturned;
      await new Promise((resolve) =>
        setTimeout(resolve, maxRunDurationMs + 100),
      );
      await lockClient.query("COMMIT");
      transactionOpen = false;

      expect((await pollPromise).jobsCompleted).toBe(1);
      const outcome = await readTurnOutcome(
        fixture.conversationId,
        agentRunId,
        { authorization: `Bearer ${tokenA}` },
      );
      expect(outcome.run).toMatchObject({
        status: "LIMIT_REACHED",
        outputMessageId: null,
        modelCalls: 1,
        toolCalls: 0,
        totalSteps: 1,
        failureCode: null,
      });
      expect(outcome.trace.modelInvocations).toEqual([
        expect.objectContaining({
          invocation_number: 1,
          logical_invocation_number: 1,
          attempt_number: 1,
          status: "SUCCEEDED",
          output_type: "TOOL_CALLS",
          tool_call_count: 1,
        }),
      ]);
      expect(outcome.trace.toolExecutions).toHaveLength(0);
      expect(outcome.trace.events.at(-1)).toMatchObject({
        event_type: "RUN_LIMIT_REACHED",
        from_status: "TOOL_REQUESTED",
        to_status: "LIMIT_REACHED",
        payload: { reasonCode: "MAX_RUN_DURATION_REACHED" },
      });
    } finally {
      releaseAdapterResponse();
      if (transactionOpen) await lockClient.query("ROLLBACK");
      await lockClient.end().catch(() => undefined);
      await pollPromise?.catch(() => undefined);
      await deadlineWorker.close();
    }
  });

  it("terminalizes configured model, tool, and total-step limits with durable evidence", async () => {
    let adapterInvocationCount = 0;
    const limitWorker = await createWorker(config, {
      runContinuously: false,
      workerId: "phase8-configured-limits-worker",
      llmAdapterFactory: (deterministicResponse) => ({
        invoke: async (request) => {
          adapterInvocationCount += 1;
          return {
            ...structuredClone(deterministicResponse),
            providerInvocationId: `scripted-limit-${adapterInvocationCount}`,
            output: {
              type: "TOOL_CALLS",
              calls: [
                {
                  id: `phase8-limit-${request.agentRunId}`,
                  name: "viewing.check_availability@1",
                  arguments: {
                    propertyReference: "WT-102",
                    day: "SUNDAY",
                  },
                },
              ],
            },
          };
        },
      }),
    });
    try {
      for (const testCase of [
        {
          key: "phase8-model-call-limit",
          limits: { maxModelCalls: 1 },
          reasonCode: "MAX_MODEL_CALLS_REACHED",
          fromStatus: "MODEL_RUNNING",
          modelCalls: 1,
          toolCalls: 1,
          totalSteps: 2,
          toolExecutions: 1,
        },
        {
          key: "phase8-tool-call-limit",
          limits: { maxToolCalls: 0 },
          reasonCode: "MAX_TOOL_CALLS_REACHED",
          fromStatus: "TOOL_REQUESTED",
          modelCalls: 1,
          toolCalls: 0,
          totalSteps: 1,
          toolExecutions: 0,
        },
        {
          key: "phase8-total-step-limit",
          limits: { maxTotalSteps: 1 },
          reasonCode: "MAX_TOTAL_STEPS_REACHED",
          fromStatus: "TOOL_REQUESTED",
          modelCalls: 1,
          toolCalls: 0,
          totalSteps: 1,
          toolExecutions: 0,
        },
      ] as const) {
        const fixture = await createTrackedConversation(testCase.key);
        const agentRunId = await acceptTrackedMessage(
          fixture,
          testCase.key,
          "Can we view WT-102 this Sunday?",
        );
        await setRunLimits(agentRunId, testCase.limits);

        expect((await limitWorker.worker.pollOnce()).jobsCompleted).toBe(1);
        const outcome = await readTurnOutcome(
          fixture.conversationId,
          agentRunId,
          { authorization: `Bearer ${tokenA}` },
        );
        expect(outcome.run).toMatchObject({
          status: "LIMIT_REACHED",
          outputMessageId: null,
          modelCalls: testCase.modelCalls,
          toolCalls: testCase.toolCalls,
          totalSteps: testCase.totalSteps,
          failureCode: null,
        });
        expect(outcome.trace.modelInvocations).toHaveLength(1);
        expect(outcome.trace.toolExecutions).toHaveLength(
          testCase.toolExecutions,
        );
        expect(outcome.trace.events.at(-1)).toMatchObject({
          event_type: "RUN_LIMIT_REACHED",
          from_status: testCase.fromStatus,
          to_status: "LIMIT_REACHED",
          payload: { reasonCode: testCase.reasonCode },
        });
      }
      expect(adapterInvocationCount).toBe(3);
    } finally {
      await limitWorker.close();
    }
  });

  it("does not admit a provider retry after its database-clock deadline", async () => {
    const maxRunDurationMs = 1_000;
    let markAdapterStarted!: () => void;
    let releaseAdapterFailure!: () => void;
    const adapterStarted = new Promise<void>((resolve) => {
      markAdapterStarted = resolve;
    });
    const adapterFailureReleased = new Promise<void>((resolve) => {
      releaseAdapterFailure = resolve;
    });
    const deadlineWorker = await createWorker(
      loadTestConfig({
        LLM_INVOCATION_TIMEOUT_MS: "5000",
        LLM_LEASE_SAFETY_MARGIN_MS: "50",
        LLM_RETRY_BACKOFF_MS: "100",
      }),
      {
        runContinuously: false,
        workerId: "phase8-retry-admission-deadline-worker",
        llmAdapterFactory: () => ({
          invoke: async () => {
            markAdapterStarted();
            await adapterFailureReleased;
            throw new LlmProviderFailure({
              code: "UNAVAILABLE",
              retryable: true,
              safeMessage: "The model provider is unavailable",
            });
          },
        }),
      },
    );
    const lockClient = new pg.Client({
      connectionString: config.database.migrationUrl!,
    });
    let transactionOpen = false;
    let pollPromise: ReturnType<typeof deadlineWorker.worker.pollOnce> | null =
      null;
    try {
      const fixture = await createTrackedConversation(
        "phase8-retry-admission-deadline",
      );
      const agentRunId = await acceptTrackedMessage(
        fixture,
        "phase8-retry-admission-deadline",
        "Do not retry beyond the admitted duration",
      );
      await setRunMaxDuration(agentRunId, maxRunDurationMs);
      pollPromise = deadlineWorker.worker.pollOnce();
      await adapterStarted;

      await lockClient.connect();
      await lockClient.query("BEGIN");
      transactionOpen = true;
      await lockClient.query("SET LOCAL ROLE durbash_owner");
      await lockClient.query(
        `SELECT agent_run_id
           FROM agent_runtime.agent_runs
          WHERE workspace_id = $1::uuid
            AND agent_run_id = $2::uuid
          FOR UPDATE`,
        [workspaceA, agentRunId],
      );
      releaseAdapterFailure();
      await new Promise((resolve) =>
        setTimeout(resolve, maxRunDurationMs + 100),
      );
      await lockClient.query("COMMIT");
      transactionOpen = false;

      expect((await pollPromise).jobsCompleted).toBe(1);
      const outcome = await readTurnOutcome(
        fixture.conversationId,
        agentRunId,
        { authorization: `Bearer ${tokenA}` },
      );
      expect(outcome.run).toMatchObject({
        status: "FAILED",
        outputMessageId: null,
        modelCalls: 0,
        toolCalls: 0,
        totalSteps: 0,
        failureCode: "LLM_PROVIDER_UNAVAILABLE",
      });
      expect(outcome.trace.modelInvocations).toEqual([
        expect.objectContaining({
          invocation_number: 1,
          logical_invocation_number: 1,
          attempt_number: 1,
          status: "FAILED",
          output_type: "ERROR",
          error: { code: "UNAVAILABLE", retryable: true },
        }),
      ]);
      expect(
        outcome.trace.events.find(
          (event) => event["event_type"] === "MODEL_ATTEMPT_FAILED",
        ),
      ).toMatchObject({
        from_status: "MODEL_RUNNING",
        to_status: "MODEL_RUNNING",
        payload: {
          failureCode: "UNAVAILABLE",
          retryScheduled: false,
        },
      });
      expect(
        outcome.trace.events.some(
          (event) => event["event_type"] === "MODEL_PROVIDER_RETRY_SCHEDULED",
        ),
      ).toBe(false);
      expect(await readModelAttemptCounters(agentRunId)).toEqual({
        provider_retry_count: 0,
        invalid_output_repair_count: 0,
      });
    } finally {
      releaseAdapterFailure();
      if (transactionOpen) await lockClient.query("ROLLBACK");
      await lockClient.end().catch(() => undefined);
      await pollPromise?.catch(() => undefined);
      await deadlineWorker.close();
    }
  });

  it("handles refusal and escalation as explicit model outcomes", async () => {
    const refusalWorker = await createWorker(config, {
      runContinuously: false,
      workerId: "phase8-model-refusal-worker",
      llmAdapterFactory: (deterministicResponse) => ({
        invoke: async () => ({
          ...structuredClone(deterministicResponse),
          providerInvocationId: "scripted-refusal-1",
          output: {
            type: "REFUSAL",
            reasonCode: "POLICY_REFUSAL",
            safeMessage: "I can’t help with that request.",
          },
        }),
      }),
    });
    try {
      const fixture = await createTrackedConversation("phase8-model-refusal");
      const outcome = await executeConversationTurn(
        fixture,
        "phase8-model-refusal",
        "Please refuse this request",
        refusalWorker,
      );
      expect(outcome.run).toMatchObject({
        status: "COMPLETED",
        modelCalls: 1,
        toolCalls: 0,
        totalSteps: 1,
        failureCode: null,
      });
      expect(outcome.trace.modelInvocations[0]).toMatchObject({
        status: "SUCCEEDED",
        output_type: "REFUSAL",
      });
      const messagesResponse = await application.http.inject({
        method: "GET",
        url: `/internal/conversations/${fixture.conversationId}/messages`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      expect(messagesResponse.statusCode).toBe(200);
      expect(
        messagesResponse.json<ConversationMessagesResponse>().messages.at(-1),
      ).toMatchObject({
        direction: "OUTBOUND",
        text: "I can’t help with that request.",
        agentRunId: outcome.agentRunId,
      });
    } finally {
      await refusalWorker.close();
    }

    const escalationWorker = await createWorker(config, {
      runContinuously: false,
      workerId: "phase8-model-escalation-worker",
      llmAdapterFactory: (deterministicResponse) => ({
        invoke: async () => ({
          ...structuredClone(deterministicResponse),
          providerInvocationId: "scripted-escalation-1",
          output: {
            type: "ESCALATION",
            reasonCode: "HUMAN_REVIEW_REQUIRED",
            safeMessage: "A human should review this request.",
          },
        }),
      }),
    });
    try {
      const fixture = await createTrackedConversation(
        "phase8-model-escalation",
      );
      const outcome = await executeConversationTurn(
        fixture,
        "phase8-model-escalation",
        "Please escalate this request",
        escalationWorker,
        false,
      );
      expect(outcome.run).toMatchObject({
        status: "ESCALATED",
        outputMessageId: null,
        modelCalls: 1,
        toolCalls: 0,
        totalSteps: 1,
        failureCode: null,
      });
      expect(outcome.trace.modelInvocations[0]).toMatchObject({
        status: "SUCCEEDED",
        output_type: "ESCALATION",
      });
      expect(outcome.trace.events.at(-1)).toMatchObject({
        event_type: "MODEL_REQUESTED_ESCALATION",
        from_status: "MODEL_RUNNING",
        to_status: "ESCALATED",
        payload: { reasonCode: "HUMAN_REVIEW_REQUIRED" },
      });
      const evidence = await readEscalationEvidence(outcome.agentRunId);
      expect(evidence).toEqual({
        audit_count: 1,
        outbox_count: 1,
        audit_reason_code: "HUMAN_REVIEW_REQUIRED",
        outbox_reason_code: "HUMAN_REVIEW_REQUIRED",
        ownership: "HUMAN",
        automation_mode: "OFF",
        conversation_status: "WAITING_INTERNAL",
      });
      const messagesResponse = await application.http.inject({
        method: "GET",
        url: `/internal/conversations/${fixture.conversationId}/messages`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      expect(messagesResponse.statusCode).toBe(200);
      expect(
        messagesResponse.json<ConversationMessagesResponse>().messages,
      ).toHaveLength(1);
      const autonomousReplay = await application.http.inject({
        method: "POST",
        url: `/internal/conversations/${fixture.conversationId}/messages`,
        headers: {
          authorization: `Bearer ${tokenA}`,
          "idempotency-key": "phase8-model-escalation-after-handoff",
        },
        payload: {
          clientMessageId: "phase8-model-escalation-after-handoff",
          text: "Continue autonomously",
        },
      });
      expect(autonomousReplay.statusCode).toBe(409);
      expect(autonomousReplay.json()).toMatchObject({
        error: { code: "CONVERSATION_AUTOMATION_DISABLED" },
      });
    } finally {
      await escalationWorker.close();
    }
  });

  it("rejects an equivalent tool call repeated under a new model call id", async () => {
    let adapterInvocationCount = 0;
    const repeatedToolWorker = await createWorker(config, {
      runContinuously: false,
      workerId: "phase8-repeated-tool-worker",
      llmAdapterFactory: (deterministicResponse) => ({
        invoke: async () => {
          adapterInvocationCount += 1;
          return {
            ...structuredClone(deterministicResponse),
            providerInvocationId: `scripted-repeated-tool-${adapterInvocationCount}`,
            output: {
              type: "TOOL_CALLS",
              calls: [
                {
                  id: `phase8-viewing-call-${adapterInvocationCount}`,
                  name: "viewing.check_availability@1",
                  arguments: {
                    propertyReference: "WT-102",
                    day: "SUNDAY",
                  },
                },
              ],
            },
          };
        },
      }),
    });
    try {
      const fixture = await createTrackedConversation(
        "phase8-repeated-equivalent-tool",
      );
      const outcome = await executeConversationTurn(
        fixture,
        "phase8-repeated-equivalent-tool",
        "Can we view WT-102 this Sunday?",
        repeatedToolWorker,
        false,
      );
      expect(adapterInvocationCount).toBe(2);
      expect(outcome.run).toMatchObject({
        status: "FAILED",
        outputMessageId: null,
        modelCalls: 2,
        toolCalls: 1,
        totalSteps: 3,
        failureCode: "REPEATED_EQUIVALENT_TOOL_CALL",
      });
      expect(outcome.trace.modelInvocations).toHaveLength(2);
      expect(outcome.trace.toolExecutions).toHaveLength(1);
      expect(outcome.trace.toolExecutions[0]).toMatchObject({
        tool_call_id: "phase8-viewing-call-1",
        tool_name: "viewing.check_availability@1",
      });
      expect(
        outcome.trace.events.some(
          (event) =>
            event["event_type"] === "RUN_FAILED" &&
            (event["payload"] as Record<string, unknown>)["failureCode"] ===
              "REPEATED_EQUIVALENT_TOOL_CALL",
        ),
      ).toBe(true);
    } finally {
      await repeatedToolWorker.close();
    }
  });

  it("repairs an exact tool-call id replay before a second execution", async () => {
    let adapterInvocationCount = 0;
    const exactReplayWorker = await createWorker(config, {
      runContinuously: false,
      workerId: "phase8-exact-tool-replay-worker",
      llmAdapterFactory: (deterministicResponse) => ({
        invoke: async () => {
          adapterInvocationCount += 1;
          if (adapterInvocationCount > 2) {
            return structuredClone(deterministicResponse);
          }
          return {
            ...structuredClone(deterministicResponse),
            providerInvocationId: `scripted-exact-tool-replay-${adapterInvocationCount}`,
            output: {
              type: "TOOL_CALLS",
              calls: [
                {
                  id: "phase8-exact-viewing-call",
                  name: "viewing.check_availability@1",
                  arguments: {
                    propertyReference: "WT-102",
                    day: "SUNDAY",
                  },
                },
              ],
            },
          };
        },
      }),
    });
    try {
      const fixture = await createTrackedConversation(
        "phase8-exact-tool-replay",
      );
      const outcome = await executeConversationTurn(
        fixture,
        "phase8-exact-tool-replay",
        "Can we view WT-102 this Sunday?",
        exactReplayWorker,
      );
      expect(adapterInvocationCount).toBe(3);
      expect(outcome.run).toMatchObject({
        status: "COMPLETED",
        modelCalls: 2,
        toolCalls: 1,
        totalSteps: 3,
        failureCode: null,
      });
      expect(outcome.trace.modelInvocations).toEqual([
        expect.objectContaining({
          invocation_number: 1,
          logical_invocation_number: 1,
          attempt_number: 1,
          status: "SUCCEEDED",
          output_type: "TOOL_CALLS",
        }),
        expect.objectContaining({
          invocation_number: 2,
          logical_invocation_number: 2,
          attempt_number: 1,
          status: "FAILED",
          output_type: "INVALID",
          error: { code: "INVALID_RESPONSE", retryable: false },
        }),
        expect.objectContaining({
          invocation_number: 3,
          logical_invocation_number: 2,
          attempt_number: 2,
          status: "SUCCEEDED",
          output_type: "FINAL_RESPONSE",
        }),
      ]);
      expect(outcome.trace.toolExecutions).toHaveLength(1);
      expect(outcome.trace.toolExecutions[0]).toMatchObject({
        tool_call_id: "phase8-exact-viewing-call",
        tool_name: "viewing.check_availability@1",
        replay_count: 0,
      });
      expect(await readModelAttemptCounters(outcome.agentRunId)).toEqual({
        provider_retry_count: 0,
        invalid_output_repair_count: 1,
      });
    } finally {
      await exactReplayWorker.close();
    }
  });
});

async function executeAdditionalTurn(
  key: string,
  text: string,
): Promise<{
  readonly conversationId: string;
  readonly agentRunId: string;
  readonly run: AgentRunResponse;
  readonly trace: AgentRunTraceResponse;
}> {
  const fixture = await createTrackedConversation(key);
  return executeConversationTurn(fixture, key, text);
}

async function createTrackedConversation(
  key: string,
): Promise<AdditionalTurnFixture> {
  const authorization = { authorization: `Bearer ${tokenA}` };
  const conversationResponse = await application.http.inject({
    method: "POST",
    url: "/internal/conversations",
    headers: {
      ...authorization,
      "idempotency-key": `${key}-conversation`,
    },
    payload: { contactId: contact, agentId: agentA },
  });
  expect(conversationResponse.statusCode).toBe(201);
  const conversationId =
    conversationResponse.json<CreateConversationResponse>().conversation
      .conversationId;
  const fixture: AdditionalTurnFixture = { conversationId, agentRunIds: [] };
  additionalTurnFixtures.push(fixture);
  return fixture;
}

async function executeConversationTurn(
  fixture: AdditionalTurnFixture,
  key: string,
  text: string,
  executionWorker: WorkerApplication = worker,
  expectPostTurn = true,
): Promise<{
  readonly conversationId: string;
  readonly agentRunId: string;
  readonly run: AgentRunResponse;
  readonly trace: AgentRunTraceResponse;
}> {
  const authorization = { authorization: `Bearer ${tokenA}` };
  const agentRunId = await acceptTrackedMessage(fixture, key, text);

  expect((await executionWorker.worker.pollOnce()).jobsCompleted).toBe(1);
  const postTurnTick = await executionWorker.worker.pollOnce();
  if (!expectPostTurn) {
    return readTurnOutcome(fixture.conversationId, agentRunId, authorization);
  }
  if (postTurnTick.jobsCompleted !== 1) {
    const client = new pg.Client({
      connectionString: config.database.migrationUrl!,
    });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE durbash_owner");
      const failed = await client.query<{
        status: string;
        job_type: string;
        attempt_count: number;
        last_error: string | null;
        run_status: string;
        failure_code: string | null;
        state_processing_status: string;
      }>(
        `SELECT job.status,
                job.job_type,
                job.attempt_count,
                job.last_error,
                run.status AS run_status,
                run.failure_code,
                run.state_processing_status
         FROM infra.jobs AS job
         JOIN agent_runtime.agent_runs AS run
           ON run.workspace_id = job.workspace_id
          AND run.agent_run_id = (job.payload ->> 'agentRunId')::uuid
         WHERE job.workspace_id = $1
           AND job.payload ->> 'agentRunId' = $2
         ORDER BY job.created_at DESC
         LIMIT 1`,
        [workspaceA, agentRunId],
      );
      throw new Error(
        `Post-turn job did not complete: ${JSON.stringify(failed.rows[0] ?? null)}`,
      );
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  }
  return readTurnOutcome(fixture.conversationId, agentRunId, authorization);
}

async function acceptTrackedMessage(
  fixture: AdditionalTurnFixture,
  key: string,
  text: string,
): Promise<string> {
  const authorization = { authorization: `Bearer ${tokenA}` };
  const accepted = await application.http.inject({
    method: "POST",
    url: `/internal/conversations/${fixture.conversationId}/messages`,
    headers: {
      ...authorization,
      "idempotency-key": `${key}-message`,
    },
    payload: { clientMessageId: `${key}-client-message`, text },
  });
  expect(accepted.statusCode).toBe(202);
  const agentRunId = accepted.json<AcceptMessageResponse>().agentRunId;
  fixture.agentRunIds.push(agentRunId);
  return agentRunId;
}

async function readTurnOutcome(
  conversationId: string,
  agentRunId: string,
  authorization: Readonly<Record<string, string>>,
): Promise<{
  readonly conversationId: string;
  readonly agentRunId: string;
  readonly run: AgentRunResponse;
  readonly trace: AgentRunTraceResponse;
}> {
  const [runResponse, traceResponse] = await Promise.all([
    application.http.inject({
      method: "GET",
      url: `/internal/agent-runs/${agentRunId}`,
      headers: authorization,
    }),
    application.http.inject({
      method: "GET",
      url: `/internal/agent-runs/${agentRunId}/trace`,
      headers: authorization,
    }),
  ]);
  expect(runResponse.statusCode).toBe(200);
  expect(traceResponse.statusCode).toBe(200);
  return {
    conversationId,
    agentRunId,
    run: runResponse.json<AgentRunResponse>(),
    trace: traceResponse.json<AgentRunTraceResponse>(),
  };
}

async function readModelAttemptCounters(agentRunId: string): Promise<{
  readonly provider_retry_count: number;
  readonly invalid_output_repair_count: number;
}> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const result = await client.query<{
      provider_retry_count: number;
      invalid_output_repair_count: number;
    }>(
      `SELECT provider_retry_count,
              invalid_output_repair_count
         FROM agent_runtime.agent_runs
        WHERE workspace_id = $1::uuid
          AND agent_run_id = $2::uuid`,
      [workspaceA, agentRunId],
    );
    await client.query("COMMIT");
    const row = result.rows[0];
    if (row === undefined) throw new Error("AgentRun counters were not found");
    return row;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function setRunMaxDuration(
  agentRunId: string,
  maxRunDurationMs: number,
): Promise<void> {
  await setRunLimits(agentRunId, { maxRunDurationMs });
}

async function setRunLimits(
  agentRunId: string,
  limits: Readonly<Record<string, number>>,
): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const updated = await client.query(
      `UPDATE agent_runtime.agent_runs
          SET limits = limits || $3::jsonb
        WHERE workspace_id = $1::uuid
          AND agent_run_id = $2::uuid`,
      [workspaceA, agentRunId, JSON.stringify(limits)],
    );
    expect(updated.rowCount).toBe(1);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function readEscalationEvidence(agentRunId: string): Promise<{
  readonly audit_count: number;
  readonly outbox_count: number;
  readonly audit_reason_code: string;
  readonly outbox_reason_code: string;
  readonly ownership: string;
  readonly automation_mode: string;
  readonly conversation_status: string;
}> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const result = await client.query<{
      audit_count: number;
      outbox_count: number;
      audit_reason_code: string;
      outbox_reason_code: string;
      ownership: string;
      automation_mode: string;
      conversation_status: string;
    }>(
      `SELECT
         (SELECT count(*)::integer
            FROM audit.audit_events
           WHERE workspace_id = $1::uuid
             AND action = 'agent.run.escalated'
             AND target_type = 'agent_run'
             AND target_id = $2) AS audit_count,
         (SELECT count(*)::integer
            FROM infra.outbox_events
           WHERE workspace_id = $1::uuid
             AND event_type = 'agent.run.escalated'
             AND aggregate_type = 'agent_run'
             AND aggregate_id = $2) AS outbox_count,
         (SELECT after_state ->> 'reasonCode'
            FROM audit.audit_events
           WHERE workspace_id = $1::uuid
             AND action = 'agent.run.escalated'
             AND target_id = $2
           LIMIT 1) AS audit_reason_code,
         (SELECT payload ->> 'reasonCode'
            FROM infra.outbox_events
           WHERE workspace_id = $1::uuid
             AND event_type = 'agent.run.escalated'
             AND aggregate_id = $2
           LIMIT 1) AS outbox_reason_code,
         conversation.ownership,
         conversation.automation_mode,
         conversation.status AS conversation_status
        FROM agent_runtime.agent_runs AS run
        JOIN conversation.conversations AS conversation
          ON conversation.workspace_id = run.workspace_id
         AND conversation.conversation_id = run.conversation_id
       WHERE run.workspace_id = $1::uuid
         AND run.agent_run_id = $2::uuid`,
      [workspaceA, agentRunId],
    );
    await client.query("COMMIT");
    const row = result.rows[0];
    if (row === undefined) {
      throw new Error("AgentRun escalation evidence was not found");
    }
    return row;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

interface PhaseFourTaskActionRow {
  readonly task_count: number;
  readonly task_change_count: number;
  readonly tool_execution_count: number;
  readonly task_id: string;
  readonly title: string;
  readonly task_status: string;
  readonly due_at: Date | null;
  readonly assignee_type: string;
  readonly source_agent_run_id: string;
  readonly tool_execution_id: string;
  readonly change_entity_id: string;
  readonly change_tool_execution_id: string;
  readonly tool_name: string;
  readonly tool_status: string;
  readonly risk_level: string;
  readonly side_effect_class: string;
  readonly max_result_bytes: number;
  readonly attempt_count: number;
  readonly replay_count: number;
  readonly result: Record<string, unknown>;
  readonly result_hash: string;
}

interface PhaseFourToolExecutionEventRow {
  readonly tool_execution_event_id: string;
  readonly event_type: string;
  readonly attempt_number: number | null;
  readonly reason_code: string | null;
  readonly detail: Record<string, unknown>;
}

async function readPhaseFourTaskActionState(agentRunId: string): Promise<{
  readonly action: PhaseFourTaskActionRow;
  readonly events: readonly PhaseFourToolExecutionEventRow[];
}> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const action = await client.query<PhaseFourTaskActionRow>(
      `SELECT
         (SELECT count(*)::integer
            FROM crm.tasks AS counted_task
           WHERE counted_task.workspace_id = task.workspace_id
             AND counted_task.source_agent_run_id = $2::uuid) AS task_count,
         (SELECT count(*)::integer
            FROM crm.crm_changes AS counted_change
           WHERE counted_change.workspace_id = task.workspace_id
             AND counted_change.source_agent_run_id = $2::uuid
             AND counted_change.entity_type = 'TASK') AS task_change_count,
         (SELECT count(*)::integer
            FROM tool_runtime.tool_executions AS counted_execution
           WHERE counted_execution.workspace_id = task.workspace_id
             AND counted_execution.agent_run_id = $2::uuid
             AND counted_execution.tool_name = 'crm.create_task@1')
           AS tool_execution_count,
         task.task_id::text,
         task.title,
         task.status AS task_status,
         task.due_at,
         task.assignee_type,
         task.source_agent_run_id::text,
         task.tool_execution_id::text,
         change.entity_id::text AS change_entity_id,
         change.tool_execution_id::text AS change_tool_execution_id,
         execution.tool_name,
         execution.status AS tool_status,
         execution.risk_level,
         execution.side_effect_class,
         execution.max_result_bytes,
         execution.attempt_count,
         execution.replay_count,
         execution.result,
         execution.result_hash
       FROM crm.tasks AS task
       JOIN tool_runtime.tool_executions AS execution
         ON execution.workspace_id = task.workspace_id
        AND execution.tool_execution_id = task.tool_execution_id
        AND execution.agent_run_id = task.source_agent_run_id
       JOIN crm.crm_changes AS change
         ON change.workspace_id = task.workspace_id
        AND change.source_agent_run_id = task.source_agent_run_id
        AND change.tool_execution_id = task.tool_execution_id
        AND change.entity_type = 'TASK'
       WHERE task.workspace_id = $1::uuid
         AND task.source_agent_run_id = $2::uuid
       ORDER BY task.task_id, change.change_id`,
      [workspaceA, agentRunId],
    );
    const events = await client.query<PhaseFourToolExecutionEventRow>(
      `SELECT tool_execution_event_id::text,
              event_type,
              attempt_number,
              reason_code,
              detail
         FROM tool_runtime.tool_execution_events
        WHERE workspace_id = $1::uuid
          AND agent_run_id = $2::uuid
          AND tool_name = 'crm.create_task@1'
        ORDER BY created_at, tool_execution_event_id`,
      [workspaceA, agentRunId],
    );
    await client.query("COMMIT");
    const row = action.rows[0];
    if (row === undefined) {
      throw new Error("Phase 4 task action was not durably persisted");
    }
    return { action: row, events: events.rows };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function assertPhaseFourTenantIsolationAndAppendOnlyEvents(input: {
  readonly agentRunId: string;
  readonly taskId: string;
  readonly toolExecutionEventId: string;
}): Promise<void> {
  const app = new pg.Client({ connectionString: config.database.url });
  const workerClient = new pg.Client({
    connectionString: config.database.workerUrl,
  });
  await Promise.all([app.connect(), workerClient.connect()]);
  try {
    await app.query("BEGIN");
    await app.query("SELECT platform.set_tenant_context($1, $2)", [
      workspaceB,
      principalB,
    ]);
    const foreign = await app.query<{
      task_count: number;
      event_count: number;
    }>(
      `SELECT
         (SELECT count(*)::integer
            FROM crm.tasks
           WHERE task_id = $1::uuid) AS task_count,
         (SELECT count(*)::integer
            FROM tool_runtime.tool_execution_events
           WHERE agent_run_id = $2::uuid) AS event_count`,
      [input.taskId, input.agentRunId],
    );
    await app.query("COMMIT");
    expect(foreign.rows[0]).toEqual({ task_count: 0, event_count: 0 });

    await workerClient.query("BEGIN");
    await workerClient.query("SELECT platform.set_tenant_context($1, $2)", [
      workspaceB,
      principalB,
    ]);
    await expect(
      workerClient.query(
        `UPDATE crm.tasks
            SET status = 'CANCELLED'
          WHERE workspace_id = $1::uuid AND task_id = $2::uuid
          RETURNING task_id`,
        [workspaceA, input.taskId],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await workerClient.query("ROLLBACK");

    for (const mutation of [
      `UPDATE tool_runtime.tool_execution_events
          SET detail = '{"tampered":true}'::jsonb
        WHERE workspace_id = $1::uuid
          AND tool_execution_event_id = $2::uuid`,
      `DELETE FROM tool_runtime.tool_execution_events
        WHERE workspace_id = $1::uuid
          AND tool_execution_event_id = $2::uuid`,
    ]) {
      await workerClient.query("BEGIN");
      await workerClient.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        principalA,
      ]);
      await expect(
        workerClient.query(mutation, [workspaceA, input.toolExecutionEventId]),
      ).rejects.toMatchObject({ code: "42501" });
      await workerClient.query("ROLLBACK");
    }

    await app.query("BEGIN");
    await app.query("SELECT platform.set_tenant_context($1, $2)", [
      workspaceA,
      principalA,
    ]);
    const own = await app.query<{
      task_count: number;
      event_count: number;
    }>(
      `SELECT
         (SELECT count(*)::integer
            FROM crm.tasks
           WHERE task_id = $1::uuid) AS task_count,
         (SELECT count(*)::integer
            FROM tool_runtime.tool_execution_events
           WHERE agent_run_id = $2::uuid) AS event_count`,
      [input.taskId, input.agentRunId],
    );
    await app.query("COMMIT");
    expect(own.rows[0]).toEqual({ task_count: 1, event_count: 5 });
  } finally {
    await Promise.allSettled([
      app.query("ROLLBACK"),
      workerClient.query("ROLLBACK"),
    ]);
    await Promise.all([app.end(), workerClient.end()]);
  }
}

async function readConversationSummary(conversationId: string): Promise<{
  readonly summary: string;
  readonly through_sequence: number;
  readonly version: number;
  readonly source_agent_run_id: string;
}> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const result = await client.query<{
      summary: string;
      through_sequence: number;
      version: number;
      source_agent_run_id: string;
    }>(
      `SELECT summary,
              through_sequence::integer,
              version::integer,
              source_agent_run_id::text
         FROM memory.conversation_summaries
        WHERE workspace_id = $1::uuid
          AND conversation_id = $2::uuid`,
      [workspaceA, conversationId],
    );
    await client.query("COMMIT");
    const row = result.rows[0];
    if (row === undefined) {
      throw new Error("Conversation summary was not persisted");
    }
    return row;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function requeueCompletedPostTurnJob(agentRunId: string): Promise<{
  readonly attempt_count: number;
}> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const result = await client.query<{ attempt_count: number }>(
      `UPDATE infra.jobs
          SET status = 'QUEUED',
              available_at = pg_catalog.clock_timestamp(),
              leased_at = NULL,
              lease_owner = NULL,
              lease_until = NULL,
              result = NULL,
              last_error = NULL,
              completed_at = NULL
        WHERE workspace_id = $1::uuid
          AND queue_name = 'post-turn'
          AND job_type = 'memory.post_turn'
          AND payload ->> 'agentRunId' = $2
          AND status = 'SUCCEEDED'
      RETURNING attempt_count`,
      [workspaceA, agentRunId],
    );
    await client.query("COMMIT");
    const row = result.rows[0];
    if (row === undefined) {
      throw new Error("Completed post-turn job was not available for replay");
    }
    return row;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function readPostTurnJobState(agentRunId: string): Promise<{
  readonly status: string;
  readonly attempt_count: number;
  readonly result: Record<string, unknown> | null;
}> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const result = await client.query<{
      status: string;
      attempt_count: number;
      result: Record<string, unknown> | null;
    }>(
      `SELECT status, attempt_count, result
         FROM infra.jobs
        WHERE workspace_id = $1::uuid
          AND queue_name = 'post-turn'
          AND job_type = 'memory.post_turn'
          AND payload ->> 'agentRunId' = $2`,
      [workspaceA, agentRunId],
    );
    await client.query("COMMIT");
    const row = result.rows[0];
    if (row === undefined) throw new Error("Post-turn job was not found");
    return row;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function readPhaseThreeReplayCardinality(agentRunId: string): Promise<{
  readonly state_processing_run_count: number;
  readonly memory_candidate_count: number;
}> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const result = await client.query<{
      state_processing_run_count: number;
      memory_candidate_count: number;
    }>(
      `SELECT (
                SELECT count(*)::integer
                  FROM agent_runtime.state_processing_runs
                 WHERE workspace_id = $1::uuid
                   AND agent_run_id = $2::uuid
              ) AS state_processing_run_count,
              (
                SELECT count(*)::integer
                  FROM memory.memory_candidates
                 WHERE workspace_id = $1::uuid
                   AND source_agent_run_id = $2::uuid
              ) AS memory_candidate_count`,
      [workspaceA, agentRunId],
    );
    await client.query("COMMIT");
    const row = result.rows[0];
    if (row === undefined)
      throw new Error("Replay cardinality was unavailable");
    return row;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function removeTrackedConversationFixture(
  fixture: AdditionalTurnFixture,
): Promise<void> {
  await removeConversationFixture(fixture.conversationId, fixture.agentRunIds);
  const fixtureIndex = additionalTurnFixtures.indexOf(fixture);
  if (fixtureIndex >= 0) additionalTurnFixtures.splice(fixtureIndex, 1);
}

async function readTransitMemoryState(): Promise<
  readonly {
    readonly status: string;
    readonly content: string;
    readonly reinforcement_count: number;
    readonly evidence_count: number;
  }[]
> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const result = await client.query<{
      status: string;
      content: string;
      reinforcement_count: number;
      evidence_count: number;
    }>(
      `SELECT memory.status,
              memory.content,
              memory.reinforcement_count,
              (
                SELECT count(*)::integer
                FROM memory.memory_evidence AS evidence
                WHERE evidence.workspace_id = memory.workspace_id
                  AND evidence.memory_id = memory.memory_id
              ) AS evidence_count
         FROM memory.memory_records AS memory
        WHERE memory.workspace_id = $1::uuid
          AND memory.contact_id = $2::uuid
          AND memory.semantic_key = 'relationship.preference.transit'
        ORDER BY memory.created_at, memory.memory_id`,
      [workspaceA, contact],
    );
    await client.query("COMMIT");
    return result.rows;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function setBudgetWritePolicy(
  policy: "ALLOW_EXPLICIT" | "DENY",
): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await client.query(
      `UPDATE crm.field_definitions
          SET ai_write_policy = $3
        WHERE workspace_id = $1::uuid
          AND field_definition_id = $2::uuid`,
      [workspaceA, "10000000-0000-7000-8000-000000000101", policy],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

interface AgentConfigPointer {
  readonly activeConfigVersionId: string;
  readonly currentConfigVersion: number;
}

async function readModelAdmissionCardinality(
  conversationId: string,
  idempotencyKey: string,
): Promise<{
  readonly message_count: number;
  readonly run_count: number;
  readonly job_count: number;
  readonly idempotency_count: number;
}> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const result = await client.query<{
      message_count: number;
      run_count: number;
      job_count: number;
      idempotency_count: number;
    }>(
      `SELECT
         (SELECT count(*)::integer
            FROM conversation.messages
           WHERE workspace_id = $1::uuid
             AND conversation_id = $2::uuid) AS message_count,
         (SELECT count(*)::integer
            FROM agent_runtime.agent_runs
           WHERE workspace_id = $1::uuid
             AND conversation_id = $2::uuid) AS run_count,
         (SELECT count(*)::integer
            FROM infra.jobs AS job
           WHERE job.workspace_id = $1::uuid
             AND job.payload ->> 'agentRunId' IN (
               SELECT run.agent_run_id::text
                 FROM agent_runtime.agent_runs AS run
                WHERE run.workspace_id = $1::uuid
                  AND run.conversation_id = $2::uuid
             )) AS job_count,
         (SELECT count(*)::integer
            FROM infra.idempotency_keys
           WHERE workspace_id = $1::uuid
             AND idempotency_key = $3) AS idempotency_count`,
      [workspaceA, conversationId, idempotencyKey],
    );
    await client.query("COMMIT");
    return result.rows[0]!;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function activateModelMismatchConfigFixture(): Promise<AgentConfigPointer> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const previous = await client.query<{
      active_config_version_id: string;
      current_config_version: number;
    }>(
      `SELECT active_config_version_id, current_config_version
         FROM agent.agents
        WHERE workspace_id = $1::uuid AND agent_id = $2::uuid
        FOR UPDATE`,
      [workspaceA, agentA],
    );
    await client.query(
      `INSERT INTO agent.agent_config_versions (
         workspace_id, agent_config_version_id, agent_id, version,
         lifecycle_status, system_prompt, model_provider, model_name, config,
         created_by_principal_id, published_at
       )
       SELECT current.workspace_id, $3::uuid, current.agent_id, 98,
              'PUBLISHED', current.system_prompt,
              'openai', 'gpt-4.1-mini-2025-04-14', current.config,
              $4::uuid, pg_catalog.clock_timestamp()
         FROM agent.agent_config_versions AS current
        WHERE current.workspace_id = $1::uuid
          AND current.agent_id = $2::uuid
          AND current.agent_config_version_id = $5::uuid
       ON CONFLICT DO NOTHING`,
      [
        workspaceA,
        agentA,
        modelMismatchConfigVersionId,
        principalA,
        previous.rows[0]!.active_config_version_id,
      ],
    );
    await client.query(
      `UPDATE agent.agents
          SET active_config_version_id = $3::uuid,
              current_config_version = 98,
              version = version + 1
        WHERE workspace_id = $1::uuid AND agent_id = $2::uuid`,
      [workspaceA, agentA, modelMismatchConfigVersionId],
    );
    await client.query("COMMIT");
    return {
      activeConfigVersionId: previous.rows[0]!.active_config_version_id,
      currentConfigVersion: Number(previous.rows[0]!.current_config_version),
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function activatePublishedConfig(
  configVersionId: string,
  configVersion: number,
): Promise<AgentConfigPointer> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const previous = await client.query<{
      active_config_version_id: string;
      current_config_version: number;
    }>(
      `SELECT active_config_version_id, current_config_version
         FROM agent.agents
        WHERE workspace_id = $1::uuid AND agent_id = $2::uuid
        FOR UPDATE`,
      [workspaceA, agentA],
    );
    await client.query(
      `UPDATE agent.agents
          SET active_config_version_id = $3::uuid,
              current_config_version = $4::bigint,
              version = version + 1
        WHERE workspace_id = $1::uuid AND agent_id = $2::uuid`,
      [workspaceA, agentA, configVersionId, configVersion],
    );
    await client.query("COMMIT");
    return {
      activeConfigVersionId: previous.rows[0]!.active_config_version_id,
      currentConfigVersion: Number(previous.rows[0]!.current_config_version),
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function activateCrmOnlyConfigFixture(): Promise<AgentConfigPointer> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const previous = await client.query<{
      active_config_version_id: string;
      current_config_version: number;
    }>(
      `SELECT active_config_version_id, current_config_version
         FROM agent.agents
        WHERE workspace_id = $1::uuid AND agent_id = $2::uuid
        FOR UPDATE`,
      [workspaceA, agentA],
    );
    await client.query(
      `INSERT INTO agent.agent_config_versions (
         workspace_id, agent_config_version_id, agent_id, version,
         lifecycle_status, system_prompt, model_provider, model_name, config,
         created_by_principal_id, published_at
       ) VALUES (
         $1::uuid, $3::uuid, $2::uuid, 99, 'PUBLISHED',
         'Phase 1 integration fixture with only the CRM write tool.',
         'fake', 'scripted-phase1',
         '{"temperature":0,"context_policy_version":1,"tool_registry_version":1,"allowed_tools":["crm.update_contact_fields@1"]}'::jsonb,
         $4::uuid, pg_catalog.clock_timestamp()
       )
       ON CONFLICT DO NOTHING`,
      [workspaceA, agentA, crmOnlyConfigVersionId, principalA],
    );
    await client.query(
      `UPDATE agent.agents
          SET active_config_version_id = $3::uuid,
              current_config_version = 99,
              version = version + 1
        WHERE workspace_id = $1::uuid AND agent_id = $2::uuid`,
      [workspaceA, agentA, crmOnlyConfigVersionId],
    );
    await client.query("COMMIT");
    const pointer = previous.rows[0]!;
    return {
      activeConfigVersionId: pointer.active_config_version_id,
      currentConfigVersion: Number(pointer.current_config_version),
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function restoreAgentConfig(pointer: AgentConfigPointer): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await client.query(
      `UPDATE agent.agents
          SET active_config_version_id = $3::uuid,
              current_config_version = $4::bigint,
              version = version + 1
        WHERE workspace_id = $1::uuid AND agent_id = $2::uuid`,
      [
        workspaceA,
        agentA,
        pointer.activeConfigVersionId,
        pointer.currentConfigVersion,
      ],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function removeCrmOnlyConfigFixture(): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await client.query(
      `DELETE FROM agent.agent_config_versions
        WHERE workspace_id = $1::uuid
          AND agent_config_version_id = $2::uuid`,
      [workspaceA, crmOnlyConfigVersionId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function removeModelMismatchConfigFixture(): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await client.query(
      `DELETE FROM agent.agent_config_versions
        WHERE workspace_id = $1::uuid
          AND agent_config_version_id = $2::uuid`,
      [workspaceA, modelMismatchConfigVersionId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function replacePrincipalPermissions(
  permissions: readonly string[],
): Promise<string[]> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const previous = await client.query<{ permissions: string[] }>(
      `SELECT permissions
         FROM iam.workspace_memberships
        WHERE workspace_id = $1::uuid AND principal_id = $2::uuid
        FOR UPDATE`,
      [workspaceA, principalA],
    );
    await client.query(
      `UPDATE iam.workspace_memberships
          SET permissions = $3::text[],
              permissions_version = permissions_version + 1
        WHERE workspace_id = $1::uuid AND principal_id = $2::uuid`,
      [workspaceA, principalA, permissions],
    );
    await client.query("COMMIT");
    return previous.rows[0]!.permissions;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function expirePartialRunWithCommittedWrite(
  runId: string,
): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await client.query(
      `INSERT INTO tool_runtime.tool_executions (
         workspace_id, tool_execution_id, agent_run_id, call_sequence,
         tool_call_id, tool_name, tool_version, risk_level, side_effect_class,
         authorization_decision, status, arguments_hash, arguments_redacted,
         idempotency_key, result, result_bytes, result_hash, attempt_count,
         context_invalidations, started_at, completed_at, created_at
       ) VALUES (
         $1::uuid, '10000000-0000-7000-8000-000000000902'::uuid, $2::uuid, 1,
         'crashed-write', 'crm.update_contact_fields@1', 1, 'LOW_RISK_WRITE',
         'INTERNAL_WRITE',
         'EXECUTE', 'SUCCEEDED', repeat('a', 64), '{"fieldKeys":["budget_max"]}'::jsonb,
         'recovery-write:' || $2::text,
         '{"contactId":"10000000-0000-7000-8000-000000000001","updatedFields":["budget_max"],"contactVersion":2,"replayed":false}'::jsonb,
         128, repeat('b', 64), 1,
         '["CRM_CHANGED"]'::jsonb, pg_catalog.transaction_timestamp(),
         pg_catalog.transaction_timestamp(), pg_catalog.transaction_timestamp()
       )`,
      [workspaceA, runId],
    );
    await client.query(
      `INSERT INTO crm.crm_changes (
         workspace_id, change_id, entity_type, entity_id, field_key,
         before_value, after_value, classification, evidence_type, evidence_id,
         source_agent_run_id, tool_execution_id, actor_principal_id,
         actor_agent_id, correlation_id, metadata
       ) VALUES (
         $1::uuid, '10000000-0000-7000-8000-000000000901'::uuid,
         'CONTACT_FIELD', $3::uuid, 'budget_max',
         '{"amount":6000000,"currency":"INR"}'::jsonb,
         '{"amount":7000000,"currency":"INR"}'::jsonb,
         'OBSERVED', 'MESSAGE', 'interrupted-write-evidence', $2::uuid,
         '10000000-0000-7000-8000-000000000902'::uuid, $4::uuid, $5::uuid,
         'phase1-recovery', '{"fixture":"committed-write"}'::jsonb
       )`,
      [workspaceA, runId, contact, principalA, agentA],
    );
    await client.query(
      `INSERT INTO agent_runtime.agent_run_events (
         workspace_id, agent_run_id, event_number, event_type, from_status,
         to_status, lease_version, payload
       ) VALUES (
         $1::uuid, $2::uuid, 2, 'LEGACY_RECONCILIATION_DETAIL', 'PREPARING',
         'PREPARING', 1,
         jsonb_build_object(
           'reconciliationRequired', true,
           'writeToolExecutionCount', 1,
           'crmChangeCount', 1,
           'nested', jsonb_build_object(
             'writeToolExecutions', jsonb_build_array(jsonb_build_object(
               'toolExecutionId', '10000000-0000-7000-8000-000000000902',
               'status', 'SUCCEEDED'
             )),
             'crmChangeIds', jsonb_build_array(
               '10000000-0000-7000-8000-000000000901'
             )
           )
         )
       )`,
      [workspaceA, runId],
    );
    await client.query(
      `UPDATE agent_runtime.agent_runs
          SET status = 'PREPARING',
              version = version + 1,
              lease_owner = 'crashed-worker',
              lease_until = pg_catalog.clock_timestamp() - interval '1 second',
              lease_version = lease_version + 1,
              started_at = pg_catalog.clock_timestamp()
        WHERE workspace_id = $1::uuid
          AND agent_run_id = $2::uuid
          AND status = 'CREATED'`,
      [workspaceA, runId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function loadRecoveryEvidence(runId: string): Promise<{
  failure_detail: Record<string, unknown>;
  failure_audit_count: number;
  failure_outbox_count: number;
}> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const result = await client.query<{
      failure_detail: Record<string, unknown>;
      failure_audit_count: number;
      failure_outbox_count: number;
    }>(
      `SELECT run.failure_detail,
              (SELECT count(*)::integer
                 FROM audit.audit_events AS audit
                WHERE audit.workspace_id = run.workspace_id
                  AND audit.target_type = 'agent_run'
                  AND audit.target_id = run.agent_run_id::text
                  AND audit.action = 'agent.run.failed') AS failure_audit_count,
              (SELECT count(*)::integer
                 FROM infra.outbox_events AS event
                WHERE event.workspace_id = run.workspace_id
                  AND event.aggregate_type = 'agent_run'
                  AND event.aggregate_id = run.agent_run_id::text
                  AND event.event_type = 'agent.run.failed') AS failure_outbox_count
         FROM agent_runtime.agent_runs AS run
        WHERE run.workspace_id = $1::uuid
          AND run.agent_run_id = $2::uuid`,
      [workspaceA, runId],
    );
    await client.query("COMMIT");
    return result.rows[0]!;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function resetCanonicalContact(): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await client.query(
      `UPDATE crm.contact_field_values AS field
          SET value = '{"amount":6000000,"currency":"INR"}'::jsonb,
              classification = 'CONFIRMED',
              confidence = 1,
              evidence_type = 'SEED_FIXTURE',
              evidence_id = 'phase1:workspace-a:budget',
              source_agent_run_id = NULL,
              updated_by_principal_id = $3::uuid,
              updated_by_agent_id = NULL,
              version = 1
         FROM crm.field_definitions AS definition
        WHERE field.workspace_id = $1::uuid
          AND field.contact_id = $2::uuid
          AND definition.workspace_id = field.workspace_id
          AND definition.field_definition_id = field.field_definition_id
          AND definition.field_key = 'budget_max'`,
      [workspaceA, contact, principalA],
    );
    await client.query(
      `UPDATE crm.contacts
          SET version = 1
        WHERE workspace_id = $1::uuid AND contact_id = $2::uuid`,
      [workspaceA, contact],
    );
    await client.query(
      `DELETE FROM crm.contact_field_values AS field
        USING crm.field_definitions AS definition
        WHERE field.workspace_id = $1::uuid
          AND field.contact_id = $2::uuid
          AND definition.workspace_id = field.workspace_id
          AND definition.field_definition_id = field.field_definition_id
          AND definition.field_key = 'preferred_channel'`,
      [workspaceA, contact],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function addContextTraceRedactionCanaries(runId: string): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await client.query(
      `UPDATE context_engine.context_builds
          SET plan_trace = $3::jsonb,
              resolution_trace = $4::jsonb,
              conflict_trace = $5::jsonb,
              source_usage = $6::jsonb
        WHERE workspace_id = $1::uuid
          AND agent_run_id = $2::uuid`,
      [
        workspaceA,
        runId,
        JSON.stringify({
          executionPath: "DEEP",
          crm: { sourceId: "crm-source-canary", query: "raw-query-canary" },
        }),
        JSON.stringify({
          resolutions: [
            {
              sourceType: "MEMORY",
              sourceId: "memory-source-canary",
              query: "raw-query-canary",
              status: "RESOLVED",
            },
          ],
        }),
        JSON.stringify({
          conflicts: [
            {
              claimKeyHash: "a".repeat(64),
              status: "UNRESOLVED",
              resolutionReason: "COMPETING_EVIDENCE",
              evidence: [
                {
                  referenceHash: "b".repeat(64),
                  sourceType: "KNOWLEDGE",
                  claimValueHash: "c".repeat(64),
                  authority: "AUTHORITATIVE",
                  freshness: "CURRENT",
                  confidence: 1,
                  provenance: {
                    module: "knowledge",
                    entityType: "chunk",
                    entityId: "knowledge-source-canary",
                  },
                },
              ],
              supersededReferenceHashes: [],
            },
            {
              claimKeyHash: "d".repeat(64),
              status: "RESOLVED",
              resolutionReason: "CURRENT_AUTHORITATIVE_FACT",
              evidence: [
                {
                  referenceHash: "e".repeat(64),
                  sourceType: "CRM",
                  claimValueHash: "1".repeat(64),
                  authority: "AUTHORITATIVE",
                  freshness: "CURRENT",
                  confidence: 1,
                  provenance: {
                    module: "crm",
                    entityType: "contact_field",
                    entityId: "crm-source-canary",
                  },
                },
                {
                  referenceHash: "f".repeat(64),
                  sourceType: "KNOWLEDGE",
                  claimValueHash: "2".repeat(64),
                  authority: "REFERENCE",
                  freshness: "RECENT",
                  confidence: 0.5,
                  provenance: {
                    module: "knowledge",
                    entityType: "chunk",
                    entityId: "knowledge-mixed-source-canary",
                  },
                },
              ],
              winnerReferenceHash: "f".repeat(64),
              supersededReferenceHashes: ["e".repeat(64), "f".repeat(64)],
            },
          ],
        }),
        JSON.stringify({ CRM: 10, MEMORY: 20, KNOWLEDGE: 30 }),
      ],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function setCanonicalViewingPolicyClaim(enabled: boolean): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await client.query(
      enabled
        ? `UPDATE knowledge.chunks
              SET metadata = metadata ||
                  '{"claimKey":"viewing.availability.authorization","claimValue":"authoritative-check-required"}'::jsonb
            WHERE workspace_id = $1::uuid AND chunk_id = $2::uuid`
        : `UPDATE knowledge.chunks
              SET metadata = metadata - 'claimKey' - 'claimValue'
            WHERE workspace_id = $1::uuid AND chunk_id = $2::uuid`,
      [workspaceA, "10000000-0000-7000-8000-000000000531"],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function setCanonicalPropertyMemoryEntityType(
  entityType: "PROPERTY" | "CONTACT",
): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await client.query(
      `UPDATE memory.memory_records
          SET entity_type = $3
        WHERE workspace_id = $1::uuid AND memory_id = $2::uuid`,
      [workspaceA, "10000000-0000-7000-8000-000000000402", entityType],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

function knowledgeOverflowBaseIds(): readonly string[] {
  return Array.from(
    { length: 8 },
    (_, index) =>
      `10000000-0000-7000-8000-${String(600 + index).padStart(12, "0")}`,
  );
}

async function installKnowledgeOverflowFixture(): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    for (const [index, baseId] of knowledgeOverflowBaseIds().entries()) {
      await client.query(
        `INSERT INTO knowledge.knowledge_bases (
           workspace_id, knowledge_base_id, slug, display_name, status
         ) VALUES ($1::uuid, $2::uuid, $3, $4, 'ACTIVE')
         ON CONFLICT DO NOTHING`,
        [workspaceA, baseId, `phase2-overflow-${index}`, `Overflow ${index}`],
      );
      await client.query(
        `INSERT INTO knowledge.agent_knowledge_bases (
           workspace_id, agent_id, knowledge_base_id,
           assigned_by_principal_id
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid)
         ON CONFLICT DO NOTHING`,
        [workspaceA, agentA, baseId, principalA],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function removeKnowledgeOverflowFixture(): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await client.query(
      `DELETE FROM knowledge.agent_knowledge_bases
        WHERE workspace_id = $1::uuid
          AND knowledge_base_id = ANY($2::uuid[])`,
      [workspaceA, knowledgeOverflowBaseIds()],
    );
    await client.query(
      `DELETE FROM knowledge.knowledge_bases
        WHERE workspace_id = $1::uuid
          AND knowledge_base_id = ANY($2::uuid[])`,
      [workspaceA, knowledgeOverflowBaseIds()],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function installNonMatchingConflictFixture(): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  const content =
    "Orange governance restriction prohibits action under code orange.";
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await client.query(
      `INSERT INTO knowledge.knowledge_bases (
         workspace_id, knowledge_base_id, slug, display_name, status
       ) VALUES ($1::uuid, $2::uuid, 'phase2-hidden-conflict',
                 'Phase 2 hidden conflict fixture', 'ACTIVE')
       ON CONFLICT DO NOTHING`,
      [workspaceA, nonMatchingKnowledgeBaseId],
    );
    await client.query(
      `INSERT INTO knowledge.sources (
         workspace_id, source_id, knowledge_base_id, source_type, title,
         status, sensitivity, authority, metadata, created_by_principal_id
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'MARKDOWN',
         'Orange governance restriction', 'ACTIVE', 'INTERNAL', 'APPROVED',
         $4::jsonb, $5::uuid
       ) ON CONFLICT DO NOTHING`,
      [
        workspaceA,
        nonMatchingKnowledgeSourceId,
        nonMatchingKnowledgeBaseId,
        JSON.stringify({ authority: "approved-policy", fixture: "phase2" }),
        principalA,
      ],
    );
    await client.query(
      `INSERT INTO knowledge.document_versions (
         workspace_id, document_version_id, knowledge_base_id, source_id,
         version, lifecycle_status, content, content_hash, parser_version,
         ready_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, 1, 'READY', $5,
         $6, 'manual-v1', pg_catalog.clock_timestamp()
       ) ON CONFLICT DO NOTHING`,
      [
        workspaceA,
        nonMatchingKnowledgeVersionId,
        nonMatchingKnowledgeBaseId,
        nonMatchingKnowledgeSourceId,
        content,
        "e".repeat(64),
      ],
    );
    await client.query(
      `INSERT INTO knowledge.chunks (
         workspace_id, chunk_id, knowledge_base_id, source_id,
         document_version_id, ordinal, content, token_count, metadata
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 0, $6, 9,
         $7::jsonb
       ) ON CONFLICT DO NOTHING`,
      [
        workspaceA,
        nonMatchingKnowledgeChunkId,
        nonMatchingKnowledgeBaseId,
        nonMatchingKnowledgeSourceId,
        nonMatchingKnowledgeVersionId,
        content,
        JSON.stringify({
          claimKey: "viewing.availability.authorization",
          claimValue: "prohibited",
        }),
      ],
    );
    await client.query(
      `INSERT INTO knowledge.agent_knowledge_bases (
         workspace_id, agent_id, knowledge_base_id, assigned_by_principal_id
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid)
       ON CONFLICT DO NOTHING`,
      [workspaceA, agentA, nonMatchingKnowledgeBaseId, principalA],
    );
    await client.query(
      `UPDATE knowledge.sources
          SET current_document_version_id = $3::uuid,
              corpus_generation = 1
        WHERE workspace_id = $1::uuid
          AND source_id = $2::uuid`,
      [workspaceA, nonMatchingKnowledgeSourceId, nonMatchingKnowledgeVersionId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function removeNonMatchingConflictFixture(): Promise<void> {
  await removeKnowledgeBaseFixture(nonMatchingKnowledgeBaseId);
}

async function removeKnowledgeBaseFixture(baseId: string): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await client.query(
      `UPDATE knowledge.sources
          SET current_document_version_id = NULL,
              corpus_generation = 0
        WHERE workspace_id = $1::uuid
          AND knowledge_base_id = $2::uuid`,
      [workspaceA, baseId],
    );
    for (const table of [
      "knowledge.agent_knowledge_bases",
      "knowledge.chunks",
      "knowledge.document_versions",
      "knowledge.sources",
      "knowledge.knowledge_bases",
    ]) {
      await client.query(
        `DELETE FROM ${table}
          WHERE workspace_id = $1::uuid AND knowledge_base_id = $2::uuid`,
        [workspaceA, baseId],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function installConflictingKnowledgeFixture(): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await client.query(
      `UPDATE knowledge.chunks
          SET metadata = metadata || $3::jsonb
        WHERE workspace_id = $1::uuid
          AND chunk_id = $2::uuid`,
      [
        workspaceA,
        "10000000-0000-7000-8000-000000000531",
        JSON.stringify({
          claimKey: "viewing.availability.authorization",
          claimValue: "authoritative-check-required",
        }),
      ],
    );
    await client.query(
      `INSERT INTO knowledge.knowledge_bases (
         workspace_id, knowledge_base_id, slug, display_name, status
       ) VALUES ($1::uuid, $2::uuid, 'phase2-conflict',
                 'Phase 2 conflict fixture', 'ACTIVE')
       ON CONFLICT DO NOTHING`,
      [workspaceA, conflictingKnowledgeBaseId],
    );
    await client.query(
      `INSERT INTO knowledge.sources (
         workspace_id, source_id, knowledge_base_id, source_type, title,
         status, sensitivity, authority, metadata, created_by_principal_id
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'MARKDOWN',
         'Conflicting Sunday viewing policy', 'ACTIVE', 'RESTRICTED', 'APPROVED',
         $4::jsonb, $5::uuid
       ) ON CONFLICT DO NOTHING`,
      [
        workspaceA,
        conflictingKnowledgeSourceId,
        conflictingKnowledgeBaseId,
        JSON.stringify({ authority: "approved-policy", fixture: "phase2" }),
        principalA,
      ],
    );
    await client.query(
      `INSERT INTO knowledge.document_versions (
         workspace_id, document_version_id, knowledge_base_id, source_id,
         version, lifecycle_status, content, content_hash, parser_version,
         ready_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, 1, 'READY', $5,
         $6, 'manual-v1', pg_catalog.clock_timestamp()
       ) ON CONFLICT DO NOTHING`,
      [
        workspaceA,
        conflictingKnowledgeVersionId,
        conflictingKnowledgeBaseId,
        conflictingKnowledgeSourceId,
        "Sunday property viewings are prohibited for this conflict fixture.",
        "d".repeat(64),
      ],
    );
    await client.query(
      `INSERT INTO knowledge.chunks (
         workspace_id, chunk_id, knowledge_base_id, source_id,
         document_version_id, ordinal, content, token_count, metadata
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 0, $6, 9,
         $7::jsonb
       ) ON CONFLICT DO NOTHING`,
      [
        workspaceA,
        conflictingKnowledgeChunkId,
        conflictingKnowledgeBaseId,
        conflictingKnowledgeSourceId,
        conflictingKnowledgeVersionId,
        "Sunday property viewings are prohibited for this conflict fixture.",
        JSON.stringify({
          claimKey: "viewing.availability.authorization",
          claimValue: "prohibited",
        }),
      ],
    );
    await client.query(
      `INSERT INTO knowledge.agent_knowledge_bases (
         workspace_id, agent_id, knowledge_base_id, assigned_by_principal_id
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid)
       ON CONFLICT DO NOTHING`,
      [workspaceA, agentA, conflictingKnowledgeBaseId, principalA],
    );
    await client.query(
      `UPDATE knowledge.sources
          SET current_document_version_id = $3::uuid,
              corpus_generation = 1
        WHERE workspace_id = $1::uuid
          AND source_id = $2::uuid`,
      [workspaceA, conflictingKnowledgeSourceId, conflictingKnowledgeVersionId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function removeConflictingKnowledgeFixture(): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await client.query(
      `UPDATE knowledge.sources
          SET current_document_version_id = NULL,
              corpus_generation = 0
        WHERE workspace_id = $1::uuid
          AND knowledge_base_id = $2::uuid`,
      [workspaceA, conflictingKnowledgeBaseId],
    );
    await client.query(
      `DELETE FROM knowledge.agent_knowledge_bases
        WHERE workspace_id = $1::uuid AND knowledge_base_id = $2::uuid`,
      [workspaceA, conflictingKnowledgeBaseId],
    );
    await client.query(
      `DELETE FROM knowledge.chunks
        WHERE workspace_id = $1::uuid AND knowledge_base_id = $2::uuid`,
      [workspaceA, conflictingKnowledgeBaseId],
    );
    await client.query(
      `DELETE FROM knowledge.document_versions
        WHERE workspace_id = $1::uuid AND knowledge_base_id = $2::uuid`,
      [workspaceA, conflictingKnowledgeBaseId],
    );
    await client.query(
      `DELETE FROM knowledge.sources
        WHERE workspace_id = $1::uuid AND knowledge_base_id = $2::uuid`,
      [workspaceA, conflictingKnowledgeBaseId],
    );
    await client.query(
      `DELETE FROM knowledge.knowledge_bases
        WHERE workspace_id = $1::uuid AND knowledge_base_id = $2::uuid`,
      [workspaceA, conflictingKnowledgeBaseId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

async function removeTurnFixture(
  conversationId: string,
  runId: string,
): Promise<void> {
  await removeConversationFixture(conversationId, [runId]);
}

async function removeConversationFixture(
  conversationId: string,
  runIds: readonly string[],
): Promise<void> {
  const client = new pg.Client({
    connectionString: config.database.migrationUrl!,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    for (const table of [
      "audit.audit_events",
      "infra.outbox_events",
      "infra.jobs",
      "infra.idempotency_keys",
    ]) {
      await client.query(`DELETE FROM ${table} WHERE workspace_id = $1::uuid`, [
        workspaceA,
      ]);
    }
    await client.query(
      `DELETE FROM memory.memory_candidates
        WHERE workspace_id = $1::uuid
          AND source_agent_run_id = ANY($2::uuid[])`,
      [workspaceA, runIds],
    );
    await client.query(
      `DELETE FROM memory.memory_evidence
        WHERE workspace_id = $1::uuid
          AND memory_id IN (
            SELECT memory_id
            FROM memory.memory_records
            WHERE workspace_id = $1::uuid
              AND source_agent_run_id = ANY($2::uuid[])
          )`,
      [workspaceA, runIds],
    );
    await client.query(
      `DELETE FROM memory.memory_records
        WHERE workspace_id = $1::uuid
          AND source_agent_run_id = ANY($2::uuid[])`,
      [workspaceA, runIds],
    );
    await client.query(
      `DELETE FROM crm.field_candidates
        WHERE workspace_id = $1::uuid
          AND source_agent_run_id = ANY($2::uuid[])`,
      [workspaceA, runIds],
    );
    await client.query(
      `DELETE FROM agent_runtime.state_processing_runs
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [workspaceA, runIds],
    );
    await client.query(
      `DELETE FROM memory.conversation_summaries
        WHERE workspace_id = $1::uuid AND conversation_id = $2::uuid`,
      [workspaceA, conversationId],
    );
    await client.query(
      `DELETE FROM knowledge.retrieval_candidates
        WHERE workspace_id = $1::uuid
          AND retrieval_run_id IN (
            SELECT retrieval_run_id FROM knowledge.retrieval_runs
             WHERE workspace_id = $1::uuid
               AND agent_run_id = ANY($2::uuid[])
          )`,
      [workspaceA, runIds],
    );
    await client.query(
      `DELETE FROM knowledge.retrieval_runs
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [workspaceA, runIds],
    );
    await client.query(
      `UPDATE agent_runtime.model_invocations
          SET context_build_id = NULL
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [workspaceA, runIds],
    );
    await client.query(
      `UPDATE context_engine.context_builds
          SET reason = 'INITIAL', triggering_tool_execution_id = NULL
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [workspaceA, runIds],
    );
    await client.query(
      `DELETE FROM context_engine.context_items
        WHERE workspace_id = $1::uuid
          AND context_build_id IN (
            SELECT context_build_id FROM context_engine.context_builds
             WHERE workspace_id = $1::uuid
               AND agent_run_id = ANY($2::uuid[])
          )`,
      [workspaceA, runIds],
    );
    await client.query(
      `DELETE FROM crm.tasks
        WHERE workspace_id = $1::uuid
          AND source_agent_run_id = ANY($2::uuid[])`,
      [workspaceA, runIds],
    );
    await client.query(
      `DELETE FROM tool_runtime.tool_execution_events
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [workspaceA, runIds],
    );
    for (const table of [
      "context_engine.context_builds",
      "crm.crm_changes",
      "tool_runtime.tool_executions",
      "agent_runtime.model_invocations",
      "agent_runtime.agent_run_events",
    ]) {
      const runColumn =
        table === "crm.crm_changes" ? "source_agent_run_id" : "agent_run_id";
      await client.query(
        `DELETE FROM ${table}
          WHERE workspace_id = $1::uuid
            AND ${runColumn} = ANY($2::uuid[])`,
        [workspaceA, runIds],
      );
    }
    await client.query(
      `UPDATE crm.contact_field_values
          SET source_agent_run_id = NULL
        WHERE workspace_id = $1::uuid
          AND source_agent_run_id = ANY($2::uuid[])`,
      [workspaceA, runIds],
    );
    await client.query(
      `UPDATE agent_runtime.agent_runs
          SET output_message_id = NULL
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [workspaceA, runIds],
    );
    await client.query(
      `UPDATE conversation.messages
          SET producer_agent_run_id = NULL
        WHERE workspace_id = $1::uuid
          AND producer_agent_run_id = ANY($2::uuid[])`,
      [workspaceA, runIds],
    );
    await client.query(
      `DELETE FROM agent_runtime.agent_runs
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [workspaceA, runIds],
    );
    await client.query(
      `DELETE FROM conversation.messages
        WHERE workspace_id = $1::uuid AND conversation_id = $2::uuid`,
      [workspaceA, conversationId],
    );
    await client.query(
      `DELETE FROM conversation.conversations
        WHERE workspace_id = $1::uuid AND conversation_id = $2::uuid`,
      [workspaceA, conversationId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

function requireTraceRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireTraceRecords(
  value: unknown,
  label: string,
): readonly Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  return value.map((item, index) =>
    requireTraceRecord(item, `${label}[${String(index)}]`),
  );
}

function findTraceRoute(
  routes: readonly Record<string, unknown>[],
  sourceType: string,
): Record<string, unknown> {
  const route = routes.find(
    (candidate) => candidate["sourceType"] === sourceType,
  );
  if (route === undefined) {
    throw new TypeError(`Missing ${sourceType} context route`);
  }
  return route;
}
