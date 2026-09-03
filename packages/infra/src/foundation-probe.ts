import {
  applicationFailure,
  sha256,
  type ActorContext,
  type Clock,
  type IdGenerator,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";

import type {
  IdempotencyReservation,
  IdempotencyStore,
} from "./idempotency/contracts.js";

export interface FoundationEffects {
  create(
    scope: TenantScope,
    input: {
      readonly jobId: string;
      readonly eventId: string;
      readonly requestHash: string;
      readonly traceId: string;
      readonly correlationId: string;
      readonly actorType: ActorContext["principalType"];
      readonly actorPrincipalId: string;
      readonly authenticationMethod: ActorContext["authenticationMethod"];
    },
  ): Promise<void>;
}

export interface FoundationProbeResult {
  readonly resultReference: string;
  readonly replayed: boolean;
}

export class ExecuteFoundationProbe {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly idempotency: IdempotencyStore,
    private readonly effects: FoundationEffects,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
  ) {}

  execute(
    actor: ActorContext,
    input: { readonly idempotencyKey: string; readonly value: string },
  ): Promise<FoundationProbeResult> {
    const requestHash = sha256({
      operation: "foundation.probe@1",
      value: input.value,
    });
    const leaseOwner = `request:${actor.requestId}`;

    return this.unitOfWork.withActor(actor, async (scope) => {
      const now = this.clock.now();
      const reservation = await this.idempotency.reserve(scope, {
        scope: "foundation.probe@1",
        idempotencyKey: input.idempotencyKey,
        requestHash,
        leaseOwner,
        leaseUntil: new Date(now.getTime() + 30_000),
        expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
      });

      const replay = replayResult(reservation);
      if (replay !== null) return replay;

      const jobId = this.ids.next();
      const eventId = this.ids.next();
      await this.effects.create(scope, {
        jobId,
        eventId,
        requestHash,
        traceId: actor.traceId,
        correlationId: actor.requestId,
        actorType: actor.principalType,
        actorPrincipalId: actor.principalId,
        authenticationMethod: actor.authenticationMethod,
      });
      const completed = await this.idempotency.complete(scope, {
        scope: "foundation.probe@1",
        idempotencyKey: input.idempotencyKey,
        requestHash,
        leaseOwner,
        status: "SUCCEEDED",
        resultReference: jobId,
      });
      if (!completed) {
        throw applicationFailure({
          code: "IDEMPOTENCY_LOST",
          category: "CONFLICT",
          retryable: true,
          safeMessage: "The command lease was lost before completion",
        });
      }

      return { resultReference: jobId, replayed: false };
    });
  }
}

function replayResult(
  reservation: IdempotencyReservation,
): FoundationProbeResult | null {
  switch (reservation.kind) {
    case "ACQUIRED":
      return null;
    case "CONFLICT":
      throw applicationFailure({
        code: "IDEMPOTENCY_CONFLICT",
        category: "CONFLICT",
        retryable: false,
        safeMessage: "The idempotency key was used for a different request",
      });
    case "IN_PROGRESS":
      throw applicationFailure({
        code: "IDEMPOTENCY_IN_PROGRESS",
        category: "CONFLICT",
        retryable: true,
        safeMessage: "The idempotent command is already in progress",
      });
    case "REPLAY": {
      const reference = reservation.record.resultReference;
      if (reference === null) {
        throw applicationFailure({
          code: reservation.record.errorCode ?? "IDEMPOTENT_COMMAND_FAILED",
          category: "CONFLICT",
          retryable: reservation.record.status === "FAILED_RETRYABLE",
          safeMessage: "The earlier command did not produce a result",
        });
      }
      return { resultReference: reference, replayed: true };
    }
  }
}
