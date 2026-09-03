import { sql } from "kysely";

import {
  applicationFailure,
  eventId,
  jobId,
  traceId,
  workspaceId,
  type EventId,
  type JobId,
  type TenantScope,
  type WorkspaceId,
} from "@durbash/shared";

import type { ClaimedJob } from "../jobs/contracts.js";
import type { ClaimedOutboxEvent } from "../outbox/contracts.js";
import { tenantDatabase, type PostgresConnection } from "./database.js";

interface JobRow {
  workspace_id: string;
  job_id: string;
  queue_name: string;
  job_type: string;
  partition_key: string;
  payload_version: number;
  payload: Record<string, unknown>;
  attempt_count: number;
  lease_owner: string;
  lease_version: string | number;
  lease_until: Date;
}

interface OutboxRow {
  workspace_id: string;
  event_id: string;
  event_type: string;
  event_version: number;
  aggregate_type: string;
  aggregate_id: string;
  aggregate_version: string | number;
  occurred_at: Date;
  trace_id: string;
  correlation_id: string;
  causation_id: string | null;
  payload: Record<string, unknown>;
  attempt_count: number;
  lease_owner: string;
  lease_version: string | number;
  lease_until: Date;
}

function mapClaimedJob(row: JobRow): ClaimedJob {
  return {
    workspaceId: workspaceId(row.workspace_id),
    jobId: jobId(row.job_id),
    queueName: row.queue_name,
    jobType: row.job_type,
    partitionKey: row.partition_key,
    payloadVersion: row.payload_version,
    payload: Object.freeze(row.payload),
    attemptCount: row.attempt_count,
    leaseOwner: row.lease_owner,
    leaseVersion: Number(row.lease_version),
    leaseUntil: row.lease_until,
  };
}

function mapClaimedOutboxEvent(row: OutboxRow): ClaimedOutboxEvent {
  return {
    workspaceId: workspaceId(row.workspace_id),
    eventId: eventId(row.event_id),
    eventType: row.event_type,
    eventVersion: row.event_version,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    aggregateVersion: Number(row.aggregate_version),
    occurredAt: row.occurred_at.toISOString(),
    traceId: traceId(row.trace_id),
    correlationId: row.correlation_id,
    ...(row.causation_id === null ? {} : { causationId: row.causation_id }),
    payload: Object.freeze(row.payload),
    attemptCount: row.attempt_count,
    leaseOwner: row.lease_owner,
    leaseVersion: Number(row.lease_version),
    leaseUntil: row.lease_until,
  };
}

export class PostgresWorkQueue {
  constructor(private readonly connection: PostgresConnection) {}

  async claimJobs(input: {
    readonly workerId: string;
    readonly queueName: string;
    readonly batchSize: number;
    readonly leaseMs: number;
  }): Promise<readonly ClaimedJob[]> {
    const result = await sql<JobRow>`
      SELECT *
      FROM infra.claim_jobs(
        ${input.workerId},
        ${input.queueName},
        ${input.batchSize},
        ${input.leaseMs} * interval '1 millisecond'
      )
    `.execute(this.connection.database);
    return result.rows.map(mapClaimedJob);
  }

  async claimJobById(input: {
    readonly workerId: string;
    readonly queueName: string;
    readonly workspaceId: WorkspaceId;
    readonly jobId: JobId;
    readonly leaseMs: number;
  }): Promise<ClaimedJob | null> {
    const result = await sql<JobRow>`
      SELECT *
      FROM infra.claim_job_by_id(
        ${input.workerId},
        ${input.queueName},
        ${input.workspaceId}::uuid,
        ${input.jobId}::uuid,
        ${input.leaseMs} * interval '1 millisecond'
      )
    `.execute(this.connection.database);
    const row = result.rows[0];
    return row === undefined ? null : mapClaimedJob(row);
  }

  async claimOutbox(input: {
    readonly workerId: string;
    readonly batchSize: number;
    readonly leaseMs: number;
  }): Promise<readonly ClaimedOutboxEvent[]> {
    const result = await sql<OutboxRow>`
      SELECT *
      FROM infra.claim_outbox_events(
        ${input.workerId},
        ${input.batchSize},
        ${input.leaseMs} * interval '1 millisecond'
      )
    `.execute(this.connection.database);
    return result.rows.map(mapClaimedOutboxEvent);
  }

