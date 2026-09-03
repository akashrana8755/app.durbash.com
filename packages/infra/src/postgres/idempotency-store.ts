import { sql } from "kysely";

import type { TenantScope } from "@durbash/shared";

import type {
  IdempotencyRecord,
  IdempotencyReservation,
  IdempotencyStatus,
  IdempotencyStore,
} from "../idempotency/contracts.js";
import { tenantDatabase } from "./database.js";

interface IdempotencyRow {
  scope: string;
  idempotency_key: string;
  request_hash: string;
  status: IdempotencyStatus;
  result_reference: string | null;
  error_code: string | null;
  response_status: number | null;
  response_body: unknown;
  lease_until: Date | null;
}

function mapRecord(row: IdempotencyRow): IdempotencyRecord {
  return {
    scope: row.scope,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    status: row.status,
    resultReference: row.result_reference,
    errorCode: row.error_code,
    responseStatus: row.response_status,
    responseBody: row.response_body,
  };
}

export class PostgresIdempotencyStore implements IdempotencyStore {
  async reserve(
    tenant: TenantScope,
    input: {
      readonly scope: string;
      readonly idempotencyKey: string;
      readonly requestHash: string;
      readonly leaseOwner: string;
      readonly leaseUntil: Date;
      readonly expiresAt: Date;
    },
  ): Promise<IdempotencyReservation> {
    const database = tenantDatabase(tenant);
    const inserted = await sql<{ acquired: boolean }>`
      INSERT INTO infra.idempotency_keys (
        workspace_id,
        scope,
        idempotency_key,
        request_hash,
        status,
        lease_owner,
        lease_until,
        expires_at
      ) VALUES (
        ${tenant.workspaceId}::uuid,
        ${input.scope},
        ${input.idempotencyKey},
        ${input.requestHash},
        'IN_PROGRESS',
        ${input.leaseOwner},
        ${input.leaseUntil},
        ${input.expiresAt}
      )
      ON CONFLICT (workspace_id, scope, idempotency_key) DO UPDATE
      SET request_hash = EXCLUDED.request_hash,
          status = 'IN_PROGRESS',
          resource_type = NULL,
          resource_id = NULL,
          response_status = NULL,
          response_headers = NULL,
          response_body = NULL,
          lease_owner = EXCLUDED.lease_owner,
          lease_until = EXCLUDED.lease_until,
          result_reference = NULL,
          error_code = NULL,
          completed_at = NULL,
          expires_at = EXCLUDED.expires_at,
          created_at = pg_catalog.clock_timestamp(),
          updated_at = pg_catalog.clock_timestamp()
      WHERE infra.idempotency_keys.expires_at <= pg_catalog.clock_timestamp()
      RETURNING true AS acquired
    `.execute(database);
    if (inserted.rows.length === 1) return { kind: "ACQUIRED" };

    const selected = await sql<IdempotencyRow>`
      SELECT scope,
             idempotency_key,
             request_hash,
             status,
             result_reference,
             error_code,
             response_status,
             response_body,
             lease_until
      FROM infra.idempotency_keys
      WHERE workspace_id = ${tenant.workspaceId}::uuid
        AND scope = ${input.scope}
        AND idempotency_key = ${input.idempotencyKey}
      FOR UPDATE
    `.execute(database);
    const row = selected.rows[0];
    if (row === undefined) {
      return { kind: "IN_PROGRESS", record: missingRecord(input) };
    }
    const record = mapRecord(row);
    if (row.request_hash !== input.requestHash) {
      return { kind: "CONFLICT", record };
    }
    if (row.status === "SUCCEEDED" || row.status === "FAILED_FINAL") {
      return { kind: "REPLAY", record };
    }
    if (row.status === "FAILED_RETRYABLE") {
      const reacquired = await sql`
        UPDATE infra.idempotency_keys
        SET status = 'IN_PROGRESS',
            lease_owner = ${input.leaseOwner},
            lease_until = ${input.leaseUntil},
            error_code = NULL
        WHERE workspace_id = ${tenant.workspaceId}::uuid
          AND scope = ${input.scope}
          AND idempotency_key = ${input.idempotencyKey}
          AND status = 'FAILED_RETRYABLE'
      `.execute(database);
      if (reacquired.numAffectedRows === 1n) return { kind: "ACQUIRED" };
    }
    if (row.status === "RECONCILIATION_REQUIRED") {
      return { kind: "REPLAY", record };
    }
    return { kind: "IN_PROGRESS", record };
  }

  async complete(
    tenant: TenantScope,
    input: {
      readonly scope: string;
      readonly idempotencyKey: string;
      readonly requestHash: string;
      readonly leaseOwner: string;
      readonly status: Exclude<IdempotencyStatus, "IN_PROGRESS">;
      readonly resultReference?: string;
      readonly errorCode?: string;
      readonly responseStatus?: number;
      readonly responseBody?: unknown;
    },
  ): Promise<boolean> {
    const result = await sql`
      UPDATE infra.idempotency_keys
      SET status = ${input.status},
          result_reference = ${input.resultReference ?? null},
          error_code = ${input.errorCode ?? null},
          response_status = ${input.responseStatus ?? null},
          response_body = ${input.responseBody === undefined ? null : JSON.stringify(input.responseBody)}::jsonb,
          completed_at = CASE
            WHEN ${input.status} = 'SUCCEEDED' THEN pg_catalog.clock_timestamp()
            ELSE completed_at
          END,
          lease_owner = NULL,
          lease_until = NULL
      WHERE workspace_id = ${tenant.workspaceId}::uuid
        AND scope = ${input.scope}
        AND idempotency_key = ${input.idempotencyKey}
        AND request_hash = ${input.requestHash}
        AND status = 'IN_PROGRESS'
        AND lease_owner = ${input.leaseOwner}
    `.execute(tenantDatabase(tenant));
    return result.numAffectedRows === 1n;
  }
}

function missingRecord(input: {
  readonly scope: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
}): IdempotencyRecord {
  return {
    scope: input.scope,
    idempotencyKey: input.idempotencyKey,
    requestHash: input.requestHash,
    status: "IN_PROGRESS",
    resultReference: null,
    errorCode: null,
    responseStatus: null,
    responseBody: null,
  };
}
