import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  sha256,
  type ActorContext,
  type TenantScope,
} from "@durbash/shared";
import type {
  LoanCampaign,
  LoanContextIdentity,
} from "../loan-context/types.js";
import { listForContext } from "./postgres-loan-document-service.js";
import { listLibraryDocumentsForContext } from "./postgres-loan-library-service.js";

export interface LoanContextProvenance {
  entity_type: string;
  record_id: string;
  field_name: string;
  source: string;
  evidence_message_ids: readonly string[];
  evidence_attachment_ids: readonly string[];
}

/** Audience progress is operational data, not configuration for this lead's reply. */
export function loanCampaignDependencies(
  campaign: LoanCampaign,
  contactId: string,
): unknown {
  return {
    ...campaign,
    documentIds: [...campaign.documentIds].sort(),
    leads: campaign.leads
      .filter((member) => member.contactId === contactId)
      .map(({ contactId, applicationId }) => ({ contactId, applicationId })),
  };
}

/**
 * Read under the caller's short metadata/contact transaction fence. This helper
 * does not perform provider I/O or acquire locks in a different writer order.
 * It also works after this turn's handoff/opt-out: eligibility is a separate gate.
 */
export async function readLoanContextDependencies(
  scope: TenantScope,
  actor: ActorContext,
  identity: LoanContextIdentity,
  options?: { readonly provenanceUpdates: readonly LoanContextProvenance[] },
): Promise<{ fingerprint: string }> {
  const db = tenantDatabase(scope);
  const rows = await sql<{
    contact: unknown;
    lead: unknown;
    campaign: LoanCampaign;
    agent: unknown;
    funnel: unknown;
    binding: unknown;
    control: unknown;
    summary: unknown;
  }>`SELECT c.payload AS contact,l.payload AS lead,p.payload AS campaign,
      a.payload AS agent,f.payload AS funnel,
      jsonb_build_object('active',b.active,'campaignId',b.campaign_id,'leadId',b.lead_id,
        'agentId',b.agent_id,'version',b.binding_version::text) AS binding,
      (SELECT jsonb_build_object('id',m.id,'position',m.position::text,
          'human',(m.payload->>'text') LIKE '%advisor%')
        FROM loan.messages m WHERE m.workspace_id=c.workspace_id AND m.contact_id=c.id AND m.is_handoff
        ORDER BY m.position DESC LIMIT 1) AS control,
      (SELECT jsonb_build_object('version',s.version,'throughPosition',s.through_position::text,'segments',s.segments)
        FROM loan.context_summaries s WHERE s.workspace_id=c.workspace_id AND s.contact_id=c.id
        ORDER BY s.version DESC LIMIT 1) AS summary
    FROM loan.contacts c
    JOIN loan.applications l ON l.workspace_id=c.workspace_id AND l.id=${identity.leadId} AND l.contact_id=c.id
    JOIN loan.campaigns p ON p.workspace_id=c.workspace_id AND p.id=${identity.campaignId}
    JOIN loan.agents a ON a.workspace_id=p.workspace_id AND a.id=p.agent_id AND a.id=${identity.agentId}
    JOIN loan.funnels f ON f.workspace_id=p.workspace_id AND f.id=p.funnel_id
    LEFT JOIN loan.whatsapp_bindings b ON b.workspace_id=c.workspace_id AND b.contact_id=c.id
    WHERE c.workspace_id=${scope.workspaceId}::uuid AND c.id=${identity.contactId}`.execute(
    db,
  );
  const row = rows.rows[0];
  if (
    !row ||
    scope.workspaceId !== actor.workspaceId ||
    scope.workspaceId !== identity.workspaceId
  )
    throw sourceChanged();
  const attachments = await listForContext(scope, identity);
  const availableDocuments = await listLibraryDocumentsForContext(
    scope,
    identity.campaignId,
  );
  const provenance =
    await sql<LoanContextProvenance>`SELECT entity_type,record_id,field_name,source,evidence_message_ids,evidence_attachment_ids
    FROM loan.crm_field_sources WHERE workspace_id=${scope.workspaceId}::uuid
      AND ((entity_type='CONTACT' AND record_id=${identity.contactId}) OR (entity_type='LEAD' AND record_id=${identity.leadId}))
    ORDER BY entity_type,field_name`.execute(db);
  // Provenance references the immutable execution result. Attest the exact
  // planned rows before inserting that result, then persist those rows in the
  // same transaction. Normal validation always reads the persisted provenance.
  const provenanceByField = new Map(
    [...provenance.rows, ...(options?.provenanceUpdates ?? [])].map((entry) => [
      JSON.stringify([entry.entity_type, entry.record_id, entry.field_name]),
      entry,
    ]),
  );
  const sortedProvenance = [...provenanceByField.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, value]) => value);
  return {
    fingerprint: sha256({
      version: 1,
      identity,
      ...row,
      campaign: loanCampaignDependencies(row.campaign, identity.contactId),
      attachments,
      availableDocuments,
      provenance: sortedProvenance,
      permissions: [...actor.grantedPermissions].sort(),
      permissionsVersion: actor.permissionsVersion,
    }),
  };
}

export async function assertLoanContextDependencies(
  scope: TenantScope,
  actor: ActorContext,
  identity: LoanContextIdentity,
  expectedFingerprint: string,
): Promise<void> {
  if (
    (await readLoanContextDependencies(scope, actor, identity)).fingerprint !==
    expectedFingerprint
  )
    throw sourceChanged();
}

function sourceChanged() {
  return applicationFailure({
    code: "LOAN_CONTEXT_SOURCE_CHANGED",
    category: "CONFLICT",
    retryable: true,
    safeMessage:
      "The lead or its response configuration changed; rebuild the response context",
  });
}
