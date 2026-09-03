import { sql } from "kysely";

import { tenantDatabase } from "@durbash/infra/postgres";
import {
  agentId,
  agentRunId,
  applicationFailure,
  brand,
  contactId,
  messageId,
  opportunityId,
  principalId,
  toolExecutionId,
  workspaceId,
  type ContactId,
  type TenantScope,
} from "@durbash/shared";

import type {
  CrmFieldCandidateRepository,
  CreateCrmFieldCandidateResult,
  DecideCrmFieldCandidateInput,
} from "../../application/ports/crm-field-candidate-repository.js";
import type {
  CrmRepository,
  PersistContactFieldUpdates,
  PersistContactFieldUpdatesResult,
} from "../../application/ports/crm-repository.js";
import type {
  CrmTaskRepository,
  PersistCrmTaskInput,
  PersistCrmTaskResult,
} from "../../application/ports/crm-task-repository.js";
import {
  normalizeContactStateSelection,
  type ContactStateSelection,
} from "../../application/contact-state-selection.js";
import type {
  Contact,
  ContactField,
  ContactState,
  CrmEvidence,
  CrmFieldKey,
  CrmFieldValue,
  FactClassification,
  Opportunity,
  OpportunityStageCode,
  OpportunityStatus,
} from "../../domain/crm.js";
import type { CrmTask, CrmTaskAssignee } from "../../domain/crm-task.js";
import type {
  CrmFieldCandidate,
  CrmFieldCandidateStatus,
  StoredCrmFieldCandidate,
} from "../../domain/crm-extraction.js";

interface ContactRow {
  workspace_id: string;
  contact_id: string;
  display_name: string;
  status: Contact["status"];
  version: string | number;
  created_at: Date;
  updated_at: Date;
}

interface FieldRow {
  field_key: string;
  value_type: string;
  value: unknown;
  classification: FactClassification;
  confidence: string | number;
  evidence_type: CrmEvidence["type"] | null;
  evidence_id: string | null;
  source_agent_run_id: string | null;
  version: string | number;
  updated_at: Date;
}

interface OpportunityRow {
  workspace_id: string;
  opportunity_id: string;
  contact_id: string;
  stage_code: OpportunityStageCode;
  status: OpportunityStatus;
  version: string | number;
  created_at: Date;
  updated_at: Date;
}

interface ContactVersionRow {
  version: string | number;
}

interface TaskRow {
  workspace_id: string;
  task_id: string;
  contact_id: string;
  opportunity_id: string | null;
  title: string;
  status: CrmTask["status"];
  due_at: Date | null;
  assignee_type: CrmTaskAssignee["type"];
  assignee_id: string | null;
  created_by_principal_id: string;
  source_agent_run_id: string;
  tool_execution_id: string;
  command_hash: string;
  version: string | number;
  created_at: Date;
  updated_at: Date;
}

interface TaskRelatedStateRow {
  contact_status: Contact["status"];
  contact_version: string | number;
  opportunity_valid: boolean;
  assignee_valid: boolean;
  execution_scope_valid: boolean;
}

interface MessageEvidenceOrderRow {
  source_message_id: string;
  source_occurred_at: Date;
  current_message_id: string | null;
  current_occurred_at: Date | null;
}

interface FieldCandidateRow {
  workspace_id: string;
  crm_field_candidate_id: string;
  contact_id: string;
  source_agent_run_id: string;
  source_message_id: string;
  field_key: CrmFieldKey;
  proposed_value: unknown;
  classification: FactClassification;
  confidence: string | number;
  evidence_type: string;
  evidence_id: string;
  extractor_version: string;
  status: CrmFieldCandidateStatus;
  decision_reason: string | null;
  applied_change_id: string | null;
  created_at: Date;
  decided_at: Date | null;
}

const FIELD_KEYS = new Set<CrmFieldKey>([
  "budget_max",
  "preferred_location",
  "preferred_channel",
  "property_type",
  "purchase_timeline",
  "selected_property_reference",
]);

