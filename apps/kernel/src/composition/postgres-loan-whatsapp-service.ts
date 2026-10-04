import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { LoanWorkspaceData } from "@durbash/contracts";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  type ActorContext,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";
import type {
  ActivateLoanWhatsappBinding,
  DeactivateLoanWhatsappBinding,
  LoanWhatsappAdmittedIdentity,
  LoanWhatsappAdmission,
  LoanWhatsappAdmissionStatus,
  LoanWhatsappBinding,
} from "../loan-whatsapp/contracts.js";
import { captureLoanAttachment } from "./postgres-loan-document-service.js";
import { hasConflictingLoanTopic } from "../loan-documents/topic.js";
import type { VerifiedWhatsappMessage } from "../loan-whatsapp/webhook.js";

type BindingRow = {
  contact_id: string;
  campaign_id: string;
  lead_id: string;
  agent_id: string;
  binding_version: string;
  active: boolean;
};
type AdmissionRow = {
  admission_id: string;
  contact_id: string;
  inbound_message_id: string;
  admitted_through_position: string;
  campaign_id: string | null;
  lead_id: string | null;
  agent_id: string | null;
  binding_version: string | null;
  status: LoanWhatsappAdmissionStatus;
  reason: string | null;
  topic_mismatch: boolean;
  payload_hash: string;
};

