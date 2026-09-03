import { Type, type Static } from "@sinclair/typebox";

import { IsoTimestampSchema, UuidSchema } from "./common.js";

export const WhoAmIResponseSchema = Type.Object(
  {
    requestId: UuidSchema,
    traceId: UuidSchema,
    workspaceId: UuidSchema,
    principalId: UuidSchema,
    principalType: Type.Union([Type.Literal("HUMAN"), Type.Literal("SERVICE")]),
    authenticationMethod: Type.Union([
      Type.Literal("DEV_JWT"),
      Type.Literal("OIDC"),
      Type.Literal("API_KEY"),
      Type.Literal("WEBHOOK"),
    ]),
    membershipRole: Type.Union([
      Type.Literal("OWNER"),
      Type.Literal("OPERATOR"),
      Type.Literal("SERVICE"),
    ]),
    grantedPermissions: Type.Array(Type.String()),
    permissionsVersion: Type.Integer({ minimum: 1 }),
  },
  { additionalProperties: false },
);

export const AgentSummarySchema = Type.Object(
  {
    agentId: UuidSchema,
    displayName: Type.String({ minLength: 1, maxLength: 120 }),
    status: Type.Union([
      Type.Literal("DRAFT"),
      Type.Literal("ACTIVE"),
      Type.Literal("SUSPENDED"),
    ]),
    currentConfigVersion: Type.Integer({ minimum: 1 }),
    version: Type.Integer({ minimum: 1 }),
    createdAt: IsoTimestampSchema,
    updatedAt: IsoTimestampSchema,
  },
  { additionalProperties: false },
);

export const AgentListResponseSchema = Type.Object(
  {
    agents: Type.Array(AgentSummarySchema),
  },
  { additionalProperties: false },
);

export const FoundationStatusResponseSchema = Type.Object(
  {
    workspaceId: UuidSchema,
    databaseRole: Type.String(),
    workerEnabled: Type.Boolean(),
    outboxDispatcherEnabled: Type.Boolean(),
    queuedJobs: Type.Integer({ minimum: 0 }),
    runningJobs: Type.Integer({ minimum: 0 }),
    deadLetterJobs: Type.Integer({ minimum: 0 }),
    pendingOutboxEvents: Type.Integer({ minimum: 0 }),
    processingOutboxEvents: Type.Integer({ minimum: 0 }),
    deadLetterOutboxEvents: Type.Integer({ minimum: 0 }),
    oldestQueuedJobAt: Type.Union([IsoTimestampSchema, Type.Null()]),
    oldestPendingOutboxEventAt: Type.Union([IsoTimestampSchema, Type.Null()]),
    migrationVersion: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  },
  { additionalProperties: false },
);

export const FoundationProbeRequestSchema = Type.Object(
  {
    idempotencyKey: Type.String({ minLength: 1, maxLength: 128 }),
    value: Type.String({ minLength: 1, maxLength: 256 }),
  },
  { additionalProperties: false },
);

export const FoundationProbeResponseSchema = Type.Object(
  {
    resultReference: UuidSchema,
    replayed: Type.Boolean(),
  },
  { additionalProperties: false },
);

export type WhoAmIResponse = Static<typeof WhoAmIResponseSchema>;
export type AgentSummary = Static<typeof AgentSummarySchema>;
export type AgentListResponse = Static<typeof AgentListResponseSchema>;
export type FoundationStatusResponse = Static<
  typeof FoundationStatusResponseSchema
>;
export type FoundationProbeRequest = Static<
  typeof FoundationProbeRequestSchema
>;
export type FoundationProbeResponse = Static<
  typeof FoundationProbeResponseSchema
>;
