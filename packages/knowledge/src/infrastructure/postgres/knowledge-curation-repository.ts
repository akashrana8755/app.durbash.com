import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import { applicationFailure, type TenantScope } from "@durbash/shared";
import type { KnowledgeEmbedding } from "../../domain/knowledge.js";
import type { KnowledgeArtifact } from "../../domain/knowledge-ingestion.js";
import type {
  CuratedKnowledgeAgent,
  CuratedKnowledgeDocument,
  CuratedKnowledgeQa,
  CuratedKnowledgeVersion,
  CuratedQaEvidence,
  KnowledgeCollection,
  KnowledgeDocumentMetadata,
} from "../../domain/knowledge-curation.js";

interface DocumentRow {
  document_id: string;
  knowledge_base_id: string;
  title: string;
  created_at: Date;
}
interface VersionRow {
  version_id: string;
  ordinal: number;
  status: string;
  source_type: KnowledgeArtifact["sourceType"];
  file_name: string | null;
  artifact_hash: string;
  metadata: KnowledgeDocumentMetadata;
  generation: CuratedKnowledgeVersion["generation"];
  chunks: CuratedKnowledgeVersion["chunks"];
  failure_code: string | null;
  ingestion_run_id: string | null;
  ingestion_status: CuratedKnowledgeVersion["publicationStatus"];
  is_current: boolean | null;
  created_at: Date;
  qa_count: number;
  approved_count: number;
}
interface QaRow {
  qa_id: string;
  version_id: string;
  question: string;
  answer: string;
  status: CuratedKnowledgeQa["status"];
  evidence: CuratedQaEvidence[];
  revision: number;
  reviewed_at: Date | null;
}
export interface CuratedVersionArtifact {
  readonly artifact: KnowledgeArtifact;
  readonly processingToken: string;
}

