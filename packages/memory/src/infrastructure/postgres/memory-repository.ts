import { sql, type QueryResult } from "kysely";

import { tenantDatabase } from "@durbash/infra/postgres";
import {
  agentRunId,
  applicationFailure,
  contactId,
  conversationId,
  memoryCandidateId,
  memoryId,
  messageId,
  workspaceId,
  type ContactId,
  type ConversationId,
  type TenantScope,
} from "@durbash/shared";

import type {
  ActiveMemoryQuery,
  ApplyMemoryCandidateResult,
  CreateMemoryCandidateResult,
  MemoryRepository,
  UpsertConversationSummaryInput,
  UpsertConversationSummaryResult,
} from "../../application/ports/memory-repository.js";
import {
  decideMemoryCandidate,
  semanticMemoryValueHash,
} from "../../domain/memory-rules.js";
import type {
  ConversationSummary,
  MemoryCandidate,
  MemoryCandidateDecisionCode,
  MemoryCandidateStatus,
  MemoryDurability,
  MemoryEvidence,
  MemoryKind,
  MemoryRecord,
  MemorySensitivity,
  MemoryStatus,
} from "../../domain/memory.js";

interface MemoryRow {
  workspace_id: string;
  memory_id: string;
  contact_id: string;
  kind: MemoryKind;
  content: string;
  semantic_key: string | null;
  semantic_value_hash: string | null;
  status: MemoryStatus;
  confidence: string | number;
  importance: string | number;
  sensitivity: MemorySensitivity;
  entity_type: string | null;
  entity_reference: string | null;
  evidence_type: MemoryEvidence["type"];
  evidence_id: string;
  source_agent_run_id: string | null;
  supersedes_memory_id: string | null;
  reinforcement_count: string | number;
  last_reinforced_at: Date | null;
  expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface CandidateRow {
  workspace_id: string;
  memory_candidate_id: string;
  contact_id: string;
  conversation_id: string;
  source_agent_run_id: string;
  proposed_kind: Exclude<MemoryKind, "SUMMARY">;
  proposed_content: string;
  entity_type: string | null;
  entity_reference: string | null;
  evidence_type: MemoryEvidence["type"];
  evidence_id: string;
  confidence: string | number;
  dedupe_key: string;
  semantic_key: string | null;
  semantic_value_hash: string | null;
  importance: string | number;
  durability: MemoryDurability;
  sensitivity: MemorySensitivity;
  extraction_reason: string;
  policy_version: string | number;
  status: MemoryCandidateStatus;
  decision_reason: string | null;
  accepted_memory_id: string | null;
  created_at: Date;
}

interface EvidenceRow {
  memory_id: string;
  evidence_type: string;
  evidence_id: string;
  created_at: Date;
}

interface InsertedEvidenceRow {
  memory_evidence_id: string;
}

interface MessageEvidenceClockRow {
  occurred_at: Date | null;
}

type MemoryDatabase = ReturnType<typeof tenantDatabase>;

interface SummaryRow {
  workspace_id: string;
  conversation_id: string;
  summary: string;
  through_sequence: string | number;
  version: string | number;
  updated_at: Date;
}

export class PostgresMemoryRepository implements MemoryRepository {
  async listActive(
    scope: TenantScope,
    query: ActiveMemoryQuery,
  ): Promise<readonly MemoryRecord[]> {
    const entityMatch = sql<boolean>`
            CASE WHEN ${query.entityReferences.length === 0} THEN false ELSE
              COALESCE(
              pg_catalog.regexp_replace(
                pg_catalog.lower(entity_reference),
                '[^[:alnum:]]+',
                ' ',
                'g'
              ) = ANY(${query.entityReferences}::text[]),
              false
              )
            END
          `;
    const overlapScore = sql<number>`
            CASE WHEN ${query.queryTerms.length === 0} THEN 0 ELSE (
              SELECT pg_catalog.count(*)::integer
              FROM pg_catalog.unnest(${query.queryTerms}::text[]) AS search_term(term)
              WHERE pg_catalog.strpos(
                ' ' || pg_catalog.regexp_replace(
                  pg_catalog.lower(
                    pg_catalog.concat_ws(
                      ' ', content, entity_type, entity_reference
                    )
                  ),
                  '[^[:alnum:]]+',
                  ' ',
                  'g'
                ) || ' ',
                ' ' || search_term.term || ' '
              ) > 0
            )
            END
          `;
    const queryMatch = sql<boolean>`${overlapScore} > 0`;
    const relevanceRequired = query.queryTerms.length > 0;
    const result = await sql<MemoryRow>`
      SELECT workspace_id,
             memory_id,
             contact_id,
             kind,
             content,
             semantic_key,
             semantic_value_hash,
             status,
             confidence,
             importance,
             sensitivity,
             entity_type,
             entity_reference,
             evidence_type,
             evidence_id,
             source_agent_run_id,
             supersedes_memory_id,
             reinforcement_count,
             last_reinforced_at,
             expires_at,
             created_at,
             updated_at
      FROM memory.memory_records
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND contact_id = ${query.contactId}::uuid
        AND status = 'ACTIVE'
        AND (expires_at IS NULL OR expires_at > ${query.now})
        AND COALESCE((
          SELECT candidate.status <> 'CONFLICT'
          FROM memory.memory_candidates AS candidate
          WHERE candidate.workspace_id = memory_records.workspace_id
            AND candidate.contact_id = memory_records.contact_id
            AND candidate.semantic_key = memory_records.semantic_key
            AND candidate.status IN ('ACCEPTED', 'CONFLICT')
          ORDER BY candidate.created_at DESC,
                   candidate.memory_candidate_id DESC
          LIMIT 1
        ), true)
        AND (${!relevanceRequired} OR ${entityMatch} OR ${queryMatch})
      ORDER BY ${entityMatch} DESC,
               ${overlapScore} DESC,
               importance DESC,
               confidence DESC,
               created_at DESC,
               memory_id
      LIMIT ${query.candidateLimit}
    `.execute(tenantDatabase(scope));
    return loadMemoryEvidence(tenantDatabase(scope), result.rows);
  }

