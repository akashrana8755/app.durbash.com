import { Type, type Static } from "@sinclair/typebox";

import { IsoTimestampSchema } from "./common.js";
import { RuntimeLifecycleStateSchema } from "./health.js";

export const OperationalStatusResponseSchema = Type.Object(
  {
    lifecycle: RuntimeLifecycleStateSchema,
    workerConfigured: Type.Boolean(),
    outboxDispatcherConfigured: Type.Boolean(),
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

export type OperationalStatusResponse = Static<
  typeof OperationalStatusResponseSchema
>;
