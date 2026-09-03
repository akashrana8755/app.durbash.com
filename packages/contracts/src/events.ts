import { Type, type Static } from "@sinclair/typebox";

import { IsoTimestampSchema, UuidSchema } from "./common.js";

export const EventEnvelopeSchema = Type.Object(
  {
    eventId: UuidSchema,
    workspaceId: UuidSchema,
    eventType: Type.String({ minLength: 1 }),
    eventVersion: Type.Integer({ minimum: 1 }),
    aggregateType: Type.String({ minLength: 1 }),
    aggregateId: Type.String({ minLength: 1 }),
    aggregateVersion: Type.Integer({ minimum: 1 }),
    occurredAt: IsoTimestampSchema,
    payload: Type.Record(Type.String(), Type.Unknown()),
    traceId: UuidSchema,
    correlationId: Type.String({ minLength: 1 }),
    causationId: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);

export type EventEnvelopeContract = Static<typeof EventEnvelopeSchema>;