export class PostgresCrmRepository
  implements CrmRepository, CrmFieldCandidateRepository, CrmTaskRepository
{
  async listContacts(
    scope: TenantScope,
    limit: number,
  ): Promise<readonly Contact[]> {
    const result = await sql<ContactRow>`
      SELECT workspace_id,
             contact_id,
             display_name,
             status,
             version,
             created_at,
             updated_at
      FROM crm.contacts
      WHERE workspace_id = ${scope.workspaceId}::uuid
      ORDER BY updated_at DESC, contact_id
      LIMIT ${limit}
    `.execute(tenantDatabase(scope));
    return result.rows.map(mapContact);
  }

  async getContactState(
    scope: TenantScope,
    requestedContactId: ContactId,
    selection?: ContactStateSelection,
  ): Promise<ContactState | null> {
    const normalizedSelection = normalizeContactStateSelection(selection);
    const selectedFieldKeys = normalizedSelection?.fieldKeys;
    const includeOpportunity = normalizedSelection?.includeOpportunity ?? true;
    const database = tenantDatabase(scope);
    const contactResult = await sql<ContactRow>`
      SELECT workspace_id,
             contact_id,
             display_name,
             status,
             version,
             created_at,
             updated_at
      FROM crm.contacts
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND contact_id = ${requestedContactId}::uuid
      LIMIT 1
    `.execute(database);
    const contactRow = contactResult.rows[0];
    if (contactRow === undefined) return null;

    const opportunityPromise = includeOpportunity
      ? sql<OpportunityRow>`
          SELECT workspace_id,
                 opportunity_id,
                 contact_id,
                 stage_code,
                 status,
                 version,
                 created_at,
                 updated_at
          FROM crm.opportunities
          WHERE workspace_id = ${scope.workspaceId}::uuid
            AND contact_id = ${requestedContactId}::uuid
          ORDER BY (status = 'OPEN') DESC, updated_at DESC, opportunity_id
          LIMIT 1
        `.execute(database)
      : null;

    let fieldRows: readonly FieldRow[] = [];
    if (selectedFieldKeys === undefined) {
      const fieldResult = await sql<FieldRow>`
        SELECT definition.field_key,
               definition.value_type,
               field.value,
               field.classification,
               field.confidence,
               field.evidence_type,
               field.evidence_id,
               field.source_agent_run_id,
               field.version,
               field.updated_at
        FROM crm.contact_field_values AS field
        JOIN crm.field_definitions AS definition
          ON definition.workspace_id = field.workspace_id
         AND definition.field_definition_id = field.field_definition_id
        WHERE field.workspace_id = ${scope.workspaceId}::uuid
          AND field.contact_id = ${requestedContactId}::uuid
          AND definition.status = 'ACTIVE'
        ORDER BY definition.field_key
      `.execute(database);
      fieldRows = fieldResult.rows;
    } else if (selectedFieldKeys.length > 0) {
      const fieldResult = await sql<FieldRow>`
        SELECT definition.field_key,
               definition.value_type,
               field.value,
               field.classification,
               field.confidence,
               field.evidence_type,
               field.evidence_id,
               field.source_agent_run_id,
               field.version,
               field.updated_at
        FROM crm.contact_field_values AS field
        JOIN crm.field_definitions AS definition
          ON definition.workspace_id = field.workspace_id
         AND definition.field_definition_id = field.field_definition_id
        WHERE field.workspace_id = ${scope.workspaceId}::uuid
          AND field.contact_id = ${requestedContactId}::uuid
          AND definition.status = 'ACTIVE'
          AND definition.field_key IN (${sql.join(
            selectedFieldKeys.map((fieldKey) => sql`${fieldKey}`),
          )})
        ORDER BY definition.field_key
      `.execute(database);
      fieldRows = fieldResult.rows;
    }
    const opportunityRow =
      opportunityPromise === null
        ? undefined
        : (await opportunityPromise).rows[0];

    const fields: Partial<Record<CrmFieldKey, ContactField>> = {};
    for (const row of fieldRows) {
      if (!isFieldKey(row.field_key)) continue;
      fields[row.field_key] = mapField(row);
    }
    return {
      contact: mapContact(contactRow),
      fields,
      opportunity:
        opportunityRow === undefined ? null : mapOpportunity(opportunityRow),
    };
  }

  async persistContactFieldUpdates(
    scope: TenantScope,
    command: PersistContactFieldUpdates,
  ): Promise<PersistContactFieldUpdatesResult> {
    const database = tenantDatabase(scope);
    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(
          ${`${scope.workspaceId}:${command.idempotencyKey}`},
          0
        )
      )
    `.execute(database);
    const replay = await sql<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1
        FROM crm.crm_changes
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND correlation_id = ${command.idempotencyKey}
      ) AS exists
    `.execute(database);
    if (replay.rows[0]?.exists === true) {
      const state = await this.getContactState(scope, command.contactId);
      return state === null
        ? { kind: "NOT_FOUND" }
        : { kind: "REPLAYED", state };
    }

    const definitions = new Map<CrmFieldKey, string>();
    for (const change of command.changes) {
      const definition = await sql<{
        ai_write_policy: string;
        field_definition_id: string;
        status: string;
        validation: Record<string, unknown>;
        value_type: string;
      }>`
        SELECT field_definition_id,
               value_type,
               ai_write_policy,
               validation,
               status
        FROM crm.field_definitions
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND field_key = ${change.fieldKey}
        LIMIT 1
      `.execute(database);
      const storedDefinition = definition.rows[0];
      if (storedDefinition === undefined) {
        throw new Error(
          `Active CRM field definition missing: ${change.fieldKey}`,
        );
      }
      assertLiveFieldPolicy(storedDefinition, change);
      if (command.nextState.fields[change.fieldKey] === undefined) {
        throw new Error(`Validated CRM field missing: ${change.fieldKey}`);
      }
      await assertFreshMessageEvidence(
        database,
        scope,
        command.contactId,
        change,
      );
      definitions.set(change.fieldKey, storedDefinition.field_definition_id);
    }

    const contactUpdate = await sql<ContactVersionRow>`
      UPDATE crm.contacts
      SET version = version + 1
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND contact_id = ${command.contactId}::uuid
        AND version = ${command.expectedContactVersion}
      RETURNING version
    `.execute(database);
    if (contactUpdate.rows[0] === undefined) {
      const actual = await sql<ContactVersionRow>`
        SELECT version
        FROM crm.contacts
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND contact_id = ${command.contactId}::uuid
        LIMIT 1
      `.execute(database);
      const row = actual.rows[0];
      return row === undefined
        ? { kind: "NOT_FOUND" }
        : {
            kind: "VERSION_CONFLICT",
            actualContactVersion: Number(row.version),
          };
    }

    for (const change of command.changes) {
      const definitionId = definitions.get(change.fieldKey);
      if (definitionId === undefined) {
        throw new Error(`Validated CRM field missing: ${change.fieldKey}`);
      }
      const nextField = command.nextState.fields[change.fieldKey];
      if (nextField === undefined) {
        throw new Error(`Validated CRM field missing: ${change.fieldKey}`);
      }
      await sql`
        INSERT INTO crm.contact_field_values (
          workspace_id,
          contact_id,
          field_definition_id,
          value,
          classification,
          confidence,
          evidence_type,
          evidence_id,
          source_agent_run_id,
          updated_by_principal_id,
          version
        ) VALUES (
          ${scope.workspaceId}::uuid,
          ${command.contactId}::uuid,
          ${definitionId}::uuid,
          ${JSON.stringify(toStoredValue(nextField.value))}::jsonb,
          ${nextField.classification},
          ${nextField.confidence},
          ${nextField.evidence.type},
          ${nextField.evidence.id},
          ${nextField.evidence.agentRunId}::uuid,
          ${scope.principalId}::uuid,
          ${nextField.version}
        )
        ON CONFLICT (workspace_id, contact_id, field_definition_id)
        DO UPDATE SET
          value = EXCLUDED.value,
          classification = EXCLUDED.classification,
          confidence = EXCLUDED.confidence,
          evidence_type = EXCLUDED.evidence_type,
          evidence_id = EXCLUDED.evidence_id,
          source_agent_run_id = EXCLUDED.source_agent_run_id,
          updated_by_principal_id = EXCLUDED.updated_by_principal_id,
          version = EXCLUDED.version
      `.execute(database);
      await sql`
        INSERT INTO crm.crm_changes (
          workspace_id,
          entity_type,
          entity_id,
          field_key,
          before_value,
          after_value,
          classification,
          evidence_type,
          evidence_id,
          source_agent_run_id,
          tool_execution_id,
          actor_principal_id,
          correlation_id,
          metadata
        ) VALUES (
          ${scope.workspaceId}::uuid,
          'CONTACT_FIELD',
          ${command.contactId}::uuid,
          ${change.fieldKey},
          ${change.previousValue === null ? null : JSON.stringify(change.previousValue)}::jsonb,
          ${JSON.stringify(change.nextValue)}::jsonb,
          ${change.classification},
          ${change.evidence.type},
          ${change.evidence.id},
          ${change.evidence.agentRunId}::uuid,
          ${change.evidence.toolExecutionId}::uuid,
          ${scope.principalId}::uuid,
          ${command.idempotencyKey},
          ${JSON.stringify({ confidence: change.confidence })}::jsonb
        )
      `.execute(database);
    }

    const state = await this.getContactState(scope, command.contactId);
    return state === null ? { kind: "NOT_FOUND" } : { kind: "APPLIED", state };
  }

  async createTask(
    scope: TenantScope,
    input: PersistCrmTaskInput,
  ): Promise<PersistCrmTaskResult> {
    const database = tenantDatabase(scope);
    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(
          ${`${scope.workspaceId}:crm-task:${input.idempotencyKey}`},
          0
        )
      )
    `.execute(database);

    const replay = await sql<TaskRow>`
      SELECT workspace_id,
             task_id,
             contact_id,
             opportunity_id,
             title,
             status,
             due_at,
             assignee_type,
             assignee_id,
             created_by_principal_id,
             source_agent_run_id,
             tool_execution_id,
             command_hash,
             version,
             created_at,
             updated_at
      FROM crm.tasks
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND idempotency_key = ${input.idempotencyKey}
      LIMIT 1
    `.execute(database);
    const replayRow = replay.rows[0];
    if (replayRow !== undefined) {
      return replayRow.command_hash === input.commandHash
        ? { kind: "REPLAYED", task: mapTask(replayRow) }
        : { kind: "IDEMPOTENCY_CONFLICT" };
    }

    const related = await sql<TaskRelatedStateRow>`
      SELECT contact.status AS contact_status,
             contact.version AS contact_version,
             CASE
               WHEN ${input.opportunityId}::uuid IS NULL THEN true
               ELSE EXISTS (
                 SELECT 1
                 FROM crm.opportunities AS opportunity
                 WHERE opportunity.workspace_id = contact.workspace_id
                   AND opportunity.opportunity_id = ${input.opportunityId}::uuid
                   AND opportunity.contact_id = contact.contact_id
                   AND opportunity.status <> 'ARCHIVED'
               )
             END AS opportunity_valid,
             CASE ${input.assignee.type}
               WHEN 'UNASSIGNED' THEN ${input.assignee.id}::uuid IS NULL
               WHEN 'HUMAN' THEN EXISTS (
                 SELECT 1
                 FROM iam.workspace_memberships AS membership
                 WHERE membership.workspace_id = contact.workspace_id
                   AND membership.principal_id = ${input.assignee.id}::uuid
                   AND membership.status = 'ACTIVE'
               )
               WHEN 'AGENT' THEN EXISTS (
                 SELECT 1
                 FROM agent.agents AS assignee_agent
                 WHERE assignee_agent.workspace_id = contact.workspace_id
                   AND assignee_agent.agent_id = ${input.assignee.id}::uuid
                   AND assignee_agent.status = 'ACTIVE'
               )
               ELSE false
             END AS assignee_valid,
             EXISTS (
               SELECT 1
               FROM tool_runtime.tool_executions AS execution
               JOIN agent_runtime.agent_runs AS run
                 ON run.workspace_id = execution.workspace_id
                AND run.agent_run_id = execution.agent_run_id
               JOIN conversation.conversations AS conversation
                 ON conversation.workspace_id = run.workspace_id
                AND conversation.conversation_id = run.conversation_id
               WHERE execution.workspace_id = contact.workspace_id
                 AND execution.tool_execution_id = ${input.toolExecutionId}::uuid
                 AND execution.agent_run_id = ${input.sourceAgentRunId}::uuid
                 AND execution.tool_name = 'crm.create_task@1'
                 AND execution.tool_version = 1
                 AND execution.authorization_decision = 'EXECUTE'
                 AND execution.status = 'RUNNING'
                 AND conversation.contact_id = contact.contact_id
             ) AS execution_scope_valid
      FROM crm.contacts AS contact
      WHERE contact.workspace_id = ${scope.workspaceId}::uuid
        AND contact.contact_id = ${input.contactId}::uuid
      LIMIT 1
    `.execute(database);
    const relatedRow = related.rows[0];
    if (relatedRow === undefined) return { kind: "CONTACT_NOT_FOUND" };
    if (relatedRow.contact_status !== "ACTIVE") {
      return { kind: "CONTACT_INACTIVE" };
    }
    if (Number(relatedRow.contact_version) !== input.expectedContactVersion) {
      return {
        kind: "VERSION_CONFLICT",
        actualContactVersion: Number(relatedRow.contact_version),
      };
    }
    if (!relatedRow.opportunity_valid) {
      return { kind: "OPPORTUNITY_NOT_FOUND" };
    }
    if (!relatedRow.assignee_valid) return { kind: "ASSIGNEE_NOT_FOUND" };
    if (!relatedRow.execution_scope_valid) {
      return { kind: "EXECUTION_SCOPE_MISMATCH" };
    }

    const contactUpdate = await sql<ContactVersionRow>`
      UPDATE crm.contacts
      SET version = version + 1
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND contact_id = ${input.contactId}::uuid
        AND status = 'ACTIVE'
        AND version = ${input.expectedContactVersion}
      RETURNING version
    `.execute(database);
    if (contactUpdate.rows[0] === undefined) {
      const current = await sql<{
        status: Contact["status"];
        version: string | number;
      }>`
        SELECT status, version
        FROM crm.contacts
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND contact_id = ${input.contactId}::uuid
        LIMIT 1
      `.execute(database);
      const currentRow = current.rows[0];
      if (currentRow === undefined) return { kind: "CONTACT_NOT_FOUND" };
      return currentRow.status !== "ACTIVE"
        ? { kind: "CONTACT_INACTIVE" }
        : {
            kind: "VERSION_CONFLICT",
            actualContactVersion: Number(currentRow.version),
          };
    }

    const inserted = await sql<TaskRow>`
      INSERT INTO crm.tasks (
        workspace_id,
        contact_id,
        opportunity_id,
        title,
        status,
        due_at,
        assignee_type,
        assignee_id,
        created_by_principal_id,
        source_agent_run_id,
        tool_execution_id,
        idempotency_key,
        command_hash
      ) VALUES (
        ${scope.workspaceId}::uuid,
        ${input.contactId}::uuid,
        ${input.opportunityId}::uuid,
        ${input.title},
        'OPEN',
        ${input.dueAt},
        ${input.assignee.type},
        ${input.assignee.id}::uuid,
        ${scope.principalId}::uuid,
        ${input.sourceAgentRunId}::uuid,
        ${input.toolExecutionId}::uuid,
        ${input.idempotencyKey},
        ${input.commandHash}
      )
      RETURNING workspace_id,
                task_id,
                contact_id,
                opportunity_id,
                title,
                status,
                due_at,
                assignee_type,
                assignee_id,
                created_by_principal_id,
                source_agent_run_id,
                tool_execution_id,
                command_hash,
                version,
                created_at,
                updated_at
    `.execute(database);
    const taskRow = inserted.rows[0];
    if (taskRow === undefined) {
      throw new Error("CRM task insert returned no row");
    }

    await sql`
      INSERT INTO crm.crm_changes (
        workspace_id,
        entity_type,
        entity_id,
        field_key,
        before_value,
        after_value,
        classification,
        evidence_type,
        evidence_id,
        source_agent_run_id,
        tool_execution_id,
        actor_principal_id,
        correlation_id,
        metadata
      ) VALUES (
        ${scope.workspaceId}::uuid,
        'TASK',
        ${taskRow.task_id}::uuid,
        'task',
        NULL,
        ${JSON.stringify({
          taskId: taskRow.task_id,
          contactId: taskRow.contact_id,
          opportunityId: taskRow.opportunity_id,
          title: taskRow.title,
          status: taskRow.status,
          dueAt: taskRow.due_at?.toISOString() ?? null,
          assigneeType: taskRow.assignee_type,
          assigneeId: taskRow.assignee_id,
        })}::jsonb,
        'SYSTEM',
        'TOOL_EXECUTION',
        ${input.toolExecutionId},
        ${input.sourceAgentRunId}::uuid,
        ${input.toolExecutionId}::uuid,
        ${scope.principalId}::uuid,
        ${input.idempotencyKey},
        ${JSON.stringify({
          eventType: "crm.task.created",
          commandHash: input.commandHash,
        })}::jsonb
      )
    `.execute(database);

    return { kind: "CREATED", task: mapTask(taskRow) };
  }

  async createFieldCandidate(
    scope: TenantScope,
    candidate: CrmFieldCandidate,
    createdAt: Date,
  ): Promise<CreateCrmFieldCandidateResult> {
    const database = tenantDatabase(scope);
    await assertCrmCandidateLineage(database, scope, candidate);
    const inserted = await sql<FieldCandidateRow>`
      INSERT INTO crm.field_candidates (
        workspace_id,
        crm_field_candidate_id,
        contact_id,
        source_agent_run_id,
        source_message_id,
        field_key,
        proposed_value,
        classification,
        confidence,
        evidence_type,
        evidence_id,
        extractor_version,
        status,
        created_at
      ) VALUES (
        ${scope.workspaceId}::uuid,
        ${candidate.candidateId}::uuid,
        ${candidate.contactId}::uuid,
        ${candidate.sourceAgentRunId}::uuid,
        ${candidate.sourceMessageId}::uuid,
        ${candidate.fieldKey},
        ${JSON.stringify(candidate.proposedValue)}::jsonb,
        ${candidate.classification},
        ${candidate.confidence},
        ${candidate.evidenceType},
        ${candidate.evidenceId},
        ${candidate.extractorVersion},
        'CANDIDATE',
        ${createdAt}
      )
      ON CONFLICT (workspace_id, source_agent_run_id, field_key) DO NOTHING
      RETURNING workspace_id,
                crm_field_candidate_id,
                contact_id,
                source_agent_run_id,
                source_message_id,
                field_key,
                proposed_value,
                classification,
                confidence,
                evidence_type,
                evidence_id,
                extractor_version,
                status,
                decision_reason,
                applied_change_id,
                created_at,
                decided_at
    `.execute(database);
    const row = inserted.rows[0];
    if (row !== undefined) {
      return { kind: "CREATED", candidate: mapFieldCandidate(row) };
    }
    const replayed = await sql<FieldCandidateRow>`
      SELECT workspace_id,
             crm_field_candidate_id,
             contact_id,
             source_agent_run_id,
             source_message_id,
             field_key,
             proposed_value,
             classification,
             confidence,
             evidence_type,
             evidence_id,
             extractor_version,
             status,
             decision_reason,
             applied_change_id,
             created_at,
             decided_at
      FROM crm.field_candidates
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND source_agent_run_id = ${candidate.sourceAgentRunId}::uuid
        AND field_key = ${candidate.fieldKey}
      LIMIT 1
    `.execute(database);
    const replayedRow = replayed.rows[0];
    if (replayedRow === undefined) {
      throw new Error("CRM field candidate replay could not be reconciled");
    }
    return { kind: "REPLAYED", candidate: mapFieldCandidate(replayedRow) };
  }

  async decideFieldCandidate(
    scope: TenantScope,
    input: DecideCrmFieldCandidateInput,
  ): Promise<StoredCrmFieldCandidate> {
    const database = tenantDatabase(scope);
    const decided = await sql<FieldCandidateRow>`
      UPDATE crm.field_candidates AS candidate
      SET status = ${input.status},
          decision_reason = ${input.reason},
          applied_change_id = CASE
            WHEN ${input.status} = 'APPLIED' THEN (
              SELECT change.change_id
              FROM crm.crm_changes AS change
              WHERE change.workspace_id = candidate.workspace_id
                AND change.source_agent_run_id = candidate.source_agent_run_id
                AND change.field_key = candidate.field_key
                AND change.correlation_id = ${input.correlationId}
              ORDER BY change.occurred_at DESC, change.change_id DESC
              LIMIT 1
            )
            ELSE NULL
          END,
          decided_at = ${input.decidedAt}
      WHERE candidate.workspace_id = ${scope.workspaceId}::uuid
        AND candidate.crm_field_candidate_id = ${input.candidateId}::uuid
        AND candidate.status = 'CANDIDATE'
      RETURNING candidate.workspace_id,
                candidate.crm_field_candidate_id,
                candidate.contact_id,
                candidate.source_agent_run_id,
                candidate.source_message_id,
                candidate.field_key,
                candidate.proposed_value,
                candidate.classification,
                candidate.confidence,
                candidate.evidence_type,
                candidate.evidence_id,
                candidate.extractor_version,
                candidate.status,
                candidate.decision_reason,
                candidate.applied_change_id,
                candidate.created_at,
                candidate.decided_at
    `.execute(database);
    const row = decided.rows[0];
    if (row !== undefined) return mapFieldCandidate(row);
    const existing = await sql<FieldCandidateRow>`
      SELECT workspace_id,
             crm_field_candidate_id,
             contact_id,
             source_agent_run_id,
             source_message_id,
             field_key,
             proposed_value,
             classification,
             confidence,
             evidence_type,
             evidence_id,
             extractor_version,
             status,
             decision_reason,
             applied_change_id,
             created_at,
             decided_at
      FROM crm.field_candidates
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND crm_field_candidate_id = ${input.candidateId}::uuid
      LIMIT 1
    `.execute(database);
    const existingRow = existing.rows[0];
    if (existingRow === undefined) {
      throw new Error("CRM field candidate decision target is unavailable");
    }
    return mapFieldCandidate(existingRow);
  }
}

function mapContact(row: ContactRow): Contact {
  return {
    workspaceId: workspaceId(row.workspace_id),
    contactId: contactId(row.contact_id),
    displayName: row.display_name,
    status: row.status,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapField(row: FieldRow): ContactField {
  return {
    key: row.field_key as CrmFieldKey,
    value: parseFieldValue(row.value, row.value_type),
    classification: row.classification,
    confidence: Number(row.confidence),
    evidence: {
      type: row.evidence_type ?? "IMPORT",
      id: row.evidence_id ?? "legacy:unknown",
      agentRunId:
        row.source_agent_run_id === null
          ? null
          : agentRunId(row.source_agent_run_id),
      toolExecutionId: null,
    },
    version: Number(row.version),
    updatedAt: row.updated_at,
  };
}

function mapOpportunity(row: OpportunityRow): Opportunity {
  return {
    workspaceId: workspaceId(row.workspace_id),
    opportunityId: opportunityId(row.opportunity_id),
    contactId: contactId(row.contact_id),
    stageCode: row.stage_code,
    status: row.status,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTask(row: TaskRow): CrmTask {
  return {
    workspaceId: workspaceId(row.workspace_id),
    taskId: brand<string, "CrmTaskId">(row.task_id),
    contactId: contactId(row.contact_id),
    opportunityId:
      row.opportunity_id === null ? null : opportunityId(row.opportunity_id),
    title: row.title,
    status: row.status,
    dueAt: row.due_at,
    assignee: mapTaskAssignee(row),
    createdByPrincipalId: principalId(row.created_by_principal_id),
    sourceAgentRunId: agentRunId(row.source_agent_run_id),
    toolExecutionId: toolExecutionId(row.tool_execution_id),
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTaskAssignee(row: TaskRow): CrmTaskAssignee {
  switch (row.assignee_type) {
    case "UNASSIGNED":
      if (row.assignee_id !== null) break;
      return { type: "UNASSIGNED", id: null };
    case "HUMAN":
      if (row.assignee_id === null) break;
      return { type: "HUMAN", id: principalId(row.assignee_id) };
    case "AGENT":
      if (row.assignee_id === null) break;
      return { type: "AGENT", id: agentId(row.assignee_id) };
  }
  throw new Error("Stored CRM task assignee is invalid");
}

function mapFieldCandidate(row: FieldCandidateRow): StoredCrmFieldCandidate {
  return {
    candidateId: row.crm_field_candidate_id,
    contactId: contactId(row.contact_id),
    sourceAgentRunId: agentRunId(row.source_agent_run_id),
    sourceMessageId: messageId(row.source_message_id),
    fieldKey: row.field_key,
    proposedValue: parseCandidateValue(row.proposed_value),
    classification: row.classification,
    confidence: Number(row.confidence),
    evidenceType: row.evidence_type,
    evidenceId: row.evidence_id,
    extractorVersion: row.extractor_version,
    status: row.status,
    decisionReason: row.decision_reason,
    appliedChangeId: row.applied_change_id,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

function isFieldKey(value: string): value is CrmFieldKey {
  return FIELD_KEYS.has(value as CrmFieldKey);
}

function parseFieldValue(value: unknown, valueType: string): CrmFieldValue {
  switch (valueType) {
    case "MONEY":
      if (
        typeof value === "object" &&
        value !== null &&
        "amount" in value &&
        "currency" in value &&
        typeof value.amount === "number" &&
        typeof value.currency === "string"
      ) {
        return {
          type: "MONEY",
          amount: value.amount,
          currency: value.currency,
        };
      }
      break;
    case "TEXT":
    case "DATE":
    case "ENUM":
    case "REFERENCE":
      if (typeof value === "string") {
        return { type: valueType, value };
      }
  }
  throw new Error("Stored CRM field value is invalid");
}

function parseCandidateValue(value: unknown): CrmFieldValue {
  if (typeof value !== "object" || value === null || !("type" in value)) {
    throw new Error("Stored CRM candidate value is invalid");
  }
  const type = value.type;
  if (
    type === "MONEY" &&
    "amount" in value &&
    "currency" in value &&
    typeof value.amount === "number" &&
    typeof value.currency === "string"
  ) {
    return { type, amount: value.amount, currency: value.currency };
  }
  if (
    ["TEXT", "DATE", "ENUM", "REFERENCE"].includes(String(type)) &&
    "value" in value &&
    typeof value.value === "string"
  ) {
    return { type, value: value.value } as CrmFieldValue;
  }
  throw new Error("Stored CRM candidate value is invalid");
}

function toStoredValue(value: CrmFieldValue): unknown {
  switch (value.type) {
    case "MONEY":
      return { amount: value.amount, currency: value.currency };
    case "TEXT":
    case "DATE":
    case "ENUM":
    case "REFERENCE":
      return value.value;
  }
}

function assertLiveFieldPolicy(
  definition: {
    readonly ai_write_policy: string;
    readonly status: string;
    readonly validation: Record<string, unknown>;
    readonly value_type: string;
  },
  change: {
    readonly fieldKey: CrmFieldKey;
    readonly nextValue: CrmFieldValue;
    readonly classification: FactClassification;
  },
): void {
  const denied =
    definition.status !== "ACTIVE" ||
    definition.ai_write_policy === "DENY" ||
    (definition.ai_write_policy === "ALLOW_EXPLICIT" &&
      change.classification === "INFERRED") ||
    (definition.ai_write_policy === "REQUIRE_CONFIRMATION" &&
      change.classification !== "CONFIRMED");
  if (denied) {
    throw applicationFailure({
      code: "CRM_FIELD_POLICY_DENIED",
      category: "AUTHORIZATION",
      retryable: false,
      safeMessage: "The live CRM field policy does not permit this update",
      details: { fieldKey: change.fieldKey },
    });
  }
  if (
    !["ALLOW_EXPLICIT", "ALLOW_INFERRED", "REQUIRE_CONFIRMATION"].includes(
      definition.ai_write_policy,
    ) ||
    change.nextValue.type !== definition.value_type
  ) {
    throw liveFieldValueInvalid(change.fieldKey);
  }
  const validation = definition.validation;
  switch (change.nextValue.type) {
    case "MONEY": {
      const currency = validation["currency"];
      const minimum = validation["minimum"];
      const maximum = validation["maximum"];
      if (
        (currency !== undefined && currency !== change.nextValue.currency) ||
        (minimum !== undefined &&
          (typeof minimum !== "number" || change.nextValue.amount < minimum)) ||
        (maximum !== undefined &&
          (typeof maximum !== "number" || change.nextValue.amount > maximum))
      ) {
        throw liveFieldValueInvalid(change.fieldKey);
      }
      return;
    }
    case "ENUM": {
      const allowed = validation["allowed"];
      if (
        allowed !== undefined &&
        (!Array.isArray(allowed) || !allowed.includes(change.nextValue.value))
      ) {
        throw liveFieldValueInvalid(change.fieldKey);
      }
      return;
    }
    case "TEXT":
    case "REFERENCE": {
      const maximum = validation["maxLength"];
      if (
        maximum !== undefined &&
        (typeof maximum !== "number" || change.nextValue.value.length > maximum)
      ) {
        throw liveFieldValueInvalid(change.fieldKey);
      }
      return;
    }
    case "DATE":
      return;
  }
}

function liveFieldValueInvalid(fieldKey: CrmFieldKey): Error {
  return applicationFailure({
    code: "CRM_FIELD_POLICY_MISMATCH",
    category: "VALIDATION",
    retryable: false,
    safeMessage:
      "The extracted CRM value does not match the live field contract",
    details: { fieldKey },
  });
}

async function assertCrmCandidateLineage(
  database: ReturnType<typeof tenantDatabase>,
  scope: TenantScope,
  candidate: CrmFieldCandidate,
): Promise<void> {
  const lineage = await sql<{ valid: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM agent_runtime.agent_runs AS run
      JOIN conversation.conversations AS conversation
        ON conversation.workspace_id = run.workspace_id
       AND conversation.conversation_id = run.conversation_id
      JOIN conversation.messages AS message
        ON message.workspace_id = run.workspace_id
       AND message.message_id = run.input_message_id
      WHERE run.workspace_id = ${scope.workspaceId}::uuid
        AND run.agent_run_id = ${candidate.sourceAgentRunId}::uuid
        AND run.status = 'COMPLETED'
        AND conversation.contact_id = ${candidate.contactId}::uuid
        AND message.message_id = ${candidate.sourceMessageId}::uuid
        AND message.direction = 'INBOUND'
        AND message.sender_type = 'CUSTOMER'
        AND message.status = 'PERSISTED'
        AND ${candidate.evidenceType} = 'MESSAGE'
        AND ${candidate.evidenceId} = message.message_id::text
    ) AS valid
  `.execute(database);
  if (lineage.rows[0]?.valid === true) return;
  throw applicationFailure({
    code: "CRM_EVIDENCE_SCOPE_MISMATCH",
    category: "AUTHORIZATION",
    retryable: false,
    safeMessage:
      "CRM evidence does not belong to the candidate contact and run",
  });
}

