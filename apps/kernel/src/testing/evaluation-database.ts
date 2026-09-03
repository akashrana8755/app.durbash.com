import pg from "pg";

import type { KernelEvaluationAuthorization } from "../evaluation/evaluation-safety.js";
import { authorizedEvaluationDatabaseUrl } from "../evaluation/evaluation-safety.js";
import { agentB, principalB, workspaceB } from "./test-environment.js";

const foundationProbeScope = "foundation.probe@1";
const evaluationKeyPattern =
  /^__durbash_eval__:kernel\.foundation-reliability@1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface FoundationProbeEvaluationOwner {
  readonly workspaceId: typeof workspaceB;
  readonly principalId: typeof principalB;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly inboxConsumerName: string;
  readonly workerId: string;
}

export interface FoundationProbeDurableState {
  readonly auditActorPrincipalId: string | null;
  readonly auditActorType: string | null;
  readonly auditAuthenticationMethod: string | null;
  readonly auditCount: number;
  readonly auditTraceId: string | null;
  readonly eventId: string | null;
  readonly eventPayload: Record<string, unknown> | null;
  readonly eventType: string | null;
  readonly eventVersion: number | null;
  readonly idempotencyCount: number;
  readonly idempotencyStatus: string | null;
  readonly inboxCount: number;
  readonly jobAttemptCount: number | null;
  readonly jobCount: number;
  readonly jobStatus: string | null;
  readonly outboxAttemptCount: number | null;
  readonly outboxCount: number;
  readonly outboxStatus: string | null;
  readonly outboxTraceId: string | null;
}

interface FoundationProbeDurableRow {
  audit_actor_principal_id: string | null;
  audit_actor_type: string | null;
  audit_authentication_method: string | null;
  audit_count: number;
  audit_trace_id: string | null;
  event_id: string | null;
  event_payload: Record<string, unknown> | null;
  event_type: string | null;
  event_version: number | null;
  idempotency_count: number;
  idempotency_status: string | null;
  inbox_count: number;
  job_attempt_count: number | null;
  job_count: number;
  job_status: string | null;
  outbox_attempt_count: number | null;
  outbox_count: number;
  outbox_status: string | null;
  outbox_trace_id: string | null;
}

interface IdempotencyOwnershipRow {
  idempotency_key?: string;
  request_hash: string;
  result_reference: string | null;
  scope?: string;
  status: string;
}

interface JobOwnershipRow {
  dedupe_key: string | null;
  job_id: string;
  job_type: string;
  lease_owner: string | null;
  partition_key: string;
  payload: Record<string, unknown>;
  payload_version: number;
  queue_name: string;
}

interface EventOwnershipRow {
  aggregate_id: string;
  aggregate_type: string;
  aggregate_version: string | number;
  correlation_id: string;
  dedupe_key: string | null;
  event_id: string;
  event_type: string;
  event_version: number;
  lease_owner: string | null;
  payload: Record<string, unknown>;
  trace_id: string;
}

interface AuditOwnershipRow {
  action: string;
  actor_principal_id: string | null;
  actor_type: string;
  after_state: Record<string, unknown> | null;
  audit_event_id: string;
  correlation_id: string | null;
  metadata: Record<string, unknown>;
  request_id: string | null;
  target_type: string;
}

interface InboxOwnershipRow {
  consumer_name: string;
  message_id: string;
  status: string;
}

function assertEvaluationOwner(owner: FoundationProbeEvaluationOwner): void {
  if (
    owner.workspaceId !== workspaceB ||
    owner.principalId !== principalB ||
    !evaluationKeyPattern.test(owner.idempotencyKey) ||
    !/^[0-9a-f]{64}$/.test(owner.requestHash) ||
    owner.inboxConsumerName.trim() === "" ||
    !owner.workerId.startsWith("durbash-eval:")
  ) {
    throw new Error("Kernel evaluation ownership descriptor is invalid");
  }
}

function exactlyKeys(
  value: Record<string, unknown>,
  expected: Readonly<Record<string, unknown>>,
): boolean {
  const valueKeys = Object.keys(value).sort();
  const expectedKeys = Object.keys(expected).sort();
  return (
    valueKeys.length === expectedKeys.length &&
    valueKeys.every((key, index) => key === expectedKeys[index]) &&
    valueKeys.every((key) => value[key] === expected[key])
  );
}