  async listCandidates(
    scope: TenantScope,
    requestedContactId: ContactId,
    limit: number,
  ): Promise<readonly MemoryCandidate[]> {
    const result = await sql<CandidateRow>`
      SELECT workspace_id,
             memory_candidate_id,
             contact_id,
             conversation_id,
             source_agent_run_id,
             proposed_kind,
             proposed_content,
             entity_type,
             entity_reference,
             evidence_type,
             evidence_id,
             confidence,
             dedupe_key,
             semantic_key,
             semantic_value_hash,
             importance,
             durability,
             sensitivity,
             extraction_reason,
             policy_version,
             status,
             decision_reason,
             accepted_memory_id,
             created_at
      FROM memory.memory_candidates
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND contact_id = ${requestedContactId}::uuid
      ORDER BY created_at DESC, memory_candidate_id
      LIMIT ${limit}
    `.execute(tenantDatabase(scope));
    return result.rows.map(mapCandidate);
  }

  async findEquivalent(
    scope: TenantScope,
    requestedContactId: ContactId,
    normalizedKey: string,
  ): Promise<MemoryRecord | MemoryCandidate | null> {
    const database = tenantDatabase(scope);
    const candidate = await sql<CandidateRow>`
      SELECT workspace_id,
             memory_candidate_id,
             contact_id,
             conversation_id,
             source_agent_run_id,
             proposed_kind,
             proposed_content,
             entity_type,
             entity_reference,
             evidence_type,
             evidence_id,
             confidence,
             dedupe_key,
             semantic_key,
             semantic_value_hash,
             importance,
             durability,
             sensitivity,
             extraction_reason,
             policy_version,
             status,
             decision_reason,
             accepted_memory_id,
             created_at
      FROM memory.memory_candidates
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND contact_id = ${requestedContactId}::uuid
        AND dedupe_key = ${normalizedKey}
      LIMIT 1
    `.execute(database);
    const candidateRow = candidate.rows[0];
    if (candidateRow !== undefined) return mapCandidate(candidateRow);

    const record = await sql<MemoryRow>`
      SELECT workspace_id,
             memory_id,
             contact_id,
             kind,
             content,
             semantic_key,
             semantic_value_hash,
             status,
             confidence,
             importance,
             sensitivity,
             entity_type,
             entity_reference,
             evidence_type,
             evidence_id,
             source_agent_run_id,
             supersedes_memory_id,
             reinforcement_count,
             last_reinforced_at,
             expires_at,
             created_at,
             updated_at
      FROM memory.memory_records
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND contact_id = ${requestedContactId}::uuid
        AND status = 'ACTIVE'
        AND (
          kind || ':' || pg_catalog.lower(
            pg_catalog.btrim(
              pg_catalog.regexp_replace(content, '[^[:alnum:]]+', ' ', 'g')
            )
          )
        ) = ${normalizedKey}
      LIMIT 1
    `.execute(database);
    const recordRow = record.rows[0];
    if (recordRow === undefined) return null;
    return (await loadMemoryEvidence(database, [recordRow]))[0] ?? null;
  }