async function assertFreshMessageEvidence(
  database: ReturnType<typeof tenantDatabase>,
  scope: TenantScope,
  requestedContactId: ContactId,
  change: {
    readonly fieldKey: CrmFieldKey;
    readonly evidence: CrmEvidence;
  },
): Promise<void> {
  if (change.evidence.type !== "MESSAGE") return;
  const order = await sql<MessageEvidenceOrderRow>`
    SELECT source.message_id::text AS source_message_id,
           source.occurred_at AS source_occurred_at,
           current_message.message_id::text AS current_message_id,
           current_message.occurred_at AS current_occurred_at
    FROM conversation.messages AS source
    JOIN conversation.conversations AS source_conversation
      ON source_conversation.workspace_id = source.workspace_id
     AND source_conversation.conversation_id = source.conversation_id
    JOIN agent_runtime.agent_runs AS source_run
      ON source_run.workspace_id = source.workspace_id
     AND source_run.input_message_id = source.message_id
     AND source_run.agent_run_id = ${change.evidence.agentRunId}::uuid
    LEFT JOIN crm.field_definitions AS definition
      ON definition.workspace_id = source.workspace_id
     AND definition.field_key = ${change.fieldKey}
    LEFT JOIN crm.contact_field_values AS current_field
      ON current_field.workspace_id = definition.workspace_id
     AND current_field.field_definition_id = definition.field_definition_id
     AND current_field.contact_id = ${requestedContactId}::uuid
    LEFT JOIN conversation.messages AS current_message
      ON current_message.workspace_id = current_field.workspace_id
     AND current_message.message_id::text = current_field.evidence_id
     AND current_field.evidence_type = 'MESSAGE'
    WHERE source.workspace_id = ${scope.workspaceId}::uuid
      AND source.message_id::text = ${change.evidence.id}
      AND source_conversation.contact_id = ${requestedContactId}::uuid
      AND source.direction = 'INBOUND'
      AND source.sender_type = 'CUSTOMER'
      AND source.status = 'PERSISTED'
    LIMIT 1
  `.execute(database);
  const row = order.rows[0];
  if (row === undefined) {
    throw applicationFailure({
      code: "CRM_INVALID_EVIDENCE",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "CRM message evidence is unavailable for this contact",
      details: { fieldKey: change.fieldKey },
    });
  }
  if (
    row.current_occurred_at !== null &&
    row.current_message_id !== null &&
    (row.current_occurred_at.getTime() > row.source_occurred_at.getTime() ||
      (row.current_occurred_at.getTime() === row.source_occurred_at.getTime() &&
        row.current_message_id.localeCompare(row.source_message_id) > 0))
  ) {
    throw applicationFailure({
      code: "CRM_STALE_EVIDENCE",
      category: "CONFLICT",
      retryable: false,
      safeMessage: "Newer customer evidence already controls this CRM field",
      details: { fieldKey: change.fieldKey },
    });
  }
}
