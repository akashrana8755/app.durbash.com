import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  type ActorContext,
  type TenantUnitOfWork,
} from "@durbash/shared";
import type {
  CampaignKnowledgeDocumentStatus,
  CampaignKnowledgeLinks,
} from "../loan-context/campaign-knowledge-links.js";
import { loanKnowledgeSourceEligibility } from "./postgres-loan-context-knowledge.js";

interface LinkRow {
  loan_document_id: string;
  name: string;
  knowledge_document_id: string | null;
  collection_id: string | null;
  collection_name: string | null;
  agent_allowed: boolean;
  status: CampaignKnowledgeDocumentStatus;
}

/** Configuration metadata only. A collection is linked only through a document
 * assigned to this campaign; an agent's other collections never appear here. */
export async function readCampaignKnowledgeLinks(
  unitOfWork: TenantUnitOfWork,
  actor: ActorContext,
  campaignId: string,
): Promise<CampaignKnowledgeLinks> {
  if (
    typeof campaignId !== "string" ||
    campaignId.length < 1 ||
    campaignId.length > 128
  )
    throw failure("INPUT_INVALID", "VALIDATION");
  if (
    !["loan:read", "knowledge:read"].every((permission) =>
      actor.grantedPermissions.includes(permission),
    )
  )
    throw failure("FORBIDDEN", "AUTHORIZATION");
  return unitOfWork.withActor(actor, async (scope) => {
    const db = tenantDatabase(scope);
    const access = await sql<{
      allowed: boolean;
    }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},${actor.principalType},ARRAY['loan:read','knowledge:read']::text[]) AS allowed`.execute(
      db,
    );
    if (!access.rows[0]?.allowed) throw failure("FORBIDDEN", "AUTHORIZATION");
    // Link/agent assignment edits use the same workspace lock. Publication data
    // is read in the single statement below, without fetching document content.
    await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR SHARE`.execute(
      db,
    );
    const campaigns = await sql<{
      agent_id: string;
      product: string;
      document_ids: string[];
    }>`SELECT agent_id,product,payload->'documentIds' AS document_ids FROM loan.campaigns WHERE workspace_id=${scope.workspaceId}::uuid AND id=${campaignId}`.execute(
      db,
    );
    const campaign = campaigns.rows[0];
    if (!campaign) throw failure("NOT_FOUND", "NOT_FOUND");
    if (
      !Array.isArray(campaign.document_ids) ||
      campaign.document_ids.length > 1000
    )
      throw failure("DATA_INVALID", "INTERNAL");
    const linked = await sql<LinkRow>`
      SELECT assigned.document_id AS loan_document_id,left(coalesce(ld.payload->>'name',assigned.document_id),256) AS name,
        d.document_id AS knowledge_document_id,b.knowledge_base_id AS collection_id,left(b.display_name,256) AS collection_name,
        access.collection_id IS NOT NULL AS agent_allowed,
        CASE
          WHEN ld.id IS NULL OR cd.document_id IS NULL THEN 'SOURCE_UNAVAILABLE'
          WHEN ld.payload->>'purpose' IS DISTINCT FROM 'Agent reference' THEN 'NOT_REFERENCE'
          WHEN ld.payload->>'product' NOT IN (${campaign.product},'All products') THEN 'PRODUCT_MISMATCH'
          WHEN d.document_id IS NULL THEN 'UNLINKED'
          WHEN b.knowledge_base_id IS NULL THEN 'SOURCE_UNAVAILABLE'
          WHEN access.collection_id IS NULL THEN 'AGENT_NOT_ALLOWED'
          WHEN b.status<>'ACTIVE' THEN 'COLLECTION_INACTIVE'
          WHEN v.version_id IS NULL OR run.status IS DISTINCT FROM 'READY' OR published.lifecycle_status IS DISTINCT FROM 'READY' THEN 'NOT_PUBLISHED'
          WHEN lower(btrim(coalesce(v.metadata->>'loanProduct',''))) NOT IN ('','all products','general',lower(${campaign.product})) THEN 'PRODUCT_MISMATCH'
          WHEN NOT ${loanKnowledgeSourceEligibility(campaign.product)} THEN 'SOURCE_UNAVAILABLE'
          ELSE 'READY'
        END AS status
      FROM unnest(${campaign.document_ids}::text[]) WITH ORDINALITY AS assigned(document_id,ordinal)
      LEFT JOIN loan.campaign_documents cd ON cd.workspace_id=${scope.workspaceId}::uuid AND cd.campaign_id=${campaignId} AND cd.document_id=assigned.document_id
      LEFT JOIN loan.documents ld ON ld.workspace_id=cd.workspace_id AND ld.id=cd.document_id
      LEFT JOIN loan.context_document_links link ON link.workspace_id=cd.workspace_id AND link.loan_document_id=cd.document_id
      LEFT JOIN knowledge.curated_documents d ON d.workspace_id=link.workspace_id AND d.document_id=link.knowledge_document_id
      LEFT JOIN knowledge.knowledge_bases b ON b.workspace_id=d.workspace_id AND b.knowledge_base_id=d.knowledge_base_id
      LEFT JOIN loan.context_agent_collections access ON access.workspace_id=d.workspace_id AND access.agent_id=${campaign.agent_id} AND access.collection_id=d.knowledge_base_id
      LEFT JOIN knowledge.sources s ON s.workspace_id=d.workspace_id AND s.source_id=d.document_id AND s.knowledge_base_id=d.knowledge_base_id
      LEFT JOIN knowledge.document_versions published ON published.workspace_id=s.workspace_id AND published.source_id=s.source_id AND published.document_version_id=s.current_document_version_id
      LEFT JOIN knowledge.ingestion_runs run ON run.workspace_id=s.workspace_id AND run.source_id=s.source_id AND run.document_version_id=s.current_document_version_id
      LEFT JOIN knowledge.curated_versions v ON v.workspace_id=d.workspace_id AND v.document_id=d.document_id AND v.ingestion_run_id=run.ingestion_run_id
      ORDER BY assigned.ordinal LIMIT 1001
    `.execute(db);
    if (linked.rows.length !== campaign.document_ids.length)
      throw failure("DATA_INVALID", "INTERNAL");
    const collections = new Map<
      string,
      {
        id: string;
        name: string;
        agentAllowed: boolean;
        documentCount: number;
        readyDocumentCount: number;
      }
    >();
    for (const row of linked.rows) {
      if (row.collection_id === null || row.collection_name === null) continue;
      const collection = collections.get(row.collection_id) ?? {
        id: row.collection_id,
        name: row.collection_name,
        agentAllowed: row.agent_allowed,
        documentCount: 0,
        readyDocumentCount: 0,
      };
      collection.documentCount++;
      if (row.status === "READY") collection.readyDocumentCount++;
      collections.set(collection.id, collection);
    }
    return {
      campaignId,
      agentId: campaign.agent_id,
      assignedDocumentCount: linked.rows.length,
      linkedDocumentCount: linked.rows.filter(
        (row) => row.knowledge_document_id !== null,
      ).length,
      readyDocumentCount: linked.rows.filter((row) => row.status === "READY")
        .length,
      collections: [...collections.values()]
        .sort(
          (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
        )
        .map((collection) => ({
          ...collection,
          status:
            collection.readyDocumentCount === collection.documentCount
              ? "READY"
              : collection.readyDocumentCount > 0
                ? "PARTIAL"
                : "UNAVAILABLE",
        })),
      documents: linked.rows.map((row) => ({
        loanDocumentId: row.loan_document_id,
        name: row.name,
        knowledgeDocumentId: row.knowledge_document_id,
        collectionId: row.collection_id,
        status: row.status,
      })),
    };
  });
}

function failure(
  code: string,
  category: "AUTHORIZATION" | "VALIDATION" | "NOT_FOUND" | "INTERNAL",
) {
  return applicationFailure({
    code: `LOAN_CAMPAIGN_KNOWLEDGE_${code}`,
    category,
    retryable: false,
    safeMessage: "Campaign knowledge links could not be read",
  });
}