  async createCandidate(
    scope: TenantScope,
    candidate: MemoryCandidate,
  ): Promise<CreateMemoryCandidateResult> {
    const database = tenantDatabase(scope);
    await assertCandidateLineage(database, scope, candidate);
    await lockSemanticKey(
      database,
      scope,
      candidate.contactId,
      candidate.normalizedKey,
    );
    const existing = await this.findEquivalent(
      scope,
      candidate.contactId,
      candidate.normalizedKey,
    );
    if (existing !== null) {
      if ("candidateId" in existing) {
        return { kind: "DUPLICATE", candidate: existing };
      }
      throw new Error("Equivalent curated memory already exists");
    }
    const inserted = await sql<CandidateRow>`
      INSERT INTO memory.memory_candidates (
        workspace_id,
        memory_candidate_id,
        contact_id,
        conversation_id,
        source_agent_run_id,
        proposed_kind,
        proposed_content,
        entity_type,
        entity_reference,
        evidence_type,
        evidence_id,
        confidence,
        dedupe_key,
        semantic_key,
        semantic_value_hash,
        importance,
        durability,
        sensitivity,
        extraction_reason,
        policy_version,
        status,
        created_at
      ) VALUES (
        ${scope.workspaceId}::uuid,
        ${candidate.candidateId}::uuid,
        ${candidate.contactId}::uuid,
        ${candidate.conversationId}::uuid,
        ${candidate.sourceAgentRunId}::uuid,
        ${candidate.proposedKind},
        ${candidate.proposedContent},
        ${candidate.entityType},
        ${candidate.entityReference},
        ${candidate.evidence.type},
        ${candidate.evidence.id},
        ${candidate.confidence},
        ${candidate.normalizedKey},
        ${candidate.semanticKey},
        ${candidate.semanticValueHash},
        ${candidate.importance},
        ${candidate.durability},
        ${candidate.sensitivity},
        ${candidate.extractionReason},
        ${candidate.policyVersion},
        'CANDIDATE',
        ${candidate.createdAt}
      )
      RETURNING workspace_id,
                memory_candidate_id,
                contact_id,
                conversation_id,
                source_agent_run_id,
                proposed_kind,
                proposed_content,
                entity_type,
                entity_reference,
                evidence_type,
                evidence_id,
                confidence,
                dedupe_key,
                semantic_key,
                semantic_value_hash,
                importance,
                durability,
                sensitivity,
                extraction_reason,
                policy_version,
                status,
                decision_reason,
                accepted_memory_id,
                created_at
    `.execute(database);
    const insertedRow = inserted.rows[0];
    if (insertedRow !== undefined) {
      return { kind: "CREATED", candidate: mapCandidate(insertedRow) };
    }
    throw new Error("Memory candidate insertion returned no row");
  }