/** Tenant transactions lock workspace metadata then the contact, matching transcript writes. */
export class PostgresLoanWhatsappService {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly admissionPolicy?: (
      scope: TenantScope,
      message: VerifiedWhatsappMessage,
      campaignId: string | undefined,
    ) => Promise<void>,
  ) {}

  activate(
    actor: ActorContext,
    input: ActivateLoanWhatsappBinding,
    fence?: (scope: TenantScope) => Promise<void>,
  ): Promise<LoanWhatsappBinding> {
    validateCommand(input);
    return this.changeBinding(actor, input, true, fence);
  }
  deactivate(
    actor: ActorContext,
    input: DeactivateLoanWhatsappBinding,
  ): Promise<LoanWhatsappBinding> {
    validateCommand(input);
    return this.changeBinding(actor, input, false);
  }

  private changeBinding(
    actor: ActorContext,
    input: ActivateLoanWhatsappBinding | DeactivateLoanWhatsappBinding,
    active: boolean,
    fence?: (scope: TenantScope) => Promise<void>,
  ): Promise<LoanWhatsappBinding> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockContact(scope, input.contactId);
      await fence?.(scope);
      const db = tenantDatabase(scope);
      // Command replay is resolved before checking current epoch. Old commands cannot reactivate anything.
      const replay = await sql<
        BindingRow & { expected_binding_version: string }
      >`
        SELECT *, binding_version::text, expected_binding_version::text FROM loan.whatsapp_binding_history
        WHERE workspace_id=${scope.workspaceId}::uuid AND activation_id=${input.activationId}::uuid
      `.execute(db);
      if (replay.rows[0]) {
        const row = replay.rows[0];
        if (
          row.contact_id !== input.contactId ||
          row.active !== active ||
          row.expected_binding_version !== input.expectedBindingVersion ||
          ("campaignId" in input &&
            (row.campaign_id !== input.campaignId ||
              row.lead_id !== input.leadId))
        )
          throw conflict("LOAN_WHATSAPP_ACTIVATION_CONFLICT");
        return binding(row);
      }
      const current = await readBinding(scope, input.contactId);
      if ((current?.binding_version ?? "0") !== input.expectedBindingVersion)
        throw conflict("LOAN_WHATSAPP_BINDING_CONFLICT");
      let campaignId = current?.campaign_id;
      let leadId = current?.lead_id;
      let agentId = current?.agent_id;
      if ("campaignId" in input) {
        campaignId = input.campaignId;
        leadId = input.leadId;
        const campaign = await sql<{
          agent_id: string;
        }>`SELECT agent_id FROM loan.campaigns WHERE workspace_id=${scope.workspaceId}::uuid AND id=${campaignId}`.execute(
          db,
        );
        agentId = campaign.rows[0]?.agent_id;
        if (!agentId) throw conflict("LOAN_WHATSAPP_CAMPAIGN_UNAVAILABLE");
        const reason = await eligibility(
          scope,
          input.contactId,
          campaignId,
          leadId,
          agentId,
        );
        if (reason) throw conflict(`LOAN_WHATSAPP_${reason}`);
      }
      if (!campaignId || !leadId || !agentId)
        throw conflict("LOAN_WHATSAPP_NO_ACTIVE_BINDING");
      const next = (BigInt(current?.binding_version ?? "0") + 1n).toString();
      await sql`
        INSERT INTO loan.whatsapp_bindings (workspace_id,contact_id,campaign_id,lead_id,agent_id,binding_version,active,activation_id)
        VALUES (${scope.workspaceId}::uuid,${input.contactId},${campaignId},${leadId},${agentId},${next}::bigint,${active},${input.activationId}::uuid)
        ON CONFLICT (workspace_id,contact_id) DO UPDATE SET campaign_id=EXCLUDED.campaign_id,lead_id=EXCLUDED.lead_id,
          agent_id=EXCLUDED.agent_id,binding_version=EXCLUDED.binding_version,active=EXCLUDED.active,activation_id=EXCLUDED.activation_id,activated_at=clock_timestamp()
      `.execute(db);
      await sql`
        INSERT INTO loan.whatsapp_binding_history (workspace_id,activation_id,contact_id,campaign_id,lead_id,agent_id,binding_version,expected_binding_version,active,activated_by_principal_id)
        VALUES (${scope.workspaceId}::uuid,${input.activationId}::uuid,${input.contactId},${campaignId},${leadId},${agentId},${next}::bigint,${input.expectedBindingVersion}::bigint,${active},${actor.principalId}::uuid)
      `.execute(db);
      // Cancellation is immediate, with a second fence at claim and context completion.
      await sql`UPDATE loan.whatsapp_admissions SET status='SUPPRESSED',reason='STALE_BINDING',processing_token=NULL,lease_until=NULL
        WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${input.contactId}
          AND status IN ('ADMITTED','PROCESSING','FAILED') AND binding_version <> ${next}::bigint`.execute(
        db,
      );
      return {
        contactId: input.contactId,
        campaignId,
        leadId,
        agentId,
        bindingVersion: next,
        active,
      };
    });
  }

  admit(
    actor: ActorContext,
    message: VerifiedWhatsappMessage,
  ): Promise<LoanWhatsappAdmission> {
    return this.unitOfWork.withActor(actor, (scope) =>
      this.admitInScope(scope, actor, message),
    );
  }

  /** Store transcript/identity atomically with an inbox receipt; never runs the model or downloads media. */
  async admitInScope(
    scope: TenantScope,
    actor: ActorContext,
    message: VerifiedWhatsappMessage,
  ): Promise<LoanWhatsappAdmission> {
    if (scope.workspaceId !== actor.workspaceId)
      throw conflict("LOAN_WHATSAPP_SCOPE_MISMATCH");
    const db = tenantDatabase(scope);
    // Admission can change the campaign reply flag (or consent). Acquire the
    // metadata write fence before contact locks, avoiding a later lock upgrade.
    await lockWorkspace(scope, true);
    // Serialize provider retries before resolving mutable customer phone metadata.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${scope.workspaceId}:${message.accountId}:${message.providerMessageId}`},0))`.execute(
      db,
    );
    const existing =
      await sql<AdmissionRow>`SELECT *,binding_version::text,admitted_through_position::text FROM loan.whatsapp_admissions
        WHERE workspace_id=${scope.workspaceId}::uuid AND account_id=${message.accountId} AND provider_message_id=${message.providerMessageId}`.execute(
        db,
      );
    if (existing.rows[0]) {
      if (existing.rows[0].payload_hash !== message.payloadHash)
        throw conflict("LOAN_WHATSAPP_MESSAGE_CONFLICT");
      if (
        message.accountId.startsWith("meta:") ||
        message.accountId.startsWith("simulator:")
      )
        await this.admissionPolicy?.(
          scope,
          message,
          existing.rows[0].campaign_id ?? undefined,
        );
      return admission(scope.workspaceId, existing.rows[0], true);
    }
    // Indian local numbers are canonicalized explicitly; no caller-supplied contact/tenant selector exists.
    const contacts = await sql<{
      id: string;
      phone: string;
    }>`SELECT id,phone FROM loan.contacts WHERE workspace_id=${scope.workspaceId}::uuid
        AND (regexp_replace(phone,'[^0-9]','','g')=${message.sender}
          OR ('91' || regexp_replace(phone,'[^0-9]','','g')=${message.sender} AND length(regexp_replace(phone,'[^0-9]','','g'))=10)) LIMIT 2`.execute(
      db,
    );
    if (contacts.rows.length !== 1)
      throw conflict("LOAN_WHATSAPP_SENDER_UNRESOLVED");
    const contactId = contacts.rows[0]!.id;
    await lockContact(scope, contactId);
    const current = await readBinding(scope, contactId);
    const scopeBinding = current?.active ? current : undefined;
    await this.admissionPolicy?.(scope, message, scopeBinding?.campaign_id);
    let reason = scopeBinding
      ? await eligibility(
          scope,
          contactId,
          scopeBinding.campaign_id,
          scopeBinding.lead_id,
          scopeBinding.agent_id,
        )
      : "NO_ACTIVE_BINDING";
    if (
      /^(?:stop|unsubscribe|opt out|do not message me)[.!]?$/i.test(
        message.text.trim(),
      )
    ) {
      await sql`UPDATE loan.contacts SET payload=jsonb_set(payload,'{consent}','"Opted out"'::jsonb) WHERE workspace_id=${scope.workspaceId}::uuid AND id=${contactId}`.execute(
        db,
      );
      // This server-owned change participates in the UI optimistic revision fence.
      await sql`UPDATE loan.workspaces SET revision=revision+1,updated_at=clock_timestamp(),updated_by_principal_id=${actor.principalId}::uuid WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
        db,
      );
      reason = "OPTED_OUT";
    }
    const admissionId = randomUUID();
    const inboundMessageId = randomUUID();
    const payload = {
      id: inboundMessageId,
      contactId,
      text: message.text,
      direction: "inbound",
      sender: message.sender,
      at: message.occurredAt,
      channel: message.accountId.startsWith("meta:")
        ? "whatsapp-cloud"
        : "whap",
    };
    const inserted = await sql<{
      position: string;
    }>`INSERT INTO loan.messages (workspace_id,id,payload,occurred_at)
        VALUES (${scope.workspaceId}::uuid,${inboundMessageId},${JSON.stringify(payload)}::jsonb,${message.occurredAt}::timestamptz) RETURNING position::text`.execute(
      db,
    );
    const position = inserted.rows[0]!.position;
    let topicMismatch = false;
    if (message.quotedProviderMessageId) {
      const quoted = await sql<{
        campaign_id: string | null;
        lead_id: string | null;
      }>`SELECT campaign_id,lead_id FROM loan.whatsapp_admissions
          WHERE workspace_id=${scope.workspaceId}::uuid AND account_id=${message.accountId} AND contact_id=${contactId} AND provider_message_id=${message.quotedProviderMessageId}
          UNION ALL SELECT t.context_json->'identity'->>'campaignId' AS campaign_id,t.context_json->'identity'->>'leadId' AS lead_id
          FROM loan.response_outbox o JOIN loan.response_turns t USING(workspace_id,turn_id)
          WHERE o.workspace_id=${scope.workspaceId}::uuid AND o.account_id=${message.accountId} AND t.contact_id=${contactId}
            AND o.provider_message_id=${message.quotedProviderMessageId} AND o.status='SENT'
          UNION ALL SELECT campaign_id,lead_id FROM loan.outbound_commands
          WHERE workspace_id=${scope.workspaceId}::uuid AND account_id=${message.accountId} AND contact_id=${contactId}
            AND provider_message_id=${message.quotedProviderMessageId} AND status='SENT'`.execute(
        db,
      );
      const old = quoted.rows[0];
      // Unknown quotes also require clarification: absence of attribution is
      // not evidence that a quoted message belongs to the current campaign.
      topicMismatch =
        quoted.rows.length !== 1 ||
        !old ||
        old.campaign_id !== scopeBinding?.campaign_id ||
        old.lead_id !== scopeBinding?.lead_id;
    }
    if (message.media !== undefined && scopeBinding !== undefined) {
      const campaign = await sql<{
        product: string;
      }>`SELECT product FROM loan.campaigns WHERE workspace_id=${scope.workspaceId}::uuid AND id=${scopeBinding.campaign_id}`.execute(
        db,
      );
      if (
        campaign.rows[0] &&
        hasConflictingLoanTopic(message.text, campaign.rows[0].product)
      )
        topicMismatch = true;
    }
    const result = await sql<AdmissionRow>`INSERT INTO loan.whatsapp_admissions
        (workspace_id,admission_id,account_id,provider_message_id,payload_hash,contact_id,inbound_message_id,admitted_through_position,
         campaign_id,lead_id,agent_id,binding_version,status,reason,quoted_provider_message_id,topic_mismatch)
        VALUES (${scope.workspaceId}::uuid,${admissionId}::uuid,${message.accountId},${message.providerMessageId},${message.payloadHash},${contactId},${inboundMessageId},${position}::bigint,
          ${scopeBinding?.campaign_id ?? null},${scopeBinding?.lead_id ?? null},${scopeBinding?.agent_id ?? null},${scopeBinding?.binding_version ?? null}::bigint,
          ${reason ? "SUPPRESSED" : "ADMITTED"},${reason},${message.quotedProviderMessageId ?? null},${topicMismatch})
        RETURNING *,binding_version::text,admitted_through_position::text`.execute(
      db,
    );
    if (!reason && scopeBinding) {
      // A reply belongs to this admitted participation only. Do not mark an
      // inactive campaign, another lead for the contact, or a suppressed input.
      const changed = await sql`UPDATE loan.campaigns
          SET payload=jsonb_set(payload,'{leads}',(
            SELECT jsonb_agg(
              CASE WHEN member->>'contactId'=${contactId} AND member->>'applicationId'=${scopeBinding.lead_id}
                THEN jsonb_set(member,'{replied}','true'::jsonb) ELSE member END ORDER BY ordinal)
            FROM jsonb_array_elements(payload->'leads') WITH ORDINALITY AS members(member,ordinal)
          ))
          WHERE workspace_id=${scope.workspaceId}::uuid AND id=${scopeBinding.campaign_id}
            AND EXISTS(SELECT 1 FROM jsonb_array_elements(payload->'leads') AS member
              WHERE member->>'contactId'=${contactId} AND member->>'applicationId'=${scopeBinding.lead_id}
                AND member->>'replied' IS DISTINCT FROM 'true')
          RETURNING id`.execute(db);
      if (changed.rows.length) {
        await sql`UPDATE loan.workspaces SET revision=revision+1,updated_at=clock_timestamp(),updated_by_principal_id=${actor.principalId}::uuid
            WHERE workspace_id=${scope.workspaceId}::uuid`.execute(db);
      }
    }
    await captureLoanAttachment(
      scope,
      {
        admissionId,
        contactId,
        inboundMessageId,
        campaignId: scopeBinding?.campaign_id ?? null,
        leadId: scopeBinding?.lead_id ?? null,
        bindingVersion: scopeBinding?.binding_version ?? null,
        topicMismatch,
      },
      message,
    );
    return admission(scope.workspaceId, result.rows[0]!, false);
  }

  readAdmission(
    actor: ActorContext,
    admissionId: string,
  ): Promise<LoanWhatsappAdmission | null> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      const result =
        await sql<AdmissionRow>`SELECT *,binding_version::text,admitted_through_position::text FROM loan.whatsapp_admissions
        WHERE workspace_id=${scope.workspaceId}::uuid AND admission_id=${admissionId}::uuid`.execute(
          tenantDatabase(scope),
        );
      return result.rows[0]
        ? admission(scope.workspaceId, result.rows[0], true)
        : null;
    });
  }

  verifyAdmission(
    actor: ActorContext,
    identity: LoanWhatsappAdmittedIdentity,
  ): Promise<boolean> {
    if (actor.workspaceId !== identity.workspaceId)
      return Promise.resolve(false);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockContact(scope, identity.contactId);
      return (await verify(scope, identity)) === null;
    });
  }

  claim(
    actor: ActorContext,
    identity: LoanWhatsappAdmittedIdentity,
  ): Promise<string | null> {
    if (actor.workspaceId !== identity.workspaceId)
      return Promise.resolve(null);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockContact(scope, identity.contactId);
      const reason = await verify(scope, identity, "pending");
      if (reason) {
        if (reason === "ADMISSION_MISMATCH" || reason === "SCOPE_MISMATCH")
          return null;
        await sql`UPDATE loan.whatsapp_admissions SET status='SUPPRESSED',reason=${reason},processing_token=NULL,lease_until=NULL
          WHERE workspace_id=${scope.workspaceId}::uuid AND admission_id=${identity.admissionId}::uuid AND status IN ('ADMITTED','FAILED','PROCESSING')`.execute(
          tenantDatabase(scope),
        );
        return null;
      }
      const token = randomUUID();
      const result =
        await sql`UPDATE loan.whatsapp_admissions SET status='PROCESSING',reason=NULL,processing_token=${token}::uuid,
          lease_until=clock_timestamp()+interval '4 minutes',attempts=attempts+1
        WHERE workspace_id=${scope.workspaceId}::uuid AND admission_id=${identity.admissionId}::uuid
          AND (status IN ('ADMITTED','FAILED') OR (status='PROCESSING' AND lease_until<clock_timestamp())) RETURNING admission_id`.execute(
          tenantDatabase(scope),
        );
      return result.rows.length ? token : null;
    });
  }

  finish(
    actor: ActorContext,
    identity: LoanWhatsappAdmittedIdentity,
    token: string,
    disposition: "COMPLETED" | "FAILED" | "SUPPRESSED",
    reason: string | null = null,
  ): Promise<boolean> {
    if (actor.workspaceId !== identity.workspaceId)
      return Promise.resolve(false);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockContact(scope, identity.contactId);
      const stale = await verify(
        scope,
        identity,
        disposition === "COMPLETED"
          ? "sent"
          : disposition === "FAILED"
            ? "pending"
            : undefined,
      );
      if (stale === "ADMISSION_MISMATCH" || stale === "SCOPE_MISMATCH")
        return false;
      const result =
        await sql`UPDATE loan.whatsapp_admissions SET status=${stale ? "SUPPRESSED" : disposition},reason=${stale ?? reason},
          processing_token=NULL,lease_until=NULL,completed_at=clock_timestamp()
        WHERE workspace_id=${scope.workspaceId}::uuid AND admission_id=${identity.admissionId}::uuid AND status='PROCESSING' AND processing_token=${token}::uuid
        RETURNING admission_id`.execute(tenantDatabase(scope));
      return !stale && result.rows.length === 1;
    });
  }
}

async function lockWorkspace(
  scope: TenantScope,
  exclusive = false,
): Promise<void> {
  await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid ${exclusive ? sql`FOR UPDATE` : sql`FOR SHARE`}`.execute(
    tenantDatabase(scope),
  );
}
async function lockContact(
  scope: TenantScope,
  contactId: string,
): Promise<void> {
  await lockWorkspace(scope);
  const result =
    await sql`SELECT id FROM loan.contacts WHERE workspace_id=${scope.workspaceId}::uuid AND id=${contactId} FOR UPDATE`.execute(
      tenantDatabase(scope),
    );
  if (!result.rows.length) throw conflict("LOAN_WHATSAPP_CONTACT_UNAVAILABLE");
}
async function readBinding(
  scope: TenantScope,
  contactId: string,
): Promise<BindingRow | undefined> {
  return (
    await sql<BindingRow>`SELECT *,binding_version::text FROM loan.whatsapp_bindings WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${contactId}`.execute(
      tenantDatabase(scope),
    )
  ).rows[0];
}
async function eligibility(
  scope: TenantScope,
  contactId: string,
  campaignId: string,
  leadId: string,
  agentId: string,
  ignoreOwnHandoff = false,
): Promise<string | null> {
  const db = tenantDatabase(scope);
  const rows = await sql<{
    contact: LoanWorkspaceData["contacts"][number];
    campaign: LoanWorkspaceData["campaigns"][number];
    lead: LoanWorkspaceData["applications"][number];
    agent: LoanWorkspaceData["agents"][number];
    human: boolean;
  }>`SELECT c.payload AS contact,p.payload AS campaign,l.payload AS lead,a.payload AS agent,
      COALESCE((SELECT (payload ->> 'text') LIKE '%advisor%' FROM loan.messages WHERE workspace_id=c.workspace_id AND contact_id=c.id AND is_handoff ORDER BY position DESC LIMIT 1),false) AS human
    FROM loan.contacts c JOIN loan.campaigns p ON p.workspace_id=c.workspace_id AND p.id=${campaignId}
    JOIN loan.applications l ON l.workspace_id=c.workspace_id AND l.id=${leadId} AND l.contact_id=c.id
    JOIN loan.agents a ON a.workspace_id=p.workspace_id AND a.id=${agentId} AND a.id=p.agent_id
    WHERE c.workspace_id=${scope.workspaceId}::uuid AND c.id=${contactId}`.execute(
    db,
  );
  const row = rows.rows[0];
  if (!row) return "SCOPE_UNAVAILABLE";
  if (row.contact.consent !== "Opted in") return "CONSENT_REQUIRED";
  if (row.human && !ignoreOwnHandoff) return "HUMAN_TAKEOVER";
  if (row.campaign.status !== "Active") return "CAMPAIGN_INACTIVE";
  if (!row.agent.active) return "AGENT_INACTIVE";
  if (row.lead.closure || ["Closed", "Disbursed"].includes(row.lead.stage))
    return "LEAD_CLOSED";
  if (row.lead.product !== row.campaign.product) return "LEAD_PRODUCT_MISMATCH";
  const leads = row.campaign.leads.filter(
    (item) => item.contactId === contactId,
  );
  if (leads.length !== 1 || leads[0]?.applicationId !== leadId)
    return "LEAD_AMBIGUOUS";
  return null;
}
async function verify(
  scope: TenantScope,
  identity: LoanWhatsappAdmittedIdentity,
  ownHandoff?: "pending" | "sent",
): Promise<string | null> {
  if (scope.workspaceId !== identity.workspaceId) return "SCOPE_MISMATCH";
  const persisted = await sql<{
    present: boolean;
  }>`SELECT EXISTS(SELECT 1 FROM loan.whatsapp_admissions
    WHERE workspace_id=${scope.workspaceId}::uuid AND admission_id=${identity.admissionId}::uuid AND contact_id=${identity.contactId}
      AND campaign_id=${identity.campaignId} AND lead_id=${identity.leadId} AND agent_id=${identity.agentId}
      AND binding_version=${identity.bindingVersion}::bigint AND inbound_message_id=${identity.inboundMessageId}
      AND admitted_through_position=${identity.admittedThroughPosition}::bigint AND status <> 'SUPPRESSED') AS present`.execute(
    tenantDatabase(scope),
  );
  if (!persisted.rows[0]?.present) return "ADMISSION_MISMATCH";
  const current = await readBinding(scope, identity.contactId);
  if (
    !current?.active ||
    current.binding_version !== identity.bindingVersion ||
    current.campaign_id !== identity.campaignId ||
    current.lead_id !== identity.leadId ||
    current.agent_id !== identity.agentId
  )
    return "STALE_BINDING";
  const reason = await eligibility(
    scope,
    identity.contactId,
    identity.campaignId,
    identity.leadId,
    identity.agentId,
  );
  if (
    reason === "HUMAN_TAKEOVER" &&
    ownHandoff &&
    (await ownsHandoffAcknowledgment(scope, identity, ownHandoff))
  )
    // Only the original, already admitted turn may finish its own acknowledgment.
    // Recheck all other gates: human takeover must not mask a later opt-out,
    // campaign pause, closed lead, inactive agent or changed membership.
    return eligibility(
      scope,
      identity.contactId,
      identity.campaignId,
      identity.leadId,
      identity.agentId,
      true,
    );
  return reason;
}