async function assertEvaluationFixture(client: pg.Client): Promise<void> {
  const session = await client.query<{
    current_database: string;
    current_user: string;
  }>(
    "SELECT pg_catalog.current_database() AS current_database, current_user AS current_user",
  );
  if (
    session.rows[0]?.current_database !== "durbash" ||
    session.rows[0]?.current_user !== "durbash_migrator"
  ) {
    throw new Error("Kernel evaluation database identity is invalid");
  }

  await client.query("SET LOCAL ROLE durbash_owner");
  const fixture = await client.query<{
    agent_slug: string;
    agent_status: string;
    membership_role: string;
    membership_status: string;
    principal_fixture: string | null;
    principal_status: string;
    principal_subject: string;
    workspace_environment: string | null;
    workspace_slug: string;
    workspace_status: string;
  }>(
    `SELECT workspace.slug AS workspace_slug,
            workspace.status AS workspace_status,
            workspace.settings->>'environment' AS workspace_environment,
            principal.external_subject AS principal_subject,
            principal.status AS principal_status,
            principal.metadata->>'fixture' AS principal_fixture,
            membership.role AS membership_role,
            membership.status AS membership_status,
            agent_row.slug AS agent_slug,
            agent_row.status AS agent_status
       FROM platform.workspaces AS workspace
       JOIN iam.workspace_memberships AS membership
         ON membership.workspace_id = workspace.workspace_id
        AND membership.principal_id = $2::uuid
       JOIN iam.principals AS principal
         ON principal.principal_id = membership.principal_id
       JOIN agent.agents AS agent_row
         ON agent_row.workspace_id = workspace.workspace_id
        AND agent_row.agent_id = $3::uuid
      WHERE workspace.workspace_id = $1::uuid
      FOR SHARE OF workspace, membership, principal, agent_row`,
    [workspaceB, principalB, agentB],
  );
  const row = fixture.rows[0];
  if (
    fixture.rows.length !== 1 ||
    row?.workspace_slug !== "workspace-b" ||
    row.workspace_status !== "ACTIVE" ||
    row.workspace_environment !== "evaluation" ||
    row.principal_subject !== "durbash-evaluation-runner" ||
    row.principal_status !== "ACTIVE" ||
    row.principal_fixture !== "evaluation" ||
    row.membership_role !== "OWNER" ||
    row.membership_status !== "ACTIVE" ||
    row.agent_slug !== "evaluation-assistant" ||
    row.agent_status !== "ACTIVE"
  ) {
    throw new Error("Kernel evaluation fixture identity is invalid");
  }
}

async function asEvaluationOwner<T>(
  authorization: KernelEvaluationAuthorization,
  operation: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const databaseUrl = authorizedEvaluationDatabaseUrl(authorization);
  const client = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    lock_timeout: 2000,
    application_name: "durbash-kernel-evaluation-admin",
  });
  let connected = false;
  let transactionStarted = false;
  try {
    await client.connect();
    connected = true;
    await client.query("BEGIN");
    transactionStarted = true;
    await assertEvaluationFixture(client);
    const result = await operation(client);
    await client.query("COMMIT");
    transactionStarted = false;
    return result;
  } catch (error) {
    if (transactionStarted) await client.query("ROLLBACK");
    throw error;
  } finally {
    if (connected) await client.end();
  }
}

export async function assertEvaluationDatabaseTarget(
  authorization: KernelEvaluationAuthorization,
): Promise<void> {
  await asEvaluationOwner(authorization, async () => undefined);
}

/**
 * Revalidates and locks the complete evaluator-owned graph before deleting
 * exact primary keys. Any ambiguity or tampering aborts without deleting.
 */