  async applyCandidate(
    scope: TenantScope,
    candidate: MemoryCandidate,
  ): Promise<ApplyMemoryCandidateResult> {
    const database = tenantDatabase(scope);
    await assertCandidateLineage(database, scope, candidate);
    await lockSemanticKey(
      database,
      scope,
      candidate.contactId,
      candidate.semanticKey,
    );

    const replay = await findRunCandidate(database, scope, candidate);
    if (replay !== null) {
      const replayCandidate = mapCandidate(replay);
      const memory =
        replay.accepted_memory_id === null
          ? null
          : await loadMemoryById(database, scope, replay.accepted_memory_id);
      if (!sameCandidateInput(replayCandidate, candidate)) {
        return {
          outcome: "CONFLICT",
          candidate: replayCandidate,
          memory,
          supersededMemoryId: memory?.supersedesMemoryId ?? null,
          supersededMemory:
            memory?.supersedesMemoryId === null ||
            memory?.supersedesMemoryId === undefined
              ? null
              : await loadMemoryById(
                  database,
                  scope,
                  memory.supersedesMemoryId,
                ),
        };
      }
      return {
        outcome: "REPLAYED",
        candidate: replayCandidate,
        memory,
        supersededMemoryId: memory?.supersedesMemoryId ?? null,
        supersededMemory:
          memory?.supersedesMemoryId === null ||
          memory?.supersedesMemoryId === undefined
            ? null
            : await loadMemoryById(database, scope, memory.supersedesMemoryId),
      };
    }

    const insertedCandidate = await insertCandidate(database, scope, candidate);
    if (
      candidate.durability !== "LONG_TERM" ||
      candidate.sensitivity === "RESTRICTED"
    ) {
      const rejected = await decideCandidate(
        database,
        scope,
        insertedCandidate.candidateId,
        "REJECTED",
        null,
      );
      return {
        outcome: "REJECTED",
        candidate: rejected,
        memory: null,
        supersededMemoryId: null,
        supersededMemory: null,
      };
    }

    await sql`
      UPDATE memory.memory_records
      SET status = 'EXPIRED'
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND contact_id = ${candidate.contactId}::uuid
        AND semantic_key = ${candidate.semanticKey}
        AND status = 'ACTIVE'
        AND expires_at IS NOT NULL
        AND expires_at <= ${candidate.createdAt}
    `.execute(database);

    const active = await findActiveSemanticMemory(
      database,
      scope,
      candidate.contactId,
      candidate.semanticKey,
    );
    if (active === null) {
      const creationDecision = decideMemoryCandidate(candidate, {
        activeMemory: null,
        hasIndependentEvidence: false,
        newerDirectEvidence: false,
      });
      if (creationDecision === "REJECTED") {
        const rejected = await decideCandidate(
          database,
          scope,
          insertedCandidate.candidateId,
          "REJECTED",
          null,
        );
        return {
          outcome: "REJECTED",
          candidate: rejected,
          memory: null,
          supersededMemoryId: null,
          supersededMemory: null,
        };
      }
      const created = await createActiveMemory(
        database,
        scope,
        candidate,
        null,
      );
      await appendMemoryEvidence(
        database,
        scope,
        created.memoryId,
        candidate.evidence,
      );
      const accepted = await decideCandidate(
        database,
        scope,
        insertedCandidate.candidateId,
        "CREATED",
        created.memoryId,
      );
      return {
        outcome: "CREATED",
        candidate: accepted,
        memory:
          (await loadMemoryById(database, scope, created.memoryId)) ?? created,
        supersededMemoryId: null,
        supersededMemory: null,
      };
    }

    if (active.semantic_value_hash === candidate.semanticValueHash) {
      const independent = await appendMemoryEvidence(
        database,
        scope,
        memoryId(active.memory_id),
        candidate.evidence,
      );
      const decision = decideMemoryCandidate(candidate, {
        activeMemory: { semanticValueHash: active.semantic_value_hash },
        hasIndependentEvidence: independent,
        newerDirectEvidence: false,
      });
      if (decision === "DUPLICATE") {
        const duplicate = await decideCandidate(
          database,
          scope,
          insertedCandidate.candidateId,
          "DUPLICATE",
          null,
        );
        return {
          outcome: "DUPLICATE",
          candidate: duplicate,
          memory:
            (await loadMemoryById(database, scope, active.memory_id)) ??
            mapMemory(active),
          supersededMemoryId: null,
          supersededMemory: null,
        };
      }
      const reinforcedResult = await sql<MemoryRow>`
        UPDATE memory.memory_records
        SET reinforcement_count = reinforcement_count + 1,
            last_reinforced_at = ${candidate.createdAt},
            confidence = GREATEST(
              confidence,
              ${candidate.confidence}::numeric
            ),
            importance = GREATEST(
              importance,
              ${candidate.importance}::smallint
            )
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND memory_id = ${active.memory_id}::uuid
        RETURNING ${memoryReturningColumns()}
      `.execute(database);
      const reinforced = reinforcedResult.rows[0];
      if (reinforced === undefined) {
        throw new Error("Active memory disappeared during reinforcement");
      }
      const accepted = await decideCandidate(
        database,
        scope,
        insertedCandidate.candidateId,
        "REINFORCED",
        memoryId(reinforced.memory_id),
      );
      return {
        outcome: "REINFORCED",
        candidate: accepted,
        memory:
          (await loadMemoryById(database, scope, reinforced.memory_id)) ??
          mapMemory(reinforced),
        supersededMemoryId: null,
        supersededMemory: null,
      };
    }

    const newerDirectEvidence = await isNewerDirectEvidence(
      database,
      scope,
      candidate,
      active,
    );
    const conflictDecision = decideMemoryCandidate(candidate, {
      activeMemory: { semanticValueHash: active.semantic_value_hash },
      hasIndependentEvidence: false,
      newerDirectEvidence,
    });
    if (conflictDecision !== "SUPERSEDED") {
      const conflict = await decideCandidate(
        database,
        scope,
        insertedCandidate.candidateId,
        "CONFLICT",
        null,
      );
      return {
        outcome: "CONFLICT",
        candidate: conflict,
        memory:
          (await loadMemoryById(database, scope, active.memory_id)) ??
          mapMemory(active),
        supersededMemoryId: null,
        supersededMemory: null,
      };
    }

    await sql`
      UPDATE memory.memory_records
      SET status = 'SUPERSEDED'
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND memory_id = ${active.memory_id}::uuid
        AND status = 'ACTIVE'
    `.execute(database);
    const replacement = await createActiveMemory(
      database,
      scope,
      candidate,
      memoryId(active.memory_id),
    );
    await appendMemoryEvidence(
      database,
      scope,
      replacement.memoryId,
      candidate.evidence,
    );
    const accepted = await decideCandidate(
      database,
      scope,
      insertedCandidate.candidateId,
      "SUPERSEDED",
      replacement.memoryId,
    );
    const supersededMemory = await loadMemoryById(
      database,
      scope,
      active.memory_id,
    );
    if (supersededMemory === null) {
      throw new Error("Superseded memory disappeared during replacement");
    }
    return {
      outcome: "SUPERSEDED",
      candidate: accepted,
      memory:
        (await loadMemoryById(database, scope, replacement.memoryId)) ??
        replacement,
      supersededMemoryId: memoryId(active.memory_id),
      supersededMemory,
    };
  }

  async getConversationSummary(
    scope: TenantScope,
    requestedConversationId: ConversationId,
  ): Promise<ConversationSummary | null> {
    const result = await sql<SummaryRow>`
      SELECT workspace_id,
             conversation_id,
             summary,
             through_sequence,
             version,
             updated_at
      FROM memory.conversation_summaries
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND conversation_id = ${requestedConversationId}::uuid
      LIMIT 1
    `.execute(tenantDatabase(scope));
    const row = result.rows[0];
    return row === undefined ? null : mapSummary(row);
  }