async function ownsHandoffAcknowledgment(
  scope: TenantScope,
  identity: LoanWhatsappAdmittedIdentity,
  mode: "pending" | "sent",
): Promise<boolean> {
  const rows = await sql<{
    status: string;
    outbox_status: string | null;
    provider_message_id: string | null;
    latest_handoff_id: string | null;
    result: {
      suppressReply?: unknown;
      handoffMessageId?: unknown;
      results?: unknown;
    };
  }>`SELECT t.status,o.status AS outbox_status,o.provider_message_id,e.result,
      (SELECT id FROM loan.messages WHERE workspace_id=t.workspace_id AND contact_id=t.contact_id AND is_handoff ORDER BY position DESC LIMIT 1) AS latest_handoff_id
    FROM loan.response_turns t
    JOIN loan.tool_executions e ON e.workspace_id=t.workspace_id AND e.admission_id=t.admission_id
      AND ((e.round=1 AND e.execution_id=t.turn_id) OR (e.round=2 AND e.execution_id=t.continuation_execution_id))
      AND e.context_build_id::text=(CASE WHEN e.round=2 THEN t.continuation_context ELSE t.context_json END)->>'buildId'
    LEFT JOIN loan.response_outbox o ON o.workspace_id=t.workspace_id AND o.turn_id=t.turn_id
    WHERE t.workspace_id=${scope.workspaceId}::uuid AND t.admission_id=${identity.admissionId}::uuid AND t.contact_id=${identity.contactId}
      AND t.context_json->'identity'->>'bindingVersion'=${identity.bindingVersion}
      AND NOT EXISTS (
        SELECT 1 FROM loan.tool_executions prior,
          jsonb_array_elements(CASE WHEN jsonb_typeof(prior.result->'results')='array' THEN prior.result->'results' ELSE '[]'::jsonb END) action
        WHERE prior.workspace_id=t.workspace_id AND prior.admission_id=t.admission_id
          AND action->>'status'='APPLIED' AND action->>'tool' IN ('record_contact_opt_out','close_lead'))
    ORDER BY e.round DESC LIMIT 1`.execute(tenantDatabase(scope));
  const row = rows.rows[0];
  if (
    !row ||
    row.result.suppressReply !== true ||
    typeof row.result.handoffMessageId !== "string" ||
    row.latest_handoff_id !== row.result.handoffMessageId ||
    !Array.isArray(row.result.results) ||
    !row.result.results.length ||
    !row.result.results.every(
      (entry: unknown) =>
        typeof entry === "object" &&
        entry !== null &&
        "status" in entry &&
        entry.status === "APPLIED",
    ) ||
    !row.result.results.some(
      (entry: { tool?: unknown }) => entry.tool === "handoff_to_advisor",
    )
  )
    return false;
  if (
    row.status === "SENT" &&
    row.outbox_status === "SENT" &&
    row.provider_message_id
  )
    return true;
  // A saved SENDING intent may already have reached the customer. Never let an
  // inbound retry resend it; the response outbox remains subject to reconciliation.
  return (
    mode === "pending" &&
    ["MODEL_READY", "ACTIONS_DONE"].includes(row.status) &&
    row.outbox_status === null
  );
}
function binding(row: BindingRow): LoanWhatsappBinding {
  return {
    contactId: row.contact_id,
    campaignId: row.campaign_id,
    leadId: row.lead_id,
    agentId: row.agent_id,
    bindingVersion: row.binding_version,
    active: row.active,
  };
}
function admission(
  workspaceId: string,
  row: AdmissionRow,
  duplicate: boolean,
): LoanWhatsappAdmission {
  const identity =
    row.campaign_id !== null &&
    row.lead_id !== null &&
    row.agent_id !== null &&
    row.binding_version !== null
      ? {
          admissionId: row.admission_id,
          workspaceId,
          contactId: row.contact_id,
          campaignId: row.campaign_id,
          leadId: row.lead_id,
          agentId: row.agent_id,
          bindingVersion: row.binding_version,
          inboundMessageId: row.inbound_message_id,
          admittedThroughPosition: row.admitted_through_position,
        }
      : null;
  return {
    admissionId: row.admission_id,
    inboundMessageId: row.inbound_message_id,
    admittedThroughPosition: row.admitted_through_position,
    status: row.status,
    reason: row.reason,
    duplicate,
    identity,
    topicMismatch: row.topic_mismatch,
  };
}
function validateCommand(
  input: ActivateLoanWhatsappBinding | DeactivateLoanWhatsappBinding,
): void {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      input.activationId,
    ) ||
    !/^(0|[1-9][0-9]{0,18})$/.test(input.expectedBindingVersion) ||
    BigInt(input.expectedBindingVersion) >= 9223372036854775807n ||
    !input.contactId ||
    input.contactId.length > 128 ||
    ("campaignId" in input &&
      (!input.campaignId ||
        input.campaignId.length > 128 ||
        !input.leadId ||
        input.leadId.length > 128))
  )
    throw applicationFailure({
      code: "LOAN_WHATSAPP_COMMAND_INVALID",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The campaign activation command is invalid",
    });
}
function conflict(code: string): Error {
  return applicationFailure({
    code,
    category: "CONFLICT",
    retryable: false,
    safeMessage: "The WhatsApp message or campaign binding is not eligible",
  });
}
