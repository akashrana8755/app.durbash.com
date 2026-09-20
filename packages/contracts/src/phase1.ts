import { Type, type Static } from "@sinclair/typebox";

import { IsoTimestampSchema, UuidSchema } from "./common.js";

const NullableStringSchema = Type.Union([Type.String(), Type.Null()]);

export const CONTACT_LIST_DEFAULT_LIMIT = 100;
export const CONTACT_LIST_MAX_LIMIT = 100;
export const CONVERSATION_LIST_DEFAULT_LIMIT = 100;
export const CONVERSATION_LIST_MAX_LIMIT = 100;
export const CONVERSATION_MESSAGES_DEFAULT_LIMIT = 500;
export const CONVERSATION_MESSAGES_MAX_LIMIT = 500;

/**
 * Cursors are opaque, URL-safe, signed application tokens. The schema only
 * admits their transport shape; signature, version, resource, and tenant
 * binding are verified by the application cursor codec.
 */
export const PageCursorSchema = Type.String({
  minLength: 3,
  maxLength: 1024,
  pattern: "^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$",
});

function listQuerySchema(maximumPattern: string) {
  return Type.Object(
    {
      limit: Type.Optional(Type.String({ pattern: maximumPattern })),
      cursor: Type.Optional(PageCursorSchema),
    },
    { additionalProperties: false },
  );
}

const LIMIT_100_PATTERN = "^(?:[1-9]|[1-9][0-9]|100)$";
const LIMIT_500_PATTERN = "^(?:[1-9]|[1-9][0-9]|[1-4][0-9]{2}|500)$";

export const ContactListQuerySchema = listQuerySchema(LIMIT_100_PATTERN);
export const ConversationListQuerySchema = listQuerySchema(LIMIT_100_PATTERN);
export const ConversationMessagesQuerySchema =
  listQuerySchema(LIMIT_500_PATTERN);

export const ContactFieldSchema = Type.Object(
  {
    key: Type.String({ minLength: 1, maxLength: 80 }),
    value: Type.Unknown(),
    classification: Type.Union([
      Type.Literal("OBSERVED"),
      Type.Literal("INFERRED"),
      Type.Literal("CONFIRMED"),
    ]),
    confidence: Type.Number({ minimum: 0, maximum: 1 }),
    version: Type.Integer({ minimum: 1 }),
  },
  { additionalProperties: false },
);

export const ContactSummarySchema = Type.Object(
  {
    contactId: UuidSchema,
    displayName: Type.String({ minLength: 1 }),
    status: Type.Union([
      Type.Literal("ACTIVE"),
      Type.Literal("ARCHIVED"),
      Type.Literal("BLOCKED"),
    ]),
    version: Type.Integer({ minimum: 1 }),
    fields: Type.Array(ContactFieldSchema),
    opportunity: Type.Union([
      Type.Object(
        {
          opportunityId: UuidSchema,
          stageCode: Type.String({ minLength: 1, maxLength: 40 }),
          version: Type.Integer({ minimum: 1 }),
        },
        { additionalProperties: false },
      ),
      Type.Null(),
    ]),
    createdAt: IsoTimestampSchema,
    updatedAt: IsoTimestampSchema,
  },
  { additionalProperties: false },
);

export const ContactListResponseSchema = Type.Object(
  {
    contacts: Type.Array(ContactSummarySchema),
    truncated: Type.Boolean(),
    nextCursor: Type.Union([PageCursorSchema, Type.Null()]),
  },
  { additionalProperties: false },
);

export const CreateConversationRequestSchema = Type.Object(
  {
    contactId: UuidSchema,
    agentId: UuidSchema,
  },
  { additionalProperties: false },
);

export const ConversationStatusSchema = Type.Union([
  Type.Literal("OPEN"),
  Type.Literal("WAITING_CUSTOMER"),
  Type.Literal("WAITING_INTERNAL"),
  Type.Literal("RESOLVED"),
  Type.Literal("ARCHIVED"),
  Type.Literal("BLOCKED"),
]);

export const ConversationOwnerSchema = Type.Union([
  Type.Literal("AI"),
  Type.Literal("HUMAN"),
  Type.Literal("UNASSIGNED"),
  Type.Literal("HYBRID"),
]);

export const ConversationSummarySchema = Type.Object(
  {
    conversationId: UuidSchema,
    contactId: UuidSchema,
    agentId: UuidSchema,
    channel: Type.Union([Type.Literal("LOCAL"), Type.Literal("SMS")]),
    status: ConversationStatusSchema,
    owner: ConversationOwnerSchema,
    version: Type.Integer({ minimum: 1 }),
    createdAt: IsoTimestampSchema,
    updatedAt: IsoTimestampSchema,
  },
  { additionalProperties: false },
);