  async upsertConversationSummary(
    scope: TenantScope,
    input: UpsertConversationSummaryInput,
  ): Promise<UpsertConversationSummaryResult> {
    const database = tenantDatabase(scope);
    let result: QueryResult<SummaryRow>;
    if (input.expectedVersion === null) {
      result = await sql<SummaryRow>`
        INSERT INTO memory.conversation_summaries (
          workspace_id,
          conversation_id,
          contact_id,
          summary,
          through_sequence,
          source_agent_run_id
        )
        SELECT ${scope.workspaceId}::uuid,
               conversation_id,
               contact_id,
               ${input.summary},
               ${input.throughSequence},
               ${input.sourceAgentRunId}::uuid
        FROM conversation.conversations
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND conversation_id = ${input.conversationId}::uuid
        ON CONFLICT (workspace_id, conversation_id) DO NOTHING
        RETURNING workspace_id,
                  conversation_id,
                  summary,
                  through_sequence,
                  version,
                  updated_at
      `.execute(database);
    } else {
      result = await sql<SummaryRow>`
        UPDATE memory.conversation_summaries
        SET summary = ${input.summary},
            through_sequence = ${input.throughSequence},
            source_agent_run_id = ${input.sourceAgentRunId}::uuid,
            version = version + 1
        WHERE workspace_id = ${scope.workspaceId}::uuid
          AND conversation_id = ${input.conversationId}::uuid
          AND version = ${input.expectedVersion}
        RETURNING workspace_id,
                  conversation_id,
                  summary,
                  through_sequence,
                  version,
                  updated_at
      `.execute(database);
    }
    const row = result.rows[0];
    if (row !== undefined) return { kind: "APPLIED", summary: mapSummary(row) };
    const actual = await this.getConversationSummary(
      scope,
      input.conversationId,
    );
    return {
      kind: "VERSION_CONFLICT",
      actualVersion: actual?.version ?? 0,
    };
  }
}

function mapMemory(
  row: MemoryRow,
  evidence: readonly MemoryEvidence[] = [mapEvidence(row)],
): MemoryRecord {
  return {
    workspaceId: workspaceId(row.workspace_id),
    memoryId: memoryId(row.memory_id),
    contactId: contactId(row.contact_id),
    kind: row.kind,
    content: row.content,
    semanticKey: row.semantic_key,
    semanticValueHash: row.semantic_value_hash,
    status: row.status,
    confidence: Number(row.confidence),
    importance: Number(row.importance),
    sensitivity: row.sensitivity,
    entityType: row.entity_type,
    entityReference: row.entity_reference,
    evidence,
    sourceAgentRunId:
      row.source_agent_run_id === null
        ? null
        : agentRunId(row.source_agent_run_id),
    supersedesMemoryId:
      row.supersedes_memory_id === null
        ? null
        : memoryId(row.supersedes_memory_id),
    reinforcementCount: Number(row.reinforcement_count),
    lastReinforcedAt: row.last_reinforced_at,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapCandidate(row: CandidateRow): MemoryCandidate {
  return {
    workspaceId: workspaceId(row.workspace_id),
    candidateId: memoryCandidateId(row.memory_candidate_id),
    contactId: contactId(row.contact_id),
    conversationId: conversationId(row.conversation_id),
    sourceAgentRunId: agentRunId(row.source_agent_run_id),
    proposedKind: row.proposed_kind,
    proposedContent: row.proposed_content,
    entityType: row.entity_type,
    entityReference: row.entity_reference,
    normalizedKey: row.dedupe_key,
    semanticKey:
      row.semantic_key ??
      `legacy.${row.proposed_kind.toLocaleLowerCase("en-US")}.${row.memory_candidate_id.replaceAll("-", "").slice(0, 32)}`,
    semanticValueHash:
      row.semantic_value_hash ?? semanticMemoryValueHash(row.proposed_content),
    confidence: Number(row.confidence),
    importance: Number(row.importance),
    durability: row.durability,
    sensitivity: row.sensitivity,
    extractionReason: row.extraction_reason,
    policyVersion: Number(row.policy_version),
    evidence: {
      type: row.evidence_type,
      id: row.evidence_id,
      messageId:
        row.evidence_type === "MESSAGE"
          ? parseOptionalMessageId(row.evidence_id)
          : null,
    },
    status: row.status,
    decisionReason: parseDecisionReason(row.decision_reason),
    rejectionReason: row.decision_reason,
    createdAt: row.created_at,
  };
}

async function lockSemanticKey(
  database: MemoryDatabase,
  scope: TenantScope,
  requestedContactId: ContactId,
  semanticKey: string,
): Promise<void> {
  const lockIdentity = `${scope.workspaceId}:${requestedContactId}:${semanticKey}`;
  await sql`
    SELECT pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(${lockIdentity}, 0)
    )
  `.execute(database);
}

async function findRunCandidate(
  database: MemoryDatabase,
  scope: TenantScope,
  candidate: MemoryCandidate,
): Promise<CandidateRow | null> {
  const result = await sql<CandidateRow>`
    SELECT workspace_id,
           memory_candidate_id,
           contact_id,
           conversation_id,
           source_agent_run_id,
           proposed_kind,
           proposed_content,
           entity_type,
           entity_reference,
           evidence_type,
           evidence_id,
           confidence,
           dedupe_key,
           semantic_key,
           semantic_value_hash,
           importance,
           durability,
           sensitivity,
           extraction_reason,
           policy_version,
           status,
           decision_reason,
           accepted_memory_id,
           created_at
    FROM memory.memory_candidates
    WHERE workspace_id = ${scope.workspaceId}::uuid
      AND contact_id = ${candidate.contactId}::uuid
      AND source_agent_run_id = ${candidate.sourceAgentRunId}::uuid
      AND (
        memory_candidate_id = ${candidate.candidateId}::uuid
        OR semantic_key = ${candidate.semanticKey}
      )
    LIMIT 1
    FOR UPDATE
  `.execute(database);
  return result.rows[0] ?? null;
}

async function insertCandidate(
  database: MemoryDatabase,
  scope: TenantScope,
  candidate: MemoryCandidate,
): Promise<MemoryCandidate> {
  const result = await sql<CandidateRow>`
    INSERT INTO memory.memory_candidates (
      workspace_id,
      memory_candidate_id,
      contact_id,
      conversation_id,
      source_agent_run_id,
      proposed_kind,
      proposed_content,
      entity_type,
      entity_reference,
      evidence_type,
      evidence_id,
      confidence,
      dedupe_key,
      semantic_key,
      semantic_value_hash,
      importance,
      durability,
      sensitivity,
      extraction_reason,
      policy_version,
      status,
      created_at
    ) VALUES (
      ${scope.workspaceId}::uuid,
      ${candidate.candidateId}::uuid,
      ${candidate.contactId}::uuid,
      ${candidate.conversationId}::uuid,
      ${candidate.sourceAgentRunId}::uuid,
      ${candidate.proposedKind},
      ${candidate.proposedContent},
      ${candidate.entityType},
      ${candidate.entityReference},
      ${candidate.evidence.type},
      ${candidate.evidence.id},
      ${candidate.confidence},
      ${candidate.normalizedKey},
      ${candidate.semanticKey},
      ${candidate.semanticValueHash},
      ${candidate.importance},
      ${candidate.durability},
      ${candidate.sensitivity},
      ${candidate.extractionReason},
      ${candidate.policyVersion},
      'CANDIDATE',
      ${candidate.createdAt}
    )
    RETURNING workspace_id,
              memory_candidate_id,
              contact_id,
              conversation_id,
              source_agent_run_id,
              proposed_kind,
              proposed_content,
              entity_type,
              entity_reference,
              evidence_type,
              evidence_id,
              confidence,
              dedupe_key,
              semantic_key,
              semantic_value_hash,
              importance,
              durability,
              sensitivity,
              extraction_reason,
              policy_version,
              status,
              decision_reason,
              accepted_memory_id,
              created_at
  `.execute(database);
  const row = result.rows[0];
  if (row === undefined) throw new Error("Memory candidate insertion failed");
  return mapCandidate(row);
}

async function decideCandidate(
  database: MemoryDatabase,
  scope: TenantScope,
  candidateId: MemoryCandidate["candidateId"],
  decision: MemoryCandidateDecisionCode,
  acceptedMemoryId: MemoryRecord["memoryId"] | null,
): Promise<MemoryCandidate> {
  const accepted =
    decision === "CREATED" ||
    decision === "REINFORCED" ||
    decision === "SUPERSEDED";
  const status: MemoryCandidateStatus = accepted
    ? "ACCEPTED"
    : decision === "CONFLICT"
      ? "CONFLICT"
      : decision === "DUPLICATE" || decision === "REPLAYED"
        ? "DUPLICATE"
        : "REJECTED";
  const result = await sql<CandidateRow>`
    UPDATE memory.memory_candidates
    SET status = ${status},
        decision_reason = ${decision},
        accepted_memory_id = ${acceptedMemoryId}::uuid,
        decided_at = pg_catalog.clock_timestamp()
    WHERE workspace_id = ${scope.workspaceId}::uuid
      AND memory_candidate_id = ${candidateId}::uuid
      AND status = 'CANDIDATE'
    RETURNING workspace_id,
              memory_candidate_id,
              contact_id,
              conversation_id,
              source_agent_run_id,
              proposed_kind,
              proposed_content,
              entity_type,
              entity_reference,
              evidence_type,
              evidence_id,
              confidence,
              dedupe_key,
              semantic_key,
              semantic_value_hash,
              importance,
              durability,
              sensitivity,
              extraction_reason,
              policy_version,
              status,
              decision_reason,
              accepted_memory_id,
              created_at
  `.execute(database);
  const row = result.rows[0];
  if (row === undefined) throw new Error("Memory candidate decision failed");
  return mapCandidate(row);
}

async function findActiveSemanticMemory(
  database: MemoryDatabase,
  scope: TenantScope,
  requestedContactId: ContactId,
  semanticKey: string,
): Promise<MemoryRow | null> {
  const result = await sql<MemoryRow>`
    SELECT ${memoryReturningColumns()}
    FROM memory.memory_records
    WHERE workspace_id = ${scope.workspaceId}::uuid
      AND contact_id = ${requestedContactId}::uuid
      AND semantic_key = ${semanticKey}
      AND status = 'ACTIVE'
    ORDER BY created_at DESC, memory_id
    LIMIT 1
    FOR UPDATE
  `.execute(database);
  return result.rows[0] ?? null;
}

async function createActiveMemory(
  database: MemoryDatabase,
  scope: TenantScope,
  candidate: MemoryCandidate,
  supersedesMemoryId: MemoryRecord["memoryId"] | null,
): Promise<MemoryRecord> {
  const result = await sql<MemoryRow>`
    INSERT INTO memory.memory_records (
      workspace_id,
      contact_id,
      kind,
      content,
      semantic_key,
      semantic_value_hash,
      status,
      confidence,
      importance,
      sensitivity,
      entity_type,
      entity_reference,
      evidence_type,
      evidence_id,
      source_agent_run_id,
      supersedes_memory_id,
      created_at
    ) VALUES (
      ${scope.workspaceId}::uuid,
      ${candidate.contactId}::uuid,
      ${candidate.proposedKind},
      ${candidate.proposedContent},
      ${candidate.semanticKey},
      ${candidate.semanticValueHash},
      'ACTIVE',
      ${candidate.confidence},
      ${candidate.importance},
      ${candidate.sensitivity},
      ${candidate.entityType},
      ${candidate.entityReference},
      ${candidate.evidence.type},
      ${candidate.evidence.id},
      ${candidate.sourceAgentRunId}::uuid,
      ${supersedesMemoryId}::uuid,
      ${candidate.createdAt}
    )
    RETURNING ${memoryReturningColumns()}
  `.execute(database);
  const row = result.rows[0];
  if (row === undefined) throw new Error("Active memory insertion failed");
  return mapMemory(row);
}

async function appendMemoryEvidence(
  database: MemoryDatabase,
  scope: TenantScope,
  requestedMemoryId: MemoryRecord["memoryId"],
  evidence: MemoryEvidence,
): Promise<boolean> {
  const result = await sql<InsertedEvidenceRow>`
    INSERT INTO memory.memory_evidence (
      workspace_id,
      memory_id,
      evidence_type,
      evidence_id
    ) VALUES (
      ${scope.workspaceId}::uuid,
      ${requestedMemoryId}::uuid,
      ${evidence.type},
      ${evidence.id}
    )
    ON CONFLICT (workspace_id, memory_id, evidence_type, evidence_id)
    DO NOTHING
    RETURNING memory_evidence_id
  `.execute(database);
  return result.rows[0] !== undefined;
}

async function loadMemoryById(
  database: MemoryDatabase,
  scope: TenantScope,
  requestedMemoryId: string,
): Promise<MemoryRecord | null> {
  const result = await sql<MemoryRow>`
    SELECT ${memoryReturningColumns()}
    FROM memory.memory_records
    WHERE workspace_id = ${scope.workspaceId}::uuid
      AND memory_id = ${requestedMemoryId}::uuid
    LIMIT 1
  `.execute(database);
  const row = result.rows[0];
  if (row === undefined) return null;
  return (await loadMemoryEvidence(database, [row]))[0] ?? null;
}

async function loadMemoryEvidence(
  database: MemoryDatabase,
  rows: readonly MemoryRow[],
): Promise<readonly MemoryRecord[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.memory_id);
  const result = await sql<EvidenceRow>`
    SELECT memory_id,
           evidence_type,
           evidence_id,
           created_at
    FROM memory.memory_evidence
    WHERE workspace_id = ${rows[0]?.workspace_id}::uuid
      AND memory_id = ANY(${ids}::uuid[])
    ORDER BY memory_id, created_at, memory_evidence_id
  `.execute(database);
  const byMemoryId = new Map<string, MemoryEvidence[]>();
  for (const row of result.rows) {
    const evidence = byMemoryId.get(row.memory_id) ?? [];
    evidence.push(mapEvidence(row));
    byMemoryId.set(row.memory_id, evidence);
  }
  return rows.map((row) => {
    const evidence = byMemoryId.get(row.memory_id) ?? [];
    if (
      !evidence.some(
        (item) =>
          item.type === row.evidence_type && item.id === row.evidence_id,
      )
    ) {
      evidence.unshift(mapEvidence(row));
    }
    return mapMemory(row, evidence);
  });
}

async function isNewerDirectEvidence(
  database: MemoryDatabase,
  scope: TenantScope,
  candidate: MemoryCandidate,
  active: MemoryRow,
): Promise<boolean> {
  if (candidate.evidence.type !== "MESSAGE") return false;
  const evidenceMessageId =
    candidate.evidence.messageId ??
    parseOptionalMessageId(candidate.evidence.id);
  if (evidenceMessageId === null) return false;
  const proposed = await sql<MessageEvidenceClockRow>`
    SELECT message.occurred_at
    FROM conversation.messages AS message
    JOIN conversation.conversations AS conversation
      ON conversation.workspace_id = message.workspace_id
     AND conversation.conversation_id = message.conversation_id
    WHERE message.workspace_id = ${scope.workspaceId}::uuid
      AND message.message_id = ${evidenceMessageId}::uuid
      AND message.conversation_id = ${candidate.conversationId}::uuid
      AND conversation.contact_id = ${candidate.contactId}::uuid
      AND message.direction = 'INBOUND'
      AND message.sender_type = 'CUSTOMER'
      AND message.status = 'PERSISTED'
    LIMIT 1
  `.execute(database);
  const proposedAt = proposed.rows[0]?.occurred_at ?? null;
  if (proposedAt === null) return false;
  const prior = await sql<MessageEvidenceClockRow>`
    SELECT pg_catalog.max(message.occurred_at) AS occurred_at
    FROM conversation.messages AS message
    JOIN conversation.conversations AS conversation
      ON conversation.workspace_id = message.workspace_id
     AND conversation.conversation_id = message.conversation_id
    WHERE message.workspace_id = ${scope.workspaceId}::uuid
      AND conversation.contact_id = ${candidate.contactId}::uuid
      AND message.status = 'PERSISTED'
      AND (
        (
          ${active.evidence_type} = 'MESSAGE'
          AND message.message_id::text = ${active.evidence_id}
        )
        OR EXISTS (
          SELECT 1
          FROM memory.memory_evidence AS evidence
          WHERE evidence.workspace_id = ${scope.workspaceId}::uuid
            AND evidence.memory_id = ${active.memory_id}::uuid
            AND evidence.evidence_type = 'MESSAGE'
            AND evidence.evidence_id = message.message_id::text
        )
      )
  `.execute(database);
  const priorAt = prior.rows[0]?.occurred_at ?? active.created_at;
  return proposedAt.getTime() > priorAt.getTime();
}

function sameCandidateInput(
  persisted: MemoryCandidate,
  requested: MemoryCandidate,
): boolean {
  return (
    persisted.candidateId === requested.candidateId &&
    persisted.contactId === requested.contactId &&
    persisted.conversationId === requested.conversationId &&
    persisted.sourceAgentRunId === requested.sourceAgentRunId &&
    persisted.proposedKind === requested.proposedKind &&
    persisted.proposedContent === requested.proposedContent &&
    persisted.entityType === requested.entityType &&
    persisted.entityReference === requested.entityReference &&
    persisted.semanticKey === requested.semanticKey &&
    persisted.semanticValueHash === requested.semanticValueHash &&
    persisted.confidence === requested.confidence &&
    persisted.importance === requested.importance &&
    persisted.durability === requested.durability &&
    persisted.sensitivity === requested.sensitivity &&
    persisted.extractionReason === requested.extractionReason &&
    persisted.policyVersion === requested.policyVersion &&
    persisted.evidence.type === requested.evidence.type &&
    persisted.evidence.id === requested.evidence.id
  );
}

function mapEvidence(
  row: Pick<MemoryRow | EvidenceRow, "evidence_type" | "evidence_id">,
): MemoryEvidence {
  return {
    type: row.evidence_type,
    id: row.evidence_id,
    messageId:
      row.evidence_type === "MESSAGE"
        ? parseOptionalMessageId(row.evidence_id)
        : null,
  };
}

async function assertCandidateLineage(
  database: MemoryDatabase,
  scope: TenantScope,
  candidate: MemoryCandidate,
): Promise<void> {
  const messageEvidenceId =
    candidate.evidence.type === "MESSAGE"
      ? (candidate.evidence.messageId ??
        parseOptionalMessageId(candidate.evidence.id))
      : null;
  const lineage = await sql<{ valid: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM agent_runtime.agent_runs AS run
      JOIN conversation.conversations AS conversation
        ON conversation.workspace_id = run.workspace_id
       AND conversation.conversation_id = run.conversation_id
      LEFT JOIN conversation.messages AS message
        ON message.workspace_id = run.workspace_id
       AND message.message_id = ${messageEvidenceId}::uuid
      WHERE run.workspace_id = ${scope.workspaceId}::uuid
        AND run.agent_run_id = ${candidate.sourceAgentRunId}::uuid
        AND run.conversation_id = ${candidate.conversationId}::uuid
        AND run.status = 'COMPLETED'
        AND conversation.contact_id = ${candidate.contactId}::uuid
        AND (
          ${candidate.evidence.type} <> 'MESSAGE'
          OR (
            ${messageEvidenceId}::uuid IS NOT NULL
            AND run.input_message_id = message.message_id
            AND message.conversation_id = ${candidate.conversationId}::uuid
            AND message.direction = 'INBOUND'
            AND message.sender_type = 'CUSTOMER'
            AND message.status = 'PERSISTED'
          )
        )
    ) AS valid
  `.execute(database);
  if (lineage.rows[0]?.valid === true) return;
  throw applicationFailure({
    code: "MEMORY_EVIDENCE_SCOPE_MISMATCH",
    category: "AUTHORIZATION",
    retryable: false,
    safeMessage:
      "Memory evidence does not belong to the candidate contact and run",
  });
}

function memoryReturningColumns() {
  return sql.raw(`
    workspace_id,
    memory_id,
    contact_id,
    kind,
    content,
    semantic_key,
    semantic_value_hash,
    status,
    confidence,
    importance,
    sensitivity,
    entity_type,
    entity_reference,
    evidence_type,
    evidence_id,
    source_agent_run_id,
    supersedes_memory_id,
    reinforcement_count,
    last_reinforced_at,
    expires_at,
    created_at,
    updated_at
  `);
}

function parseDecisionReason(
  value: string | null,
): MemoryCandidateDecisionCode | null {
  if (
    value === "CREATED" ||
    value === "DUPLICATE" ||
    value === "REINFORCED" ||
    value === "SUPERSEDED" ||
    value === "CONFLICT" ||
    value === "REJECTED" ||
    value === "REPLAYED"
  ) {
    return value;
  }
  return null;
}

function mapSummary(row: SummaryRow): ConversationSummary {
  return {
    workspaceId: workspaceId(row.workspace_id),
    conversationId: conversationId(row.conversation_id),
    summary: row.summary,
    throughSequence: Number(row.through_sequence),
    version: Number(row.version),
    updatedAt: row.updated_at,
  };
}

function parseOptionalMessageId(value: string) {
  try {
    return messageId(value);
  } catch {
    return null;
  }
}