export async function clearFoundationProbeEvaluationState(
  authorization: KernelEvaluationAuthorization,
  owner: FoundationProbeEvaluationOwner,
): Promise<void> {
  assertEvaluationOwner(owner);
  await asEvaluationOwner(authorization, async (client) => {
    const idempotency = await client.query<IdempotencyOwnershipRow>(
      `SELECT request_hash, status, result_reference
         FROM infra.idempotency_keys
        WHERE workspace_id = $1::uuid
          AND scope = $2
          AND idempotency_key = $3
        FOR UPDATE`,
      [owner.workspaceId, foundationProbeScope, owner.idempotencyKey],
    );
    if (idempotency.rows.length === 0) return;
    const record = idempotency.rows[0];
    if (
      idempotency.rows.length !== 1 ||
      record === undefined ||
      record.request_hash !== owner.requestHash ||
      record.status !== "SUCCEEDED" ||
      record.result_reference === null ||
      !uuidPattern.test(record.result_reference)
    ) {
      throw new Error("Evaluation idempotency ownership proof failed");
    }
    const resultReference = record.result_reference;

    const resultOwners = await client.query<IdempotencyOwnershipRow>(
      `SELECT scope,
              idempotency_key,
              request_hash,
              status,
              result_reference
         FROM infra.idempotency_keys
        WHERE workspace_id = $1::uuid
          AND result_reference = $2
        FOR UPDATE`,
      [owner.workspaceId, resultReference],
    );
    const resultOwner = resultOwners.rows[0];
    if (
      resultOwners.rows.length !== 1 ||
      resultOwner?.scope !== foundationProbeScope ||
      resultOwner.idempotency_key !== owner.idempotencyKey ||
      resultOwner.request_hash !== owner.requestHash
    ) {
      throw new Error("Evaluation result ownership proof failed");
    }

    const jobs = await client.query<JobOwnershipRow>(
      `SELECT job_id::text,
              queue_name,
              partition_key,
              job_type,
              payload_version,
              payload,
              dedupe_key,
              lease_owner
         FROM infra.jobs
        WHERE workspace_id = $1::uuid
          AND job_id = $2::uuid
        FOR UPDATE`,
      [owner.workspaceId, resultReference],
    );
    const job = jobs.rows[0];
    if (
      jobs.rows.length !== 1 ||
      job === undefined ||
      job.job_id !== resultReference ||
      job.queue_name !== "foundation" ||
      job.partition_key !== "foundation-probe" ||
      job.job_type !== "foundation.noop" ||
      job.payload_version !== 1 ||
      !exactlyKeys(job.payload, { requestHash: owner.requestHash }) ||
      job.dedupe_key !== `${foundationProbeScope}:${resultReference}` ||
      (job.lease_owner !== null && job.lease_owner !== owner.workerId)
    ) {
      throw new Error("Evaluation job ownership proof failed");
    }

    const events = await client.query<EventOwnershipRow>(
      `SELECT event_id::text,
              event_type,
              event_version,
              aggregate_type,
              aggregate_id,
              aggregate_version,
              trace_id,
              correlation_id,
              payload,
              dedupe_key,
              lease_owner
         FROM infra.outbox_events
        WHERE workspace_id = $1::uuid
          AND (
            aggregate_id = $2
            OR payload->>'jobId' = $2
          )
        FOR UPDATE`,
      [owner.workspaceId, resultReference],
    );
    const event = events.rows[0];
    if (
      events.rows.length !== 1 ||
      event === undefined ||
      event.event_type !== "foundation.probe.accepted" ||
      event.event_version !== 1 ||
      event.aggregate_type !== "foundation_probe" ||
      event.aggregate_id !== resultReference ||
      Number(event.aggregate_version) !== 1 ||
      !exactlyKeys(event.payload, { jobId: resultReference }) ||
      event.dedupe_key !== `foundation.probe.accepted:${event.event_id}` ||
      event.trace_id.trim() === "" ||
      event.correlation_id.trim() === "" ||
      (event.lease_owner !== null && event.lease_owner !== owner.workerId)
    ) {
      throw new Error("Evaluation outbox ownership proof failed");
    }

    const audits = await client.query<AuditOwnershipRow>(
      `SELECT audit_event_id::text,
              actor_type,
              actor_principal_id::text,
              action,
              target_type,
              request_id,
              correlation_id,
              after_state,
              metadata
         FROM audit.audit_events
        WHERE workspace_id = $1::uuid
          AND (
            target_id = $2
            OR after_state->>'jobId' = $2
          )
        FOR UPDATE`,
      [owner.workspaceId, resultReference],
    );
    const audit = audits.rows[0];
    if (
      audits.rows.length !== 1 ||
      audit === undefined ||
      audit.actor_type !== "HUMAN" ||
      audit.actor_principal_id !== owner.principalId ||
      audit.action !== "foundation.probe.accepted" ||
      audit.target_type !== "foundation_probe" ||
      audit.request_id !== event.correlation_id ||
      audit.correlation_id !== event.correlation_id ||
      !exactlyKeys(audit.after_state ?? {}, {
        status: "ACCEPTED",
        jobId: resultReference,
      }) ||
      !exactlyKeys(audit.metadata, {
        authenticationMethod: "DEV_JWT",
        traceId: event.trace_id,
      })
    ) {
      throw new Error("Evaluation audit ownership proof failed");
    }

    const inbox = await client.query<InboxOwnershipRow>(
      `SELECT consumer_name, message_id, status
         FROM infra.inbox_receipts
        WHERE workspace_id = $1::uuid
          AND message_id = $2
        FOR UPDATE`,
      [owner.workspaceId, event.event_id],
    );
    const receipt = inbox.rows[0];
    if (
      inbox.rows.length > 1 ||
      (receipt !== undefined &&
        (receipt.consumer_name !== owner.inboxConsumerName ||
          receipt.message_id !== event.event_id ||
          receipt.status !== "PROCESSED"))
    ) {
      throw new Error("Evaluation inbox ownership proof failed");
    }

    if (receipt !== undefined) {
      const deleted = await client.query(
        `DELETE FROM infra.inbox_receipts
          WHERE workspace_id = $1::uuid
            AND consumer_name = $2
            AND message_id = $3`,
        [owner.workspaceId, receipt.consumer_name, event.event_id],
      );
      if (deleted.rowCount !== 1)
        throw new Error("Evaluation inbox cleanup was not exact");
    }
    const deletedAudit = await client.query(
      `DELETE FROM audit.audit_events
        WHERE workspace_id = $1::uuid
          AND audit_event_id = $2::uuid`,
      [owner.workspaceId, audit.audit_event_id],
    );
    const deletedEvent = await client.query(
      `DELETE FROM infra.outbox_events
        WHERE workspace_id = $1::uuid
          AND event_id = $2::uuid`,
      [owner.workspaceId, event.event_id],
    );
    const deletedJob = await client.query(
      `DELETE FROM infra.jobs
        WHERE workspace_id = $1::uuid
          AND job_id = $2::uuid`,
      [owner.workspaceId, resultReference],
    );
    const deletedIdempotency = await client.query(
      `DELETE FROM infra.idempotency_keys
        WHERE workspace_id = $1::uuid
          AND scope = $2
          AND idempotency_key = $3
          AND request_hash = $4`,
      [
        owner.workspaceId,
        foundationProbeScope,
        owner.idempotencyKey,
        owner.requestHash,
      ],
    );
    if (
      deletedAudit.rowCount !== 1 ||
      deletedEvent.rowCount !== 1 ||
      deletedJob.rowCount !== 1 ||
      deletedIdempotency.rowCount !== 1
    ) {
      throw new Error("Evaluation durable cleanup was not exact");
    }
  });
}

