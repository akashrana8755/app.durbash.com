import { sql } from "kysely";

import type { AuthenticationMethod, TenantScope } from "@durbash/shared";

import type { FoundationEffects } from "../foundation-probe.js";
import { tenantDatabase } from "./database.js";

export class PostgresFoundationEffects implements FoundationEffects {
  constructor(
    private readonly options: {
      readonly jobMaxAttempts: number;
      readonly outboxMaxAttempts: number;
    },
  ) {}

  async create(
    scope: TenantScope,
    input: {
      readonly jobId: string;
      readonly eventId: string;
      readonly requestHash: string;
      readonly traceId: string;
      readonly correlationId: string;
      readonly actorType: "HUMAN" | "SERVICE";
      readonly actorPrincipalId: string;
      readonly authenticationMethod: AuthenticationMethod;
    },
  ): Promise<void> {
    const database = tenantDatabase(scope);
    await sql`
      INSERT INTO infra.jobs (
        workspace_id,
        job_id,
        queue_name,
        partition_key,
        job_type,
        payload_version,
        payload,
        dedupe_key,
        max_attempts
      ) VALUES (
        ${scope.workspaceId}::uuid,
        ${input.jobId}::uuid,
        'foundation',
        'foundation-probe',
        'foundation.noop',
        1,
        ${JSON.stringify({ requestHash: input.requestHash })}::jsonb,
        ${`foundation.probe@1:${input.jobId}`},
        ${this.options.jobMaxAttempts}
      )
    `.execute(database);
    await sql`
      INSERT INTO infra.outbox_events (
        workspace_id,
        event_id,
        event_version,
        event_type,
        aggregate_type,
        aggregate_id,
        aggregate_version,
        trace_id,
        correlation_id,
        payload,
        dedupe_key,
        max_attempts
      ) VALUES (
        ${scope.workspaceId}::uuid,
        ${input.eventId}::uuid,
        1,
        'foundation.probe.accepted',
        'foundation_probe',
        ${input.jobId},
        1,
        ${input.traceId},
        ${input.correlationId},
        ${JSON.stringify({ jobId: input.jobId })}::jsonb,
        ${`foundation.probe.accepted:${input.eventId}`},
        ${this.options.outboxMaxAttempts}
      )
    `.execute(database);
    await sql`
      INSERT INTO audit.audit_events (
        workspace_id,
        actor_type,
        actor_principal_id,
        action,
        target_type,
        target_id,
        request_id,
        correlation_id,
        after_state,
        metadata
      ) VALUES (
        ${scope.workspaceId}::uuid,
        ${input.actorType},
        ${input.actorPrincipalId}::uuid,
        'foundation.probe.accepted',
        'foundation_probe',
        ${input.jobId},
        ${input.correlationId},
        ${input.correlationId},
        ${JSON.stringify({ status: "ACCEPTED", jobId: input.jobId })}::jsonb,
        ${JSON.stringify({
          authenticationMethod: input.authenticationMethod,
          traceId: input.traceId,
        })}::jsonb
      )
    `.execute(database);
  }
}
