import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { CrmFieldCandidate } from "@durbash/crm";
import { PostgresCrmRepository } from "@durbash/crm/postgres";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
} from "@durbash/infra/postgres";
import { ApplyMemoryCandidate, SelectActiveMemory } from "@durbash/memory";
import { PostgresMemoryRepository } from "@durbash/memory/postgres";
import {
  agentRunId,
  contactId,
  conversationId,
  memoryCandidateId,
  messageId,
  principalId,
  requestId,
  sha256,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";

import {
  agentA,
  loadTestConfig,
  principalA,
  workspaceA,
} from "../testing/test-environment.js";

const config = loadTestConfig();
const migrationUrl = config.database.migrationUrl!;
const runtimeConnection = new PostgresConnection({
  url: config.database.workerUrl,
  poolMin: 0,
  poolMax: 2,
  applicationName: "durbash-phase3-state-invariants",
  statementTimeoutMs: 5_000,
  lockTimeoutMs: 2_000,
});
const unitOfWork = new PostgresTenantUnitOfWork(runtimeConnection);
const crmRepository = new PostgresCrmRepository();
const memoryRepository = new PostgresMemoryRepository();

const WORKSPACE_ID = workspaceId(workspaceA);
const PRINCIPAL_ID = principalId(principalA);
const CROSS_CONTACT_TARGET_ID = contactId(
  "30000000-0000-7000-8000-000000000001",
);
const CROSS_CONTACT_SOURCE_ID = contactId(
  "30000000-0000-7000-8000-000000000002",
);
const CONFLICT_CONTACT_ID = contactId("30000000-0000-7000-8000-000000000003");
const PROPERTY_CONTACT_ID = contactId("30000000-0000-7000-8000-000000000004");

const CROSS_CONTACT_CONVERSATION_ID = conversationId(
  "30000000-0000-7000-8000-000000000101",
);
const CONFLICT_CURRENT_CONVERSATION_ID = conversationId(
  "30000000-0000-7000-8000-000000000102",
);
const CONFLICT_STALE_CONVERSATION_ID = conversationId(
  "30000000-0000-7000-8000-000000000103",
);
const PROPERTY_CONVERSATION_ID = conversationId(
  "30000000-0000-7000-8000-000000000104",
);

const CROSS_CONTACT_MESSAGE_ID = messageId(
  "30000000-0000-7000-8000-000000000201",
);
const CONFLICT_CURRENT_MESSAGE_ID = messageId(
  "30000000-0000-7000-8000-000000000202",
);
const CONFLICT_STALE_MESSAGE_ID = messageId(
  "30000000-0000-7000-8000-000000000203",
);
const PROPERTY_MESSAGE_ID = messageId("30000000-0000-7000-8000-000000000204");

const CROSS_CONTACT_RUN_ID = agentRunId("30000000-0000-7000-8000-000000000301");
const CONFLICT_CURRENT_RUN_ID = agentRunId(
  "30000000-0000-7000-8000-000000000302",
);
const CONFLICT_STALE_RUN_ID = agentRunId(
  "30000000-0000-7000-8000-000000000303",
);
const PROPERTY_RUN_ID = agentRunId("30000000-0000-7000-8000-000000000304");

const CROSS_CONTACT_CRM_CANDIDATE_ID = "30000000-0000-7000-8000-000000000401";
const CROSS_CONTACT_MEMORY_CANDIDATE_ID = memoryCandidateId(
  "30000000-0000-7000-8000-000000000402",
);
const CONFLICT_CURRENT_CANDIDATE_ID = memoryCandidateId(
  "30000000-0000-7000-8000-000000000403",
);
const CONFLICT_STALE_CANDIDATE_ID = memoryCandidateId(
  "30000000-0000-7000-8000-000000000404",
);
const PROPERTY_CANDIDATE_ID = memoryCandidateId(
  "30000000-0000-7000-8000-000000000405",
);

const CONTACT_IDS = [
  CROSS_CONTACT_TARGET_ID,
  CROSS_CONTACT_SOURCE_ID,
  CONFLICT_CONTACT_ID,
  PROPERTY_CONTACT_ID,
] as const;
const CONVERSATION_IDS = [
  CROSS_CONTACT_CONVERSATION_ID,
  CONFLICT_CURRENT_CONVERSATION_ID,
  CONFLICT_STALE_CONVERSATION_ID,
  PROPERTY_CONVERSATION_ID,
] as const;
const RUN_IDS = [
  CROSS_CONTACT_RUN_ID,
  CONFLICT_CURRENT_RUN_ID,
  CONFLICT_STALE_RUN_ID,
  PROPERTY_RUN_ID,
] as const;
const MEMORY_CANDIDATE_IDS = [
  CROSS_CONTACT_MEMORY_CANDIDATE_ID,
  CONFLICT_CURRENT_CANDIDATE_ID,
  CONFLICT_STALE_CANDIDATE_ID,
  PROPERTY_CANDIDATE_ID,
] as const;

const actor: ActorContext = Object.freeze({
  requestId: requestId("30000000-0000-7000-8000-000000000501"),
  traceId: traceId("30000000-0000-7000-8000-000000000502"),
  workspaceId: WORKSPACE_ID,
  principalId: PRINCIPAL_ID,
  principalType: "HUMAN",
  authenticationMethod: "DEV_JWT",
  membershipRole: "OWNER",
  grantedPermissions: Object.freeze([
    "crm:read",
    "crm:write",
    "memory:read",
    "memory:write",
  ]),
  permissionsVersion: 1,
});

describe("Phase 3 Postgres state invariants", () => {
  beforeAll(async () => {
    await cleanupFixtures();
    await installFixtures();
  });

  afterAll(async () => {
    try {
      await cleanupFixtures();
    } finally {
      await runtimeConnection.destroy();
    }
  });

  it("rejects CRM and Memory evidence belonging to another contact", async () => {
    const crmCandidate: CrmFieldCandidate = {
      candidateId: CROSS_CONTACT_CRM_CANDIDATE_ID,
      contactId: CROSS_CONTACT_TARGET_ID,
      sourceAgentRunId: CROSS_CONTACT_RUN_ID,
      sourceMessageId: CROSS_CONTACT_MESSAGE_ID,
      fieldKey: "preferred_channel",
      proposedValue: { type: "ENUM", value: "WHATSAPP" },
      classification: "OBSERVED",
      confidence: 1,
      evidenceType: "MESSAGE",
      evidenceId: CROSS_CONTACT_MESSAGE_ID,
      extractorVersion: "phase3-state-invariants-v1",
    };

    await expect(
      unitOfWork.withActor(actor, (scope) =>
        crmRepository.createFieldCandidate(
          scope,
          crmCandidate,
          candidateTime(1),
        ),
      ),
    ).rejects.toMatchObject({ code: "CRM_EVIDENCE_SCOPE_MISMATCH" });

    await expect(
      unitOfWork.withActor(actor, (scope) =>
        new ApplyMemoryCandidate(memoryRepository, () =>
          candidateTime(2),
        ).execute(scope, {
          candidateId: CROSS_CONTACT_MEMORY_CANDIDATE_ID,
          contactId: CROSS_CONTACT_TARGET_ID,
          conversationId: CROSS_CONTACT_CONVERSATION_ID,
          sourceAgentRunId: CROSS_CONTACT_RUN_ID,
          proposedKind: "SEMANTIC_RELATIONSHIP",
          proposedContent: "Cross-contact state must never be accepted.",
          entityType: null,
          entityReference: null,
          semanticKey: "relationship.security.cross_contact",
          semanticValueHash: sha256({ value: "FORBIDDEN" }),
          confidence: 1,
          importance: 80,
          durability: "LONG_TERM",
          sensitivity: "CONFIDENTIAL",
          extractionReason: "DIRECT_CUSTOMER_PREFERENCE",
          policyVersion: 1,
          evidence: {
            type: "MESSAGE",
            id: CROSS_CONTACT_MESSAGE_ID,
            messageId: CROSS_CONTACT_MESSAGE_ID,
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "MEMORY_EVIDENCE_SCOPE_MISMATCH" });

    await expect(readCrossContactCandidateCounts()).resolves.toEqual({
      crm_candidate_count: 0,
      memory_candidate_count: 0,
    });
  });

  it("records a genuine Memory conflict and suppresses its semantic key from active selection", async () => {
    const first = await unitOfWork.withActor(actor, (scope) =>
      new ApplyMemoryCandidate(memoryRepository, () =>
        candidateTime(10),
      ).execute(scope, {
        candidateId: CONFLICT_CURRENT_CANDIDATE_ID,
        contactId: CONFLICT_CONTACT_ID,
        conversationId: CONFLICT_CURRENT_CONVERSATION_ID,
        sourceAgentRunId: CONFLICT_CURRENT_RUN_ID,
        proposedKind: "SEMANTIC_RELATIONSHIP",
        proposedContent: "Prefers a home close to the metro.",
        entityType: null,
        entityReference: null,
        semanticKey: "relationship.preference.transit",
        semanticValueHash: sha256({ value: "NEAR_METRO" }),
        confidence: 1,
        importance: 75,
        durability: "LONG_TERM",
        sensitivity: "CONFIDENTIAL",
        extractionReason: "DIRECT_RELATIONSHIP_PREFERENCE",
        policyVersion: 1,
        evidence: {
          type: "MESSAGE",
          id: CONFLICT_CURRENT_MESSAGE_ID,
          messageId: CONFLICT_CURRENT_MESSAGE_ID,
        },
      }),
    );
    expect(first.outcome).toBe("CREATED");

    const conflicting = await unitOfWork.withActor(actor, (scope) =>
      new ApplyMemoryCandidate(memoryRepository, () =>
        candidateTime(11),
      ).execute(scope, {
        candidateId: CONFLICT_STALE_CANDIDATE_ID,
        contactId: CONFLICT_CONTACT_ID,
        conversationId: CONFLICT_STALE_CONVERSATION_ID,
        sourceAgentRunId: CONFLICT_STALE_RUN_ID,
        proposedKind: "SEMANTIC_RELATIONSHIP",
        proposedContent: "Prefers a quiet area away from the metro.",
        entityType: null,
        entityReference: null,
        semanticKey: "relationship.preference.transit",
        semanticValueHash: sha256({ value: "QUIET_AWAY_FROM_METRO" }),
        confidence: 1,
        importance: 75,
        durability: "LONG_TERM",
        sensitivity: "CONFIDENTIAL",
        extractionReason: "DIRECT_RELATIONSHIP_PREFERENCE",
        policyVersion: 1,
        evidence: {
          type: "MESSAGE",
          id: CONFLICT_STALE_MESSAGE_ID,
          messageId: CONFLICT_STALE_MESSAGE_ID,
        },
      }),
    );
    expect(conflicting).toMatchObject({
      outcome: "CONFLICT",
      candidate: {
        status: "CONFLICT",
        decisionReason: "CONFLICT",
      },
      memory: {
        memoryId: first.memory?.memoryId,
        status: "ACTIVE",
      },
    });

    const selected = await unitOfWork.withActor(actor, (scope) =>
      new SelectActiveMemory(memoryRepository).execute(scope, {
        contactId: CONFLICT_CONTACT_ID,
        entityReferences: [],
        query: "metro preference",
        limit: 10,
        now: candidateTime(20),
      }),
    );
    expect(selected).toEqual([]);
  });

  it("round-trips an accepted property-interest entity and retrieves it by exact reference", async () => {
    const created = await unitOfWork.withActor(actor, (scope) =>
      new ApplyMemoryCandidate(memoryRepository, () =>
        candidateTime(30),
      ).execute(scope, {
        candidateId: PROPERTY_CANDIDATE_ID,
        contactId: PROPERTY_CONTACT_ID,
        conversationId: PROPERTY_CONVERSATION_ID,
        sourceAgentRunId: PROPERTY_RUN_ID,
        proposedKind: "EPISODIC",
        proposedContent: "Expressed interest in property WT-987654.",
        entityType: "PROPERTY",
        entityReference: "WT-987654",
        semanticKey: "relationship.property.interest.wt-987654",
        semanticValueHash: sha256({ value: "INTERESTED" }),
        confidence: 1,
        importance: 65,
        durability: "LONG_TERM",
        sensitivity: "CONFIDENTIAL",
        extractionReason: "DIRECT_PROPERTY_INTEREST",
        policyVersion: 1,
        evidence: {
          type: "MESSAGE",
          id: PROPERTY_MESSAGE_ID,
          messageId: PROPERTY_MESSAGE_ID,
        },
      }),
    );
    expect(created).toMatchObject({
      outcome: "CREATED",
      memory: {
        entityType: "PROPERTY",
        entityReference: "WT-987654",
      },
    });

    const selected = await unitOfWork.withActor(actor, (scope) =>
      new SelectActiveMemory(memoryRepository).execute(scope, {
        contactId: PROPERTY_CONTACT_ID,
        entityReferences: ["WT-987654"],
        limit: 10,
        now: candidateTime(40),
      }),
    );
    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatchObject({
      memoryId: created.memory?.memoryId,
      kind: "EPISODIC",
      entityType: "PROPERTY",
      entityReference: "WT-987654",
      status: "ACTIVE",
    });
  });
});

function candidateTime(offsetMinutes: number): Date {
  return new Date(Date.UTC(2026, 8, 1, 13, offsetMinutes));
}

async function installFixtures(): Promise<void> {
  await withOwner(async (client) => {
    await client.query(
      `INSERT INTO crm.contacts (
         workspace_id, contact_id, display_name, created_by_principal_id
       ) VALUES
         ($1::uuid, $2::uuid, 'Phase 3 cross-contact target', $6::uuid),
         ($1::uuid, $3::uuid, 'Phase 3 cross-contact source', $6::uuid),
         ($1::uuid, $4::uuid, 'Phase 3 conflict contact', $6::uuid),
         ($1::uuid, $5::uuid, 'Phase 3 property contact', $6::uuid)`,
      [
        workspaceA,
        CROSS_CONTACT_TARGET_ID,
        CROSS_CONTACT_SOURCE_ID,
        CONFLICT_CONTACT_ID,
        PROPERTY_CONTACT_ID,
        principalA,
      ],
    );
    await client.query(
      `INSERT INTO conversation.conversations (
         workspace_id, conversation_id, contact_id, agent_id,
         version, last_message_sequence, created_by_principal_id
       ) VALUES
         ($1::uuid, $2::uuid, $6::uuid, $9::uuid, 2, 1, $10::uuid),
         ($1::uuid, $3::uuid, $7::uuid, $9::uuid, 2, 1, $10::uuid),
         ($1::uuid, $4::uuid, $7::uuid, $9::uuid, 2, 1, $10::uuid),
         ($1::uuid, $5::uuid, $8::uuid, $9::uuid, 2, 1, $10::uuid)`,
      [
        workspaceA,
        CROSS_CONTACT_CONVERSATION_ID,
        CONFLICT_CURRENT_CONVERSATION_ID,
        CONFLICT_STALE_CONVERSATION_ID,
        PROPERTY_CONVERSATION_ID,
        CROSS_CONTACT_SOURCE_ID,
        CONFLICT_CONTACT_ID,
        PROPERTY_CONTACT_ID,
        agentA,
        principalA,
      ],
    );
    await client.query(
      `INSERT INTO conversation.messages (
         workspace_id, message_id, conversation_id, sequence_number,
         direction, sender_type, body_text, content, status, occurred_at
       ) VALUES
         ($1::uuid, $2::uuid, $6::uuid, 1, 'INBOUND', 'CUSTOMER',
          'Use WhatsApp.', '{"format":"PLAIN_TEXT"}'::jsonb, 'PERSISTED',
          '2026-09-01 12:00:00+00'),
         ($1::uuid, $3::uuid, $7::uuid, 1, 'INBOUND', 'CUSTOMER',
          'I prefer a home close to the metro.',
          '{"format":"PLAIN_TEXT"}'::jsonb, 'PERSISTED',
          '2026-09-01 12:20:00+00'),
         ($1::uuid, $4::uuid, $8::uuid, 1, 'INBOUND', 'CUSTOMER',
          'I prefer a quiet area away from the metro.',
          '{"format":"PLAIN_TEXT"}'::jsonb, 'PERSISTED',
          '2026-09-01 12:19:00+00'),
         ($1::uuid, $5::uuid, $9::uuid, 1, 'INBOUND', 'CUSTOMER',
          'I shortlisted WT-987654.',
          '{"format":"PLAIN_TEXT"}'::jsonb, 'PERSISTED',
          '2026-09-01 12:40:00+00')`,
      [
        workspaceA,
        CROSS_CONTACT_MESSAGE_ID,
        CONFLICT_CURRENT_MESSAGE_ID,
        CONFLICT_STALE_MESSAGE_ID,
        PROPERTY_MESSAGE_ID,
        CROSS_CONTACT_CONVERSATION_ID,
        CONFLICT_CURRENT_CONVERSATION_ID,
        CONFLICT_STALE_CONVERSATION_ID,
        PROPERTY_CONVERSATION_ID,
      ],
    );
    await client.query(
      `INSERT INTO agent_runtime.agent_runs (
         workspace_id, agent_run_id, conversation_id, input_message_id,
         input_sequence_number, conversation_version_at_admission,
         agent_id, agent_config_version_id, initiated_by_principal_id,
         status, execution_provider, execution_model, tool_registry_version,
         context_policy_version, limits, correlation_id,
         created_at, started_at, completed_at
       ) VALUES
         ($1::uuid, $2::uuid, $6::uuid, $10::uuid, 1, 2,
          $14::uuid, $15::uuid, $16::uuid, 'COMPLETED', 'fake',
          'scripted-phase1', 1, 2, '{}'::jsonb, 'phase3-cross-contact',
          '2026-09-01 12:00:01+00', '2026-09-01 12:00:01+00',
          '2026-09-01 12:00:02+00'),
         ($1::uuid, $3::uuid, $7::uuid, $11::uuid, 1, 2,
          $14::uuid, $15::uuid, $16::uuid, 'COMPLETED', 'fake',
          'scripted-phase1', 1, 2, '{}'::jsonb, 'phase3-conflict-current',
          '2026-09-01 12:20:01+00', '2026-09-01 12:20:01+00',
          '2026-09-01 12:20:02+00'),
         ($1::uuid, $4::uuid, $8::uuid, $12::uuid, 1, 2,
          $14::uuid, $15::uuid, $16::uuid, 'COMPLETED', 'fake',
          'scripted-phase1', 1, 2, '{}'::jsonb, 'phase3-conflict-stale',
          '2026-09-01 12:19:01+00', '2026-09-01 12:19:01+00',
          '2026-09-01 12:19:02+00'),
         ($1::uuid, $5::uuid, $9::uuid, $13::uuid, 1, 2,
          $14::uuid, $15::uuid, $16::uuid, 'COMPLETED', 'fake',
          'scripted-phase1', 1, 2, '{}'::jsonb, 'phase3-property',
          '2026-09-01 12:40:01+00', '2026-09-01 12:40:01+00',
          '2026-09-01 12:40:02+00')`,
      [
        workspaceA,
        CROSS_CONTACT_RUN_ID,
        CONFLICT_CURRENT_RUN_ID,
        CONFLICT_STALE_RUN_ID,
        PROPERTY_RUN_ID,
        CROSS_CONTACT_CONVERSATION_ID,
        CONFLICT_CURRENT_CONVERSATION_ID,
        CONFLICT_STALE_CONVERSATION_ID,
        PROPERTY_CONVERSATION_ID,
        CROSS_CONTACT_MESSAGE_ID,
        CONFLICT_CURRENT_MESSAGE_ID,
        CONFLICT_STALE_MESSAGE_ID,
        PROPERTY_MESSAGE_ID,
        agentA,
        "00000000-0000-7000-8000-000000000309",
        principalA,
      ],
    );
  });
}

async function cleanupFixtures(): Promise<void> {
  await withOwner(async (client) => {
    await client.query(
      `DELETE FROM memory.memory_candidates
        WHERE workspace_id = $1::uuid
          AND memory_candidate_id = ANY($2::uuid[])`,
      [workspaceA, MEMORY_CANDIDATE_IDS],
    );
    await client.query(
      `DELETE FROM memory.memory_evidence
        WHERE workspace_id = $1::uuid
          AND memory_id IN (
            SELECT memory_id
              FROM memory.memory_records
             WHERE workspace_id = $1::uuid
               AND contact_id = ANY($2::uuid[])
          )`,
      [workspaceA, CONTACT_IDS],
    );
    await client.query(
      `DELETE FROM memory.memory_records
        WHERE workspace_id = $1::uuid
          AND contact_id = ANY($2::uuid[])`,
      [workspaceA, CONTACT_IDS],
    );
    await client.query(
      `DELETE FROM crm.field_candidates
        WHERE workspace_id = $1::uuid
          AND crm_field_candidate_id = $2::uuid`,
      [workspaceA, CROSS_CONTACT_CRM_CANDIDATE_ID],
    );
    await client.query(
      `DELETE FROM agent_runtime.agent_runs
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [workspaceA, RUN_IDS],
    );
    await client.query(
      `DELETE FROM conversation.messages
        WHERE workspace_id = $1::uuid
          AND conversation_id = ANY($2::uuid[])`,
      [workspaceA, CONVERSATION_IDS],
    );
    await client.query(
      `DELETE FROM conversation.conversations
        WHERE workspace_id = $1::uuid
          AND conversation_id = ANY($2::uuid[])`,
      [workspaceA, CONVERSATION_IDS],
    );
    await client.query(
      `DELETE FROM crm.contacts
        WHERE workspace_id = $1::uuid
          AND contact_id = ANY($2::uuid[])`,
      [workspaceA, CONTACT_IDS],
    );
  });
}

async function readCrossContactCandidateCounts(): Promise<{
  readonly crm_candidate_count: number;
  readonly memory_candidate_count: number;
}> {
  return withOwner(async (client) => {
    const result = await client.query<{
      crm_candidate_count: number;
      memory_candidate_count: number;
    }>(
      `SELECT (
                SELECT count(*)::integer
                  FROM crm.field_candidates
                 WHERE workspace_id = $1::uuid
                   AND crm_field_candidate_id = $2::uuid
              ) AS crm_candidate_count,
              (
                SELECT count(*)::integer
                  FROM memory.memory_candidates
                 WHERE workspace_id = $1::uuid
                   AND memory_candidate_id = $3::uuid
              ) AS memory_candidate_count`,
      [
        workspaceA,
        CROSS_CONTACT_CRM_CANDIDATE_ID,
        CROSS_CONTACT_MEMORY_CANDIDATE_ID,
      ],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("Candidate counts were unavailable");
    return row;
  });
}

async function withOwner<T>(
  work: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({ connectionString: migrationUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}
