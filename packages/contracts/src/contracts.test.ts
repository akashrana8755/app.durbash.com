import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";

import {
  AcceptMessageRequestSchema,
  ContactListQuerySchema,
  AgentRunTraceResponseSchema,
  ContactListResponseSchema,
  ConversationMessageSchema,
  ConversationMessagesQuerySchema,
  ConversationSummarySchema,
  ContextItemTraceSchema,
  EmptyQuerySchema,
  ErrorEnvelopeSchema,
  EventEnvelopeSchema,
  WhoAmIResponseSchema,
} from "./index.js";

describe("HTTP contracts", () => {
  it("closes query-free endpoints against caller-selected tenant scope", () => {
    expect(Value.Check(EmptyQuerySchema, {})).toBe(true);
    expect(
      Value.Check(EmptyQuerySchema, {
        workspaceId: "00000000-0000-7000-8000-000000000001",
      }),
    ).toBe(false);
  });

  it("requires bounded list responses to disclose truncation", () => {
    expect(
      Value.Check(ContactListResponseSchema, {
        contacts: [],
        truncated: false,
        nextCursor: null,
      }),
    ).toBe(true);
    expect(Value.Check(ContactListResponseSchema, { contacts: [] })).toBe(
      false,
    );
    expect(
      Value.Check(ContactListResponseSchema, {
        contacts: [],
        truncated: false,
      }),
    ).toBe(false);
  });

  it("bounds product pagination and keeps tenant selectors out of the query", () => {
    expect(Value.Check(ContactListQuerySchema, {})).toBe(true);
    expect(Value.Check(ContactListQuerySchema, { limit: "1" })).toBe(true);
    expect(Value.Check(ContactListQuerySchema, { limit: "100" })).toBe(true);
    expect(Value.Check(ContactListQuerySchema, { limit: "0" })).toBe(false);
    expect(Value.Check(ContactListQuerySchema, { limit: "101" })).toBe(false);
    expect(Value.Check(ConversationMessagesQuerySchema, { limit: "500" })).toBe(
      true,
    );
    expect(Value.Check(ConversationMessagesQuerySchema, { limit: "501" })).toBe(
      false,
    );
    expect(
      Value.Check(ContactListQuerySchema, {
        workspaceId: "00000000-0000-7000-8000-000000000001",
      }),
    ).toBe(false);
  });

  it("keeps the public error envelope closed", () => {
    const error = {
      error: {
        code: "VALIDATION_FAILED",
        message: "The request is invalid",
        retryable: false,
        requestId: "00000000-0000-7000-8000-000000000001",
      },
    };
    expect(Value.Check(ErrorEnvelopeSchema, error)).toBe(true);
    expect(
      Value.Check(ErrorEnvelopeSchema, {
        ...error,
        workspaceId: "00000000-0000-7000-8000-000000000002",
      }),
    ).toBe(false);
  });

  it("rejects unknown identity properties", () => {
    expect(
      Value.Check(WhoAmIResponseSchema, {
        requestId: "00000000-0000-7000-8000-000000000001",
        traceId: "00000000-0000-7000-8000-000000000002",
        workspaceId: "00000000-0000-7000-8000-000000000003",
        principalId: "00000000-0000-7000-8000-000000000004",
        principalType: "HUMAN",
        authenticationMethod: "DEV_JWT",
        membershipRole: "OWNER",
        grantedPermissions: [],
        permissionsVersion: 1,
        injected: true,
      }),
    ).toBe(false);
  });

  it("recognizes federated OIDC actor attribution", () => {
    expect(
      Value.Check(WhoAmIResponseSchema, {
        requestId: "00000000-0000-7000-8000-000000000001",
        traceId: "00000000-0000-7000-8000-000000000002",
        workspaceId: "00000000-0000-7000-8000-000000000003",
        principalId: "00000000-0000-7000-8000-000000000004",
        principalType: "HUMAN",
        authenticationMethod: "OIDC",
        membershipRole: "OWNER",
        grantedPermissions: [],
        permissionsVersion: 1,
      }),
    ).toBe(true);
  });

  it("accepts a complete versioned event envelope", () => {
    expect(
      Value.Check(EventEnvelopeSchema, {
        eventId: "00000000-0000-7000-8000-000000000001",
        workspaceId: "00000000-0000-7000-8000-000000000002",
        eventType: "foundation.probe.accepted",
        eventVersion: 1,
        aggregateType: "foundation_probe",
        aggregateId: "00000000-0000-7000-8000-000000000003",
        aggregateVersion: 1,
        occurredAt: "2026-08-31T12:34:56.789Z",
        payload: { jobId: "00000000-0000-7000-8000-000000000003" },
        traceId: "00000000-0000-7000-8000-000000000004",
        correlationId: "request-1",
      }),
    ).toBe(true);
  });

  it("rejects malformed event identifiers and timestamps", () => {
    expect(
      Value.Check(EventEnvelopeSchema, {
        eventId: "not-a-uuid",
        workspaceId: "00000000-0000-7000-8000-000000000002",
        eventType: "foundation.probe.accepted",
        eventVersion: 1,
        aggregateType: "foundation_probe",
        aggregateId: "aggregate-1",
        aggregateVersion: 1,
        occurredAt: "not-a-timestamp",
        payload: {},
        traceId: "00000000-0000-7000-8000-000000000004",
        correlationId: "request-1",
      }),
    ).toBe(false);
  });

  it("bounds local conversation messages and rejects tenant selectors", () => {
    expect(
      Value.Check(AcceptMessageRequestSchema, {
        clientMessageId: "browser-message-1",
        text: "Can we see that property Sunday?",
      }),
    ).toBe(true);
    expect(
      Value.Check(AcceptMessageRequestSchema, {
        clientMessageId: "browser-message-1",
        text: "hello",
        workspaceId: "00000000-0000-7000-8000-000000000001",
      }),
    ).toBe(false);
  });

  it("projects SMS conversations and delivery state without exposing provider payloads", () => {
    expect(
      Value.Check(ConversationSummarySchema, {
        conversationId: "00000000-0000-7000-8000-000000000001",
        contactId: "00000000-0000-7000-8000-000000000002",
        agentId: "00000000-0000-7000-8000-000000000003",
        channel: "SMS",
        status: "WAITING_CUSTOMER",
        owner: "AI",
        version: 2,
        createdAt: "2026-09-04T12:00:00.000Z",
        updatedAt: "2026-09-04T12:00:01.000Z",
      }),
    ).toBe(true);

    const delivered = {
      messageId: "00000000-0000-7000-8000-000000000004",
      conversationId: "00000000-0000-7000-8000-000000000001",
      direction: "OUTBOUND",
      authorType: "AGENT",
      text: "Your viewing is confirmed.",
      sequence: 2,
      agentRunId: "00000000-0000-7000-8000-000000000005",
      deliveryStatus: "DELIVERED",
      providerMessageId: "SM00000000000000000000000000000001",
      createdAt: "2026-09-04T12:00:00.000Z",
    };
    expect(Value.Check(ConversationMessageSchema, delivered)).toBe(true);
    expect(
      Value.Check(ConversationMessageSchema, {
        ...delivered,
        rawProviderPayload: { Body: "must not be projected" },
      }),
    ).toBe(false);
    expect(
      Value.Check(ConversationMessageSchema, {
        ...delivered,
        providerMessageId: "SM id with spaces",
      }),
    ).toBe(false);
  });

  it("accepts safe context trace metadata and rejects stored content projections", () => {
    const trace = {
      context_build_id: "00000000-0000-7000-8000-000000000001",
      ordinal: 0,
      section: "crm",
      source_type: "CRM",
      source_id: "contact:1",
      authority: "AUTHORITATIVE",
      freshness: "CURRENT",
      confidence: 1,
      sensitivity: "CONFIDENTIAL",
      token_estimate: 12,
      selected: true,
      exclusion_reason: null,
      provenance: { module: "crm", entityType: "contact" },
      utility_score: 0.9,
      ranking_signals: { authority: 1, freshness: 1 },
      dedupe_key: "crm:contact:1",
      fact_key: "contact.budget",
      fact_value_hash: "a".repeat(64),
      supporting_provenance: [],
      conflict_keys: [],
      created_at: "2026-08-31T12:34:56.789Z",
    };

    expect(Value.Check(ContextItemTraceSchema, trace)).toBe(true);
    expect(
      Value.Check(ContextItemTraceSchema, {
        ...trace,
        content_projection: { content: "must not leave storage" },
      }),
    ).toBe(false);
  });

  it("requires append-only tool execution events in run traces", () => {
    const response = {
      run: {
        agentRunId: "00000000-0000-7000-8000-000000000001",
        conversationId: "00000000-0000-7000-8000-000000000002",
        inputMessageId: "00000000-0000-7000-8000-000000000003",
        outputMessageId: null,
        status: "MODEL_RUNNING",
        version: 1,
        modelCalls: 1,
        toolCalls: 0,
        totalSteps: 1,
        failureCode: null,
        statePolicyVersion: 1,
        stateProcessingStatus: "PENDING",
        stateProcessedAt: null,
        createdAt: "2026-08-31T12:34:56.789Z",
        startedAt: "2026-08-31T12:34:56.789Z",
        completedAt: null,
      },
      events: [],
      contextBuilds: [],
      contextItems: [],
      modelInvocations: [],
      toolExecutions: [],
      toolExecutionEvents: [
        { event_type: "ATTEMPT", attempt_number: 1, detail: {} },
      ],
      crmChanges: [],
      crmFieldCandidates: [],
      retrievalRuns: [],
      memoryCandidates: [],
      stateProcessingRuns: [],
    };

    expect(Value.Check(AgentRunTraceResponseSchema, response)).toBe(true);
    const incomplete: Record<string, unknown> = { ...response };
    delete incomplete["toolExecutionEvents"];
    expect(Value.Check(AgentRunTraceResponseSchema, incomplete)).toBe(false);
  });
});
