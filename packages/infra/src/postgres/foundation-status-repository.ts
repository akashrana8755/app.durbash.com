import { sql } from "kysely";

import { workspaceId, type TenantScope } from "@durbash/shared";

import type {
  FoundationStatus,
  FoundationStatusRepository,
} from "../foundation-status.js";
import { tenantDatabase } from "./database.js";

interface FoundationStatusRow {
  database_role: string;
  queued_jobs: string | number;
  running_jobs: string | number;
  dead_letter_jobs: string | number;
  pending_outbox_events: string | number;
  processing_outbox_events: string | number;
  dead_letter_outbox_events: string | number;
  oldest_queued_job_at: Date | null;
  oldest_pending_outbox_event_at: Date | null;
  migration_version: number | null;
}

export class PostgresFoundationStatusRepository implements FoundationStatusRepository {
  async read(scope: TenantScope): Promise<FoundationStatus> {
    const result = await sql<FoundationStatusRow>`
      SELECT current_user AS database_role,
             (
               SELECT count(*)
               FROM infra.jobs
               WHERE workspace_id = ${scope.workspaceId}::uuid
                 AND (
                   status IN ('QUEUED', 'FAILED')
                   OR (
                     status = 'RUNNING'
                     AND COALESCE(lease_until, '-infinity'::timestamptz)
                         <= pg_catalog.clock_timestamp()
                   )
                 )
             ) AS queued_jobs,
             (
               SELECT count(*)
               FROM infra.jobs
               WHERE workspace_id = ${scope.workspaceId}::uuid
                 AND status = 'RUNNING'
                 AND lease_until > pg_catalog.clock_timestamp()
             ) AS running_jobs,
             (
               SELECT count(*)
               FROM infra.jobs
               WHERE workspace_id = ${scope.workspaceId}::uuid
                 AND status = 'DEAD_LETTER'
             ) AS dead_letter_jobs,
             (
               SELECT min(created_at)
               FROM infra.jobs
               WHERE workspace_id = ${scope.workspaceId}::uuid
                 AND (
                   status IN ('QUEUED', 'FAILED')
                   OR (
                     status = 'RUNNING'
                     AND COALESCE(lease_until, '-infinity'::timestamptz)
                         <= pg_catalog.clock_timestamp()
                   )
                 )
             ) AS oldest_queued_job_at,
             (
               SELECT count(*)
               FROM infra.outbox_events
               WHERE workspace_id = ${scope.workspaceId}::uuid
                 AND (
                   status IN ('PENDING', 'FAILED')
                   OR (
                     status = 'PROCESSING'
                     AND COALESCE(lease_until, '-infinity'::timestamptz)
                         <= pg_catalog.clock_timestamp()
                   )
                 )
             ) AS pending_outbox_events,
             (
               SELECT count(*)
               FROM infra.outbox_events
               WHERE workspace_id = ${scope.workspaceId}::uuid
                 AND status = 'PROCESSING'
                 AND lease_until > pg_catalog.clock_timestamp()
             ) AS processing_outbox_events,
             (
               SELECT count(*)
               FROM infra.outbox_events
               WHERE workspace_id = ${scope.workspaceId}::uuid
                 AND status = 'DEAD_LETTER'
             ) AS dead_letter_outbox_events,
             (
               SELECT min(created_at)
               FROM infra.outbox_events
               WHERE workspace_id = ${scope.workspaceId}::uuid
                 AND (
                   status IN ('PENDING', 'FAILED')
                   OR (
                     status = 'PROCESSING'
                     AND COALESCE(lease_until, '-infinity'::timestamptz)
                         <= pg_catalog.clock_timestamp()
                   )
                 )
             ) AS oldest_pending_outbox_event_at,
             (SELECT max(version)::integer FROM platform.schema_migrations) AS migration_version
    `.execute(tenantDatabase(scope));
    const row = result.rows[0];
    if (row === undefined) {
      throw new Error("Foundation status query returned no row");
    }

    return {
      workspaceId: workspaceId(scope.workspaceId),
      databaseRole: row.database_role,
      queuedJobs: Number(row.queued_jobs),
      runningJobs: Number(row.running_jobs),
      deadLetterJobs: Number(row.dead_letter_jobs),
      pendingOutboxEvents: Number(row.pending_outbox_events),
      processingOutboxEvents: Number(row.processing_outbox_events),
      deadLetterOutboxEvents: Number(row.dead_letter_outbox_events),
      oldestQueuedJobAt: row.oldest_queued_job_at?.toISOString() ?? null,
      oldestPendingOutboxEventAt:
        row.oldest_pending_outbox_event_at?.toISOString() ?? null,
      migrationVersion: row.migration_version,
    };
  }
}