export async function inspectFoundationProbe(
  authorization: KernelEvaluationAuthorization,
  owner: FoundationProbeEvaluationOwner,
  resultReference: string,
): Promise<FoundationProbeDurableState> {
  assertEvaluationOwner(owner);
  if (!uuidPattern.test(resultReference)) {
    throw new Error("Evaluation result reference is invalid");
  }
  return asEvaluationOwner(authorization, async (client) => {
    const result = await client.query<FoundationProbeDurableRow>(
      `SELECT
         (SELECT count(*)::integer
            FROM infra.idempotency_keys
           WHERE workspace_id = $1::uuid
             AND scope = $4
             AND idempotency_key = $3) AS idempotency_count,
         (SELECT status
            FROM infra.idempotency_keys
           WHERE workspace_id = $1::uuid
             AND scope = $4
             AND idempotency_key = $3) AS idempotency_status,
         (SELECT count(*)::integer
            FROM infra.jobs
           WHERE workspace_id = $1::uuid AND job_id = $2::uuid) AS job_count,
         (SELECT status
            FROM infra.jobs
           WHERE workspace_id = $1::uuid AND job_id = $2::uuid) AS job_status,
         (SELECT attempt_count
            FROM infra.jobs
           WHERE workspace_id = $1::uuid AND job_id = $2::uuid) AS job_attempt_count,
         (SELECT count(*)::integer
            FROM infra.outbox_events
           WHERE workspace_id = $1::uuid
             AND aggregate_id = $2::uuid::text) AS outbox_count,
         (SELECT status
            FROM infra.outbox_events
           WHERE workspace_id = $1::uuid
             AND aggregate_id = $2::uuid::text) AS outbox_status,
         (SELECT attempt_count
            FROM infra.outbox_events
           WHERE workspace_id = $1::uuid
             AND aggregate_id = $2::uuid::text) AS outbox_attempt_count,
         (SELECT event_id::text
            FROM infra.outbox_events
           WHERE workspace_id = $1::uuid
             AND aggregate_id = $2::uuid::text) AS event_id,
         (SELECT event_type
            FROM infra.outbox_events
           WHERE workspace_id = $1::uuid
             AND aggregate_id = $2::uuid::text) AS event_type,
         (SELECT event_version
            FROM infra.outbox_events
           WHERE workspace_id = $1::uuid
             AND aggregate_id = $2::uuid::text) AS event_version,
         (SELECT payload
            FROM infra.outbox_events
           WHERE workspace_id = $1::uuid
             AND aggregate_id = $2::uuid::text) AS event_payload,
         (SELECT trace_id
            FROM infra.outbox_events
           WHERE workspace_id = $1::uuid
             AND aggregate_id = $2::uuid::text) AS outbox_trace_id,
         (SELECT count(*)::integer
            FROM audit.audit_events
           WHERE workspace_id = $1::uuid
             AND action = 'foundation.probe.accepted'
             AND target_id = $2::uuid::text) AS audit_count,
         (SELECT actor_type
            FROM audit.audit_events
           WHERE workspace_id = $1::uuid
             AND action = 'foundation.probe.accepted'
             AND target_id = $2::uuid::text) AS audit_actor_type,
         (SELECT actor_principal_id::text
            FROM audit.audit_events
           WHERE workspace_id = $1::uuid
             AND action = 'foundation.probe.accepted'
             AND target_id = $2::uuid::text) AS audit_actor_principal_id,
         (SELECT metadata->>'authenticationMethod'
            FROM audit.audit_events
           WHERE workspace_id = $1::uuid
             AND action = 'foundation.probe.accepted'
             AND target_id = $2::uuid::text) AS audit_authentication_method,
         (SELECT metadata->>'traceId'
            FROM audit.audit_events
           WHERE workspace_id = $1::uuid
             AND action = 'foundation.probe.accepted'
             AND target_id = $2::uuid::text) AS audit_trace_id,
         (SELECT count(*)::integer
            FROM infra.inbox_receipts AS receipt
           WHERE receipt.workspace_id = $1::uuid
             AND receipt.message_id IN (
               SELECT event.event_id::text
               FROM infra.outbox_events AS event
               WHERE event.workspace_id = $1::uuid
                 AND event.aggregate_id = $2::uuid::text
             )) AS inbox_count`,
      [
        owner.workspaceId,
        resultReference,
        owner.idempotencyKey,
        foundationProbeScope,
      ],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("Foundation probe state was absent");
    return {
      auditActorPrincipalId: row.audit_actor_principal_id,
      auditActorType: row.audit_actor_type,
      auditAuthenticationMethod: row.audit_authentication_method,
      auditCount: row.audit_count,
      auditTraceId: row.audit_trace_id,
      eventId: row.event_id,
      eventPayload: row.event_payload,
      eventType: row.event_type,
      eventVersion: row.event_version,
      idempotencyCount: row.idempotency_count,
      idempotencyStatus: row.idempotency_status,
      inboxCount: row.inbox_count,
      jobAttemptCount: row.job_attempt_count,
      jobCount: row.job_count,
      jobStatus: row.job_status,
      outboxAttemptCount: row.outbox_attempt_count,
      outboxCount: row.outbox_count,
      outboxStatus: row.outbox_status,
      outboxTraceId: row.outbox_trace_id,
    };
  });
}