export const ConversationListResponseSchema = Type.Object(
  {
    conversations: Type.Array(ConversationSummarySchema),
    truncated: Type.Boolean(),
    nextCursor: Type.Union([PageCursorSchema, Type.Null()]),
  },
  { additionalProperties: false },
);

export const CreateConversationResponseSchema = Type.Object(
  {
    conversation: ConversationSummarySchema,
    replayed: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const AcceptMessageRequestSchema = Type.Object(
  {
    clientMessageId: Type.String({
      minLength: 1,
      maxLength: 128,
      pattern: "\\S",
    }),
    text: Type.String({ minLength: 1, maxLength: 8192, pattern: "\\S" }),
  },
  { additionalProperties: false },
);

export const AgentRunStatusSchema = Type.Union([
  Type.Literal("CREATED"),
  Type.Literal("PREPARING"),
  Type.Literal("CONTEXT_READY"),
  Type.Literal("MODEL_RUNNING"),
  Type.Literal("TOOL_REQUESTED"),
  Type.Literal("TOOL_RUNNING"),
  Type.Literal("FINALIZING"),
  Type.Literal("COMPLETED"),
  Type.Literal("FAILED"),
  Type.Literal("LIMIT_REACHED"),
  Type.Literal("ESCALATED"),
  Type.Literal("CANCELLED"),
]);

export const AcceptMessageResponseSchema = Type.Object(
  {
    messageId: UuidSchema,
    agentRunId: UuidSchema,
    status: AgentRunStatusSchema,
    replayed: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const MessageDeliveryStatusSchema = Type.Union([
  Type.Literal("PENDING"),
  Type.Literal("SENDING"),
  Type.Literal("SENT"),
  Type.Literal("DELIVERED"),
  Type.Literal("READ"),
  Type.Literal("FAILED"),
  Type.Literal("SUPPRESSED"),
  Type.Literal("CANCELLED"),
  Type.Literal("RECONCILIATION_REQUIRED"),
]);

export const ConversationMessageSchema = Type.Object(
  {
    messageId: UuidSchema,
    conversationId: UuidSchema,
    direction: Type.Union([
      Type.Literal("INBOUND"),
      Type.Literal("OUTBOUND"),
      Type.Literal("INTERNAL"),
    ]),
    authorType: Type.Union([
      Type.Literal("CONTACT"),
      Type.Literal("AGENT"),
      Type.Literal("HUMAN"),
      Type.Literal("SYSTEM"),
    ]),
    text: Type.String(),
    sequence: Type.Integer({ minimum: 1 }),
    agentRunId: Type.Union([UuidSchema, Type.Null()]),
    deliveryStatus: Type.Union([MessageDeliveryStatusSchema, Type.Null()]),
    providerMessageId: Type.Union([
      Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9]+$" }),
      Type.Null(),
    ]),
    createdAt: IsoTimestampSchema,
  },
  { additionalProperties: false },
);

export const ConversationMessagesResponseSchema = Type.Object(
  {
    messages: Type.Array(ConversationMessageSchema),
    truncated: Type.Boolean(),
    nextCursor: Type.Union([PageCursorSchema, Type.Null()]),
  },
  { additionalProperties: false },
);

export const AgentRunResponseSchema = Type.Object(
  {
    agentRunId: UuidSchema,
    conversationId: UuidSchema,
    inputMessageId: UuidSchema,
    outputMessageId: Type.Union([UuidSchema, Type.Null()]),
    status: AgentRunStatusSchema,
    version: Type.Integer({ minimum: 1 }),
    modelCalls: Type.Integer({ minimum: 0 }),
    toolCalls: Type.Integer({ minimum: 0 }),
    totalSteps: Type.Integer({ minimum: 0 }),
    failureCode: NullableStringSchema,
    statePolicyVersion: Type.Integer({ minimum: 0 }),
    stateProcessingStatus: Type.Union([
      Type.Literal("NOT_REQUESTED"),
      Type.Literal("PENDING"),
      Type.Literal("RUNNING"),
      Type.Literal("COMPLETED"),
      Type.Literal("FAILED"),
      Type.Literal("SKIPPED"),
    ]),
    stateProcessedAt: Type.Union([IsoTimestampSchema, Type.Null()]),
    createdAt: IsoTimestampSchema,
    startedAt: Type.Union([IsoTimestampSchema, Type.Null()]),
    completedAt: Type.Union([IsoTimestampSchema, Type.Null()]),
  },
  { additionalProperties: false },
);

const TraceRecordSchema = Type.Record(Type.String(), Type.Unknown());

export const ContextItemTraceSchema = Type.Object(
  {
    context_build_id: UuidSchema,
    ordinal: Type.Integer({ minimum: 0 }),
    section: Type.String({ minLength: 1 }),
    source_type: Type.Union([
      Type.Literal("SYSTEM_POLICY"),
      Type.Literal("AGENT_CONFIG"),
      Type.Literal("CONVERSATION"),
      Type.Literal("CRM"),
      Type.Literal("MEMORY"),
      Type.Literal("KNOWLEDGE"),
      Type.Literal("TOOL_DEFINITION"),
      Type.Literal("TOOL_RESULT"),
    ]),
    source_id: Type.String({ minLength: 1 }),
    authority: Type.Union([
      Type.Literal("SYSTEM"),
      Type.Literal("AUTHORITATIVE"),
      Type.Literal("CURATED"),
      Type.Literal("USER_PROVIDED"),
      Type.Literal("DERIVED"),
    ]),
    freshness: Type.Union([
      Type.Literal("CURRENT"),
      Type.Literal("RECENT"),
      Type.Literal("HISTORICAL"),
      Type.Literal("UNKNOWN"),
    ]),
    confidence: Type.Number({ minimum: 0, maximum: 1 }),
    sensitivity: Type.Union([
      Type.Literal("PUBLIC"),
      Type.Literal("INTERNAL"),
      Type.Literal("CONFIDENTIAL"),
      Type.Literal("RESTRICTED"),
    ]),
    token_estimate: Type.Integer({ minimum: 0 }),
    selected: Type.Boolean(),
    exclusion_reason: NullableStringSchema,
    provenance: TraceRecordSchema,
    utility_score: Type.Number({ minimum: 0, maximum: 1 }),
    ranking_signals: TraceRecordSchema,
    dedupe_key: NullableStringSchema,
    fact_key: NullableStringSchema,
    fact_value_hash: Type.Union([
      Type.String({ pattern: "^[0-9a-f]{64}$" }),
      Type.Null(),
    ]),
    supporting_provenance: Type.Array(Type.Unknown()),
    conflict_keys: Type.Array(Type.String()),
    created_at: IsoTimestampSchema,
  },
  { additionalProperties: false },
);

export const AgentRunTraceResponseSchema = Type.Object(
  {
    run: AgentRunResponseSchema,
    events: Type.Array(TraceRecordSchema),
    contextBuilds: Type.Array(TraceRecordSchema),
    contextItems: Type.Array(ContextItemTraceSchema),
    modelInvocations: Type.Array(TraceRecordSchema),
    toolExecutions: Type.Array(TraceRecordSchema),
    toolExecutionEvents: Type.Array(TraceRecordSchema),
    crmChanges: Type.Array(TraceRecordSchema),
    crmFieldCandidates: Type.Array(TraceRecordSchema),
    retrievalRuns: Type.Array(TraceRecordSchema),
    memoryCandidates: Type.Array(TraceRecordSchema),
    stateProcessingRuns: Type.Array(TraceRecordSchema),
  },
  { additionalProperties: false },
);

export const IdempotencyHeaderSchema = Type.Object(
  {
    "idempotency-key": Type.String({ minLength: 1, maxLength: 128 }),
  },
  { additionalProperties: true },
);

export type ContactField = Static<typeof ContactFieldSchema>;
export type ContactSummary = Static<typeof ContactSummarySchema>;
export type ContactListQuery = Static<typeof ContactListQuerySchema>;
export type ContactListResponse = Static<typeof ContactListResponseSchema>;
export type CreateConversationRequest = Static<
  typeof CreateConversationRequestSchema
>;
export type ConversationSummary = Static<typeof ConversationSummarySchema>;
export type ConversationListQuery = Static<typeof ConversationListQuerySchema>;
export type ConversationListResponse = Static<
  typeof ConversationListResponseSchema
>;
export type CreateConversationResponse = Static<
  typeof CreateConversationResponseSchema
>;
export type AcceptMessageRequest = Static<typeof AcceptMessageRequestSchema>;
export type AcceptMessageResponse = Static<typeof AcceptMessageResponseSchema>;
export type ConversationMessage = Static<typeof ConversationMessageSchema>;
export type MessageDeliveryStatus = Static<typeof MessageDeliveryStatusSchema>;
export type ConversationMessagesQuery = Static<
  typeof ConversationMessagesQuerySchema
>;
export type ConversationMessagesResponse = Static<
  typeof ConversationMessagesResponseSchema
>;
export type AgentRunStatus = Static<typeof AgentRunStatusSchema>;
export type AgentRunResponse = Static<typeof AgentRunResponseSchema>;
export type ContextItemTrace = Static<typeof ContextItemTraceSchema>;
export type AgentRunTraceResponse = Static<typeof AgentRunTraceResponseSchema>;