  async claimOutboxById(input: {
    readonly workerId: string;
    readonly workspaceId: WorkspaceId;
    readonly eventId: EventId;
    readonly leaseMs: number;
  }): Promise<ClaimedOutboxEvent | null> {
    const result = await sql<OutboxRow>`
      SELECT *
      FROM infra.claim_outbox_event_by_id(
        ${input.workerId},
        ${input.workspaceId}::uuid,
        ${input.eventId}::uuid,
        ${input.leaseMs} * interval '1 millisecond'
      )
    `.execute(this.connection.database);
    const row = result.rows[0];
    return row === undefined ? null : mapClaimedOutboxEvent(row);
  }

  async completeJob(
    scope: TenantScope,
    job: ClaimedJob,
    result: Readonly<Record<string, unknown>>,
  ): Promise<boolean> {
    const completed = await sql<{ completed: boolean }>`
      SELECT infra.complete_job(
        ${job.workspaceId}::uuid,
        ${job.jobId}::uuid,
        ${job.leaseOwner},
        ${job.leaseVersion}::bigint,
        ${JSON.stringify(result)}::jsonb
      ) AS completed
    `.execute(tenantDatabase(scope));
    return completed.rows[0]?.completed ?? false;
  }

  async failJob(
    scope: TenantScope,
    job: ClaimedJob,
    errorCode: string,
    availableAt: Date,
  ): Promise<boolean> {
    const failed = await sql<{ failed: boolean }>`
      SELECT infra.fail_job(
        ${job.workspaceId}::uuid,
        ${job.jobId}::uuid,
        ${job.leaseOwner},
        ${job.leaseVersion}::bigint,
        ${errorCode},
        ${availableAt}
      ) AS failed
    `.execute(tenantDatabase(scope));
    return failed.rows[0]?.failed ?? false;
  }

  async completeOutbox(
    scope: TenantScope,
    event: ClaimedOutboxEvent,
    input: {
      readonly consumerName: string;
      readonly handlerVersion: number;
      readonly publishReference: string;
    },
  ): Promise<boolean> {
    const database = tenantDatabase(scope);
    await sql`
      INSERT INTO infra.inbox_receipts (
        workspace_id,
        consumer_name,
        message_id,
        status,
        processed_at
      ) VALUES (
        ${event.workspaceId}::uuid,
        ${`${input.consumerName}@${input.handlerVersion}`},
        ${event.eventId},
        'PROCESSED',
        pg_catalog.clock_timestamp()
      )
      ON CONFLICT (workspace_id, consumer_name, message_id) DO NOTHING
    `.execute(database);
    const completed = await sql<{ completed: boolean }>`
      SELECT infra.complete_outbox_event(
        ${event.workspaceId}::uuid,
        ${event.eventId}::uuid,
        ${event.leaseOwner},
        ${event.leaseVersion}::bigint,
        ${input.publishReference}
      ) AS completed
    `.execute(database);
    if (!(completed.rows[0]?.completed ?? false)) {
      // The inbox receipt and outbox transition must commit together. Throwing
      // here rolls back the receipt when another worker owns the current lease.
      throw applicationFailure({
        code: "OUTBOX_LEASE_LOST",
        category: "CONFLICT",
        retryable: true,
        safeMessage: "The outbox lease was lost before completion",
      });
    }
    return true;
  }

  async failOutbox(
    scope: TenantScope,
    event: ClaimedOutboxEvent,
    errorCode: string,
    availableAt: Date,
  ): Promise<boolean> {
    const failed = await sql<{ failed: boolean }>`
      SELECT infra.fail_outbox_event(
        ${event.workspaceId}::uuid,
        ${event.eventId}::uuid,
        ${event.leaseOwner},
        ${event.leaseVersion}::bigint,
        ${errorCode},
        ${availableAt}
      ) AS failed
    `.execute(tenantDatabase(scope));
    return failed.rows[0]?.failed ?? false;
  }
}