export class PostgresKnowledgeCurationRepository {
  async listCollections(scope: TenantScope): Promise<KnowledgeCollection[]> {
    const result = await sql<{
      id: string;
      name: string;
      description: string;
      document_count: number;
      created_at: Date;
    }>`
      SELECT base.knowledge_base_id AS id, base.display_name AS name, base.description,
             (SELECT count(*)::integer FROM knowledge.curated_documents d WHERE d.workspace_id = base.workspace_id AND d.knowledge_base_id = base.knowledge_base_id) AS document_count,
             base.created_at
      FROM knowledge.knowledge_bases base
      WHERE base.workspace_id = ${scope.workspaceId}::uuid AND base.status = 'ACTIVE'
      ORDER BY base.created_at, base.knowledge_base_id
    `.execute(tenantDatabase(scope));
    return result.rows.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      documentCount: r.document_count,
      createdAt: r.created_at.toISOString(),
    }));
  }
  async createCollection(
    scope: TenantScope,
    id: string,
    name: string,
    description: string,
  ): Promise<void> {
    await sql`INSERT INTO knowledge.knowledge_bases (workspace_id, knowledge_base_id, slug, display_name, description)
      VALUES (${scope.workspaceId}::uuid, ${id}::uuid, ${`collection-${id}`}, ${name}, ${description})`.execute(
      tenantDatabase(scope),
    );
  }
  async requireCollection(scope: TenantScope, id: string): Promise<void> {
    const row =
      await sql`SELECT 1 FROM knowledge.knowledge_bases WHERE workspace_id = ${scope.workspaceId}::uuid AND knowledge_base_id = ${id}::uuid AND status = 'ACTIVE'`.execute(
        tenantDatabase(scope),
      );
    if (row.rows.length === 0) throw missing("Knowledge collection");
  }
  async listDocuments(
    scope: TenantScope,
    collectionId: string,
  ): Promise<CuratedKnowledgeDocument[]> {
    await this.requireCollection(scope, collectionId);
    const result = await sql<
      VersionRow & {
        document_id: string;
        knowledge_base_id: string;
        title: string;
        document_created_at: Date;
        published_version_id: string | null;
      }
    >`
      SELECT d.document_id, d.knowledge_base_id, d.title, d.created_at AS document_created_at,
        v.version_id, v.ordinal, v.status, v.source_type, v.file_name, v.artifact_hash, v.metadata, v.generation,
        '[]'::jsonb AS chunks, v.failure_code, v.ingestion_run_id, r.status AS ingestion_status,
        (s.current_document_version_id = r.document_version_id) AS is_current, v.created_at,
        (SELECT count(*)::integer FROM knowledge.curated_qas q WHERE q.workspace_id = v.workspace_id AND q.version_id = v.version_id) AS qa_count,
        (SELECT count(*)::integer FROM knowledge.curated_qas q WHERE q.workspace_id = v.workspace_id AND q.version_id = v.version_id AND q.status = 'APPROVED') AS approved_count,
        (SELECT pv.version_id FROM knowledge.curated_versions pv JOIN knowledge.ingestion_runs pr ON pr.workspace_id = pv.workspace_id AND pr.ingestion_run_id = pv.ingestion_run_id
         JOIN knowledge.sources ps ON ps.workspace_id = pr.workspace_id AND ps.source_id = pr.source_id AND ps.current_document_version_id = pr.document_version_id
         WHERE pv.workspace_id = d.workspace_id AND pv.document_id = d.document_id AND pr.status = 'READY' LIMIT 1) AS published_version_id
      FROM knowledge.curated_documents d
      JOIN LATERAL (SELECT * FROM knowledge.curated_versions cv WHERE cv.workspace_id = d.workspace_id AND cv.document_id = d.document_id ORDER BY ordinal DESC LIMIT 1) v ON true
      LEFT JOIN knowledge.ingestion_runs r ON r.workspace_id = v.workspace_id AND r.ingestion_run_id = v.ingestion_run_id
      LEFT JOIN knowledge.sources s ON s.workspace_id = r.workspace_id AND s.source_id = r.source_id
      WHERE d.workspace_id = ${scope.workspaceId}::uuid AND d.knowledge_base_id = ${collectionId}::uuid
      ORDER BY d.created_at DESC, d.document_id LIMIT 200`.execute(
      tenantDatabase(scope),
    );
    return result.rows.map((v) => ({
      id: v.document_id,
      collectionId: v.knowledge_base_id,
      title: v.title,
      currentVersionId: v.version_id,
      publishedVersionId: v.published_version_id,
      createdAt: v.document_created_at.toISOString(),
      versions: [
        {
          id: v.version_id,
          number: v.ordinal,
          status: versionStatus(v),
          sourceType: v.source_type,
          fileName: v.file_name,
          artifactHash: v.artifact_hash,
          metadata: v.metadata,
          generation: v.generation,
          failureCode:
            v.failure_code ??
            (v.ingestion_status === "FAILED"
              ? "KNOWLEDGE_PUBLICATION_FAILED"
              : null),
          ingestionId: v.ingestion_run_id,
          publicationStatus: v.ingestion_status,
          qaCount: v.qa_count,
          approvedCount: v.approved_count,
          qas: [],
          chunks: [],
          createdAt: v.created_at.toISOString(),
        },
      ],
    }));
  }
  async listDocumentIds(
    scope: TenantScope,
    collectionId: string,
  ): Promise<string[]> {
    await this.requireCollection(scope, collectionId);
    const result = await sql<{
      document_id: string;
    }>`SELECT document_id FROM knowledge.curated_documents
      WHERE workspace_id = ${scope.workspaceId}::uuid AND knowledge_base_id = ${collectionId}::uuid ORDER BY created_at DESC, document_id LIMIT 200`.execute(
      tenantDatabase(scope),
    );
    return result.rows.map((r) => r.document_id);
  }
  async getDocument(
    scope: TenantScope,
    documentId: string,
    lock = false,
  ): Promise<CuratedKnowledgeDocument> {
    if (lock)
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${scope.workspaceId}:curated-document:${documentId}`}, 0))`.execute(
        tenantDatabase(scope),
      );
    const docs =
      await sql<DocumentRow>`SELECT document_id, knowledge_base_id, title, created_at FROM knowledge.curated_documents
      WHERE workspace_id = ${scope.workspaceId}::uuid AND document_id = ${documentId}::uuid `.execute(
        tenantDatabase(scope),
      );
    const doc = docs.rows[0];
    if (doc === undefined) throw missing("Knowledge document");
    const result =
      await sql<VersionRow>`SELECT v.version_id, v.ordinal, v.status, v.source_type, v.file_name, v.artifact_hash, v.metadata, v.generation, v.chunks,
      v.failure_code, v.ingestion_run_id, r.status AS ingestion_status,
      (s.current_document_version_id = r.document_version_id) AS is_current, v.created_at
      FROM knowledge.curated_versions v
      LEFT JOIN knowledge.ingestion_runs r ON r.workspace_id = v.workspace_id AND r.ingestion_run_id = v.ingestion_run_id
      LEFT JOIN knowledge.sources s ON s.workspace_id = r.workspace_id AND s.source_id = r.source_id
      WHERE v.workspace_id = ${scope.workspaceId}::uuid AND v.document_id = ${documentId}::uuid
      AND (v.ordinal > (SELECT max(cv.ordinal) - 20 FROM knowledge.curated_versions cv WHERE cv.workspace_id = v.workspace_id AND cv.document_id = v.document_id)
        OR s.current_document_version_id = r.document_version_id) ORDER BY v.ordinal DESC`.execute(
        tenantDatabase(scope),
      );
    const qas =
      await sql<QaRow>`SELECT qa_id, version_id, question, answer, status, evidence, revision, reviewed_at FROM knowledge.curated_qas
      WHERE workspace_id = ${scope.workspaceId}::uuid AND document_id = ${documentId}::uuid AND version_id = ANY(${result.rows.map((v) => v.version_id)}::uuid[]) ORDER BY created_at, qa_id`.execute(
        tenantDatabase(scope),
      );
    const versions = result.rows.map((v): CuratedKnowledgeVersion => ({
      id: v.version_id,
      number: v.ordinal,
      status: versionStatus(v),
      sourceType: v.source_type,
      fileName: v.file_name,
      artifactHash: v.artifact_hash,
      metadata: v.metadata,
      generation: v.generation,
      failureCode:
        v.failure_code ??
        (v.ingestion_status === "FAILED"
          ? "KNOWLEDGE_PUBLICATION_FAILED"
          : null),
      ingestionId: v.ingestion_run_id,
      publicationStatus: v.ingestion_status,
      qaCount: qas.rows.filter((q) => q.version_id === v.version_id).length,
      approvedCount: qas.rows.filter(
        (q) => q.version_id === v.version_id && q.status === "APPROVED",
      ).length,
      chunks: v.chunks,
      qas: qas.rows.filter((q) => q.version_id === v.version_id).map(mapQa),
      createdAt: v.created_at.toISOString(),
    }));
    const latest = versions[0];
    if (latest === undefined) throw missing("Knowledge document version");
    return {
      id: doc.document_id,
      collectionId: doc.knowledge_base_id,
      title: doc.title,
      createdAt: doc.created_at.toISOString(),
      currentVersionId: latest.id,
      publishedVersionId:
        versions.find((v) => v.status === "PUBLISHED")?.id ?? null,
      versions,
    };
  }
  async createDocument(
    scope: TenantScope,
    documentId: string,
    collectionId: string,
    title: string,
  ): Promise<void> {
    await this.requireCollection(scope, collectionId);
    await sql`INSERT INTO knowledge.curated_documents (workspace_id, document_id, knowledge_base_id, title)
      VALUES (${scope.workspaceId}::uuid, ${documentId}::uuid, ${collectionId}::uuid, ${title})`.execute(
      tenantDatabase(scope),
    );
  }
  async createVersion(
    scope: TenantScope,
    input: {
      documentId: string;
      versionId: string;
      ordinal: number;
      artifact: KnowledgeArtifact;
      artifactHash: string;
      fileName: string | null;
      metadata: KnowledgeDocumentMetadata;
      processingToken: string;
      processingUntil: Date;
    },
  ): Promise<void> {
    await sql`INSERT INTO knowledge.curated_versions (workspace_id, document_id, version_id, ordinal, status, source_type, media_type, file_name, artifact, artifact_hash, metadata, processing_token, processing_until)
      VALUES (${scope.workspaceId}::uuid, ${input.documentId}::uuid, ${input.versionId}::uuid, ${input.ordinal}, 'PROCESSING', ${input.artifact.sourceType}, ${input.artifact.mediaType}, ${input.fileName}, ${Buffer.from(input.artifact.bytes)}::bytea, ${input.artifactHash}, ${JSON.stringify(input.metadata)}::jsonb, ${input.processingToken}::uuid, ${input.processingUntil})`.execute(
      tenantDatabase(scope),
    );
  }
  async claimRetry(
    scope: TenantScope,
    documentId: string,
    versionId: string,
    token: string,
    until: Date,
  ): Promise<CuratedVersionArtifact> {
    const result = await sql<{
      artifact: Uint8Array;
      source_type: KnowledgeArtifact["sourceType"];
      media_type: KnowledgeArtifact["mediaType"];
    }>`
      UPDATE knowledge.curated_versions SET status = 'PROCESSING', failure_code = NULL, processing_token = ${token}::uuid, processing_until = ${until}
      WHERE workspace_id = ${scope.workspaceId}::uuid AND document_id = ${documentId}::uuid AND version_id = ${versionId}::uuid
        AND ingestion_run_id IS NULL AND (status = 'FAILED' OR (status = 'PROCESSING' AND processing_until < clock_timestamp()))
      RETURNING artifact, source_type, media_type`.execute(
      tenantDatabase(scope),
    );
    const row = result.rows[0];
    if (row === undefined)
      throw conflict(
        "Generation is already running or this version cannot be regenerated",
      );
    return {
      artifact: {
        sourceType: row.source_type,
        mediaType: row.media_type,
        bytes: row.artifact,
      },
      processingToken: token,
    };
  }
  async completeGeneration(
    scope: TenantScope,
    input: {
      documentId: string;
      versionId: string;
      token: string;
      normalizedContent: string;
      chunks: CuratedKnowledgeVersion["chunks"];
      generation: NonNullable<CuratedKnowledgeVersion["generation"]>;
      qas: readonly {
        id: string;
        question: string;
        answer: string;
        evidence: readonly CuratedQaEvidence[];
        embedding: KnowledgeEmbedding;
      }[];
    },
  ): Promise<boolean> {
    const result =
      await sql`UPDATE knowledge.curated_versions SET status = 'REVIEW', generation = ${JSON.stringify(input.generation)}::jsonb,
      normalized_content = ${input.normalizedContent}, chunks = ${JSON.stringify(input.chunks)}::jsonb, failure_code = NULL, processing_token = NULL, processing_until = NULL
      WHERE workspace_id = ${scope.workspaceId}::uuid AND document_id = ${input.documentId}::uuid AND version_id = ${input.versionId}::uuid
        AND status = 'PROCESSING' AND processing_token = ${input.token}::uuid AND processing_until > clock_timestamp() RETURNING version_id`.execute(
        tenantDatabase(scope),
      );
    if (result.rows.length === 0) return false;
    for (const qa of input.qas) {
      await sql`INSERT INTO knowledge.curated_qas (workspace_id, document_id, version_id, qa_id, question, answer, evidence, evidence_embedding, embedding_model_version, embedding_content_hash)
        VALUES (${scope.workspaceId}::uuid, ${input.documentId}::uuid, ${input.versionId}::uuid, ${qa.id}::uuid, ${qa.question}, ${qa.answer}, ${JSON.stringify(qa.evidence)}::jsonb, ${JSON.stringify(qa.embedding.values)}::public.vector(96), ${qa.embedding.modelVersion}, ${qa.embedding.contentHash})`.execute(
        tenantDatabase(scope),
      );
    }
    return true;
  }
  async failGeneration(
    scope: TenantScope,
    documentId: string,
    versionId: string,
    token: string,
    code: string,
  ): Promise<void> {
    await sql`UPDATE knowledge.curated_versions SET status = 'FAILED', failure_code = ${code}, processing_token = NULL, processing_until = NULL
      WHERE workspace_id = ${scope.workspaceId}::uuid AND document_id = ${documentId}::uuid AND version_id = ${versionId}::uuid AND status = 'PROCESSING' AND processing_token = ${token}::uuid`.execute(
      tenantDatabase(scope),
    );
  }
  async reviewQa(
    scope: TenantScope,
    documentId: string,
    versionId: string,
    qaId: string,
    input: {
      question: string;
      answer: string;
      status: CuratedKnowledgeQa["status"];
      expectedRevision: number;
    },
  ): Promise<void> {
    const version =
      await sql`SELECT 1 FROM knowledge.curated_versions WHERE workspace_id = ${scope.workspaceId}::uuid AND document_id = ${documentId}::uuid AND version_id = ${versionId}::uuid AND status = 'REVIEW' FOR UPDATE`.execute(
        tenantDatabase(scope),
      );
    if (version.rows.length === 0)
      throw conflict("Only draft versions awaiting review can be edited");
    const result =
      await sql`UPDATE knowledge.curated_qas SET question = ${input.question}, answer = ${input.answer}, status = ${input.status}, revision = revision + 1,
      reviewed_at = ${input.status === "DRAFT" ? sql`NULL` : sql`clock_timestamp()`}, reviewed_by_principal_id = ${input.status === "DRAFT" ? null : scope.principalId}::uuid
      WHERE workspace_id = ${scope.workspaceId}::uuid AND document_id = ${documentId}::uuid AND version_id = ${versionId}::uuid AND qa_id = ${qaId}::uuid AND revision = ${input.expectedRevision} RETURNING qa_id`.execute(
        tenantDatabase(scope),
      );
    if (result.rows.length === 0)
      throw conflict(
        "This Q&A changed since it was loaded. Refresh before reviewing it",
      );
  }
  async lockVersionForPublication(
    scope: TenantScope,
    documentId: string,
    versionId: string,
  ): Promise<void> {
    const result =
      await sql`SELECT 1 FROM knowledge.curated_versions WHERE workspace_id = ${scope.workspaceId}::uuid AND document_id = ${documentId}::uuid AND version_id = ${versionId}::uuid FOR UPDATE`.execute(
        tenantDatabase(scope),
      );
    if (result.rows.length === 0) throw missing("Knowledge version");
  }
  async markPublication(
    scope: TenantScope,
    documentId: string,
    versionId: string,
    ingestionId: string,
  ): Promise<void> {
    await sql`UPDATE knowledge.curated_versions SET status = 'PUBLISHING', ingestion_run_id = ${ingestionId}::uuid
      WHERE workspace_id = ${scope.workspaceId}::uuid AND document_id = ${documentId}::uuid AND version_id = ${versionId}::uuid AND status = 'REVIEW'`.execute(
      tenantDatabase(scope),
    );
  }
  async listAgents(scope: TenantScope): Promise<CuratedKnowledgeAgent[]> {
    const result = await sql<{
      id: string;
      name: string;
      status: string;
      collection_ids: string[];
    }>`SELECT agent.agent_id AS id, agent.display_name AS name, agent.status,
      COALESCE(array_agg(assignment.knowledge_base_id::text) FILTER (WHERE assignment.knowledge_base_id IS NOT NULL), ARRAY[]::text[]) AS collection_ids
      FROM agent.agents agent LEFT JOIN knowledge.agent_knowledge_bases assignment ON assignment.workspace_id = agent.workspace_id AND assignment.agent_id = agent.agent_id AND assignment.revoked_at IS NULL
      WHERE agent.workspace_id = ${scope.workspaceId}::uuid GROUP BY agent.agent_id, agent.display_name, agent.status ORDER BY agent.display_name`.execute(
      tenantDatabase(scope),
    );
    return result.rows.map((r) => ({
      id: r.id,
      name: r.name,
      status: r.status,
      collectionIds: r.collection_ids,
    }));
  }
  async setAgentCollections(
    scope: TenantScope,
    agentId: string,
    ids: readonly string[],
  ): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${scope.workspaceId}:agent-knowledge:${agentId}`}, 0))`.execute(
      tenantDatabase(scope),
    );
    const agent =
      await sql`SELECT 1 FROM agent.agents WHERE workspace_id = ${scope.workspaceId}::uuid AND agent_id = ${agentId}::uuid`.execute(
        tenantDatabase(scope),
      );
    if (agent.rows.length === 0) throw missing("Agent");
    for (const id of ids) await this.requireCollection(scope, id);
    // Revoke visibility while retaining assignment identities referenced by old retrieval traces.
    await sql`UPDATE knowledge.agent_knowledge_bases SET revoked_at = clock_timestamp() WHERE workspace_id = ${scope.workspaceId}::uuid AND agent_id = ${agentId}::uuid AND NOT (knowledge_base_id = ANY(${ids}::uuid[])) AND revoked_at IS NULL`.execute(
      tenantDatabase(scope),
    );
    for (const id of ids)
      await sql`INSERT INTO knowledge.agent_knowledge_bases (workspace_id, agent_id, knowledge_base_id, assigned_by_principal_id)
      VALUES (${scope.workspaceId}::uuid, ${agentId}::uuid, ${id}::uuid, ${scope.principalId}::uuid) ON CONFLICT (workspace_id, agent_id, knowledge_base_id) DO UPDATE SET revoked_at = NULL`.execute(
        tenantDatabase(scope),
      );
  }
}
function mapQa(r: QaRow): CuratedKnowledgeQa {
  return {
    id: r.qa_id,
    question: r.question,
    answer: r.answer,
    status: r.status,
    evidence: r.evidence,
    revision: r.revision,
    reviewedAt: r.reviewed_at?.toISOString() ?? null,
  };
}
function versionStatus(row: VersionRow): CuratedKnowledgeVersion["status"] {
  if (row.ingestion_status === "READY")
    return row.is_current === true ? "PUBLISHED" : "SUPERSEDED";
  if (row.ingestion_status === "FAILED") return "FAILED";
  return row.status as CuratedKnowledgeVersion["status"];
}
function missing(name: string): Error {
  return applicationFailure({
    code: "KNOWLEDGE_NOT_FOUND",
    category: "NOT_FOUND",
    retryable: false,
    safeMessage: `${name} was not found`,
  });
}
function conflict(message: string): Error {
  return applicationFailure({
    code: "KNOWLEDGE_CURATION_CONFLICT",
    category: "CONFLICT",
    retryable: false,
    safeMessage: message,
  });
}
