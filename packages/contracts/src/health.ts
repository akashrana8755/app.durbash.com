import { Type, type Static } from "@sinclair/typebox";

import { IsoTimestampSchema } from "./common.js";

export const RuntimeLifecycleStateSchema = Type.Union([
  Type.Literal("STARTING"),
  Type.Literal("READY"),
  Type.Literal("DRAINING"),
  Type.Literal("STOPPED"),
  Type.Literal("FAILED"),
]);

export const LiveResponseSchema = Type.Object(
  {
    status: Type.Literal("live"),
    service: Type.Literal("durbash-kernel"),
    lifecycle: RuntimeLifecycleStateSchema,
    now: IsoTimestampSchema,
  },
  { additionalProperties: false },
);

export const ReadyResponseSchema = Type.Object(
  {
    status: Type.Union([Type.Literal("ready"), Type.Literal("not_ready")]),
    database: Type.Union([Type.Literal("up"), Type.Literal("down")]),
    migrations: Type.Union([
      Type.Literal("current"),
      Type.Literal("pending"),
      Type.Literal("unknown"),
    ]),
    runtimeRoleSafe: Type.Boolean(),
    lifecycle: RuntimeLifecycleStateSchema,
    acceptingRequests: Type.Boolean(),
    now: IsoTimestampSchema,
  },
  { additionalProperties: false },
);

export type LiveResponse = Static<typeof LiveResponseSchema>;
export type ReadyResponse = Static<typeof ReadyResponseSchema>;
