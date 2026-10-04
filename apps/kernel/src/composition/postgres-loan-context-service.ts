import type { LoanTelemetrySink } from "../loan-observability/contracts.js";
import { noopLoanTelemetry } from "../loan-observability/telemetry.js";
import { sql } from "kysely";

import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  sha256,
  type ActorContext,
  type Clock,
  type IdGenerator,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";

import {
  buildLoanContext,
  shouldRetrieveLoanKnowledge,
} from "../loan-context/builder.js";
import type {
  LoanAgent,
  LoanCampaign,
  LoanContact,
  LoanLead,
  LoanFunnel,
  LoanContextIdentity,
  LoanContextKnowledgeProvider,
  LoanContextKnowledgeResult,
  LoanContextMessage,
  LoanContextPackage,
  LoanContextSnapshot,
  LoanConversationSummary,
  LoanConversationControl,
  LoanContextBuildOptions,
} from "../loan-context/types.js";
import type { SaveLoanContextSummary } from "../loan-context/http-service.js";
import { listForContext } from "./postgres-loan-document-service.js";
import { readCampaignKnowledgeLinks } from "./postgres-loan-campaign-knowledge-links.js";
import { listLibraryDocumentsForContext } from "./postgres-loan-library-service.js";
import {
  loanCampaignDependencies,
  readLoanContextDependencies,
} from "./postgres-loan-context-dependencies.js";

/** Product adapter for the existing loan CRM and append-only transcript. */
export class PostgresLoanContextService {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly knowledge: LoanContextKnowledgeProvider,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly options: LoanContextBuildOptions = {
      inputTokenLimit: 32_000,
      knowledgeTokenLimit: 2_500,
    },
    private readonly telemetry: LoanTelemetrySink = noopLoanTelemetry,
  ) {}

  getCampaignKnowledgeLinks(actor: ActorContext, campaignId: string) {
    return readCampaignKnowledgeLinks(this.unitOfWork, actor, campaignId);
  }

  /** Called inside the executor/send transaction, after current eligibility locks. */
  async verifyKnowledgeInScope(
    actor: ActorContext,
    context: LoanContextPackage,
    scope: TenantScope,
  ): Promise<void> {
    if (context.trace.knowledgeStatus === "SKIPPED") return;
    const snapshot = await readSnapshot(scope, actor, context.identity);
    if (
      this.knowledge.fingerprintInScope !== undefined &&
      (await this.knowledge.fingerprintInScope(actor, snapshot, scope)) !==
        context.sources.knowledgeFingerprint
    )
      throw sourceChanged();
  }

  async buildAdmission(
    actor: ActorContext,
    admissionId: string,
  ): Promise<LoanContextPackage> {
    requirePermission(actor, "loan:read");
    validUuid(admissionId);
    const identity = await this.unitOfWork.withActor(actor, (scope) =>
      readAdmission(scope, admissionId),
    );
    return this.build(actor, identity);
  }

  async build(
    actor: ActorContext,
    identity: LoanContextIdentity,
  ): Promise<LoanContextPackage> {
    return this.telemetry.run(
      {
        workspaceId: actor.workspaceId,
        traceId: actor.traceId,
        contactId: identity.contactId,
        campaignId: identity.campaignId,
        leadId: identity.leadId,
      },
      "context",
      () => this.buildContext(actor, identity),
    );
  }

  private async buildContext(
    actor: ActorContext,
    identity: LoanContextIdentity,
  ): Promise<LoanContextPackage> {
    requirePermission(actor, "loan:read");
    validateIdentity(actor, identity);
    const snapshot = await this.unitOfWork.withActor(actor, (scope) =>
      readSnapshot(scope, actor, identity),
    );
    const knowledge: LoanContextKnowledgeResult = shouldRetrieveLoanKnowledge(
      snapshot,
    )
      ? await this.telemetry.run(
          { workspaceId: actor.workspaceId, traceId: actor.traceId },
          "rag",
          () => this.knowledge.search(actor, snapshot),
        )
      : { status: "SKIPPED", matches: [], sourceFingerprint: "not-required" };
    if (
      knowledge.status !== "SKIPPED" &&
      this.knowledge.fingerprint !== undefined
    ) {
      const current = await this.knowledge.fingerprint(actor, snapshot);
      if (current !== knowledge.sourceFingerprint) throw sourceChanged();
    }
    const built = buildLoanContext(
      snapshot,
      knowledge,
      this.ids.next(),
      this.options,
    );
    const fingerprint = sha256(
      JSON.stringify({
        identity,
        // Revision remains an editor concurrency token, not a context dependency.
        sources: { ...built.sources, workspaceRevision: undefined },
        trace: built.trace,
        disposition: built.disposition,
        reasons: built.reasons,
        options: this.options,
      }),
    );
    return this.unitOfWork.withActor(actor, async (scope) => {
      // Workspace/binding locks fence metadata edits and activation through commit.
      // Sending a later model reply must attest the admission again at send time.
      const current = await readSnapshot(scope, actor, identity);
      if (current.sourceFingerprint !== snapshot.sourceFingerprint)
        throw sourceChanged();
      if (
        knowledge.status !== "SKIPPED" &&
        this.knowledge.fingerprintInScope !== undefined &&
        (await this.knowledge.fingerprintInScope(actor, current, scope)) !==
          knowledge.sourceFingerprint
      )
        throw sourceChanged();
      const db = tenantDatabase(scope);
      await sql`INSERT INTO loan.context_builds
        (workspace_id,build_id,admission_id,build_fingerprint,disposition,reasons,sources,trace,created_at)
        VALUES (${scope.workspaceId}::uuid,${built.buildId}::uuid,${identity.admissionId}::uuid,${fingerprint},
          ${built.disposition},${JSON.stringify(built.reasons)}::jsonb,${JSON.stringify(built.sources)}::jsonb,
          ${JSON.stringify(built.trace)}::jsonb,${this.clock.now()})
        ON CONFLICT (workspace_id,admission_id,build_fingerprint) DO NOTHING`.execute(
        db,
      );
      const saved = await sql<{
        build_id: string;
        sources: LoanContextPackage["sources"];
      }>`SELECT build_id,sources FROM loan.context_builds
        WHERE workspace_id=${scope.workspaceId}::uuid AND admission_id=${identity.admissionId}::uuid
          AND build_fingerprint=${fingerprint}`.execute(db);
      // A replay may observe a newer UI revision without changed dependencies.
      // Return the originally attested sources so the executor sees the same build.
      return {
        ...built,
        buildId: saved.rows[0]!.build_id,
        sources: saved.rows[0]!.sources,
      };
    });
  }

  async getTrace(actor: ActorContext, buildId: string): Promise<unknown> {
    requirePermission(actor, "loan:read");
    validUuid(buildId);
    return this.unitOfWork.withActor(actor, async (scope) => {
      const result =
        await sql`SELECT build_id AS "buildId", admission_id AS "admissionId", disposition,
        reasons, sources, trace, created_at AS "createdAt" FROM loan.context_builds
        WHERE workspace_id=${scope.workspaceId}::uuid AND build_id=${buildId}::uuid`.execute(
          tenantDatabase(scope),
        );
      if (!result.rows[0]) throw missing();
      return result.rows[0];
    });
  }

  /** Trusted operator/future tool boundary; the context builder never invents a summary. */
  async saveSummary(
    actor: ActorContext,
    input: SaveLoanContextSummary,
  ): Promise<LoanConversationSummary> {
    requirePermission(actor, "loan:write");
    validateSummary(input);
    return this.unitOfWork.withActor(actor, async (scope) => {
      const db = tenantDatabase(scope);
      await lockWorkspace(scope, true);
      const latest = await sql<{
        version: number;
        through_position: string;
      }>`SELECT version,through_position::text
        FROM loan.context_summaries WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${input.contactId}
        ORDER BY version DESC LIMIT 1`.execute(db);
      const previous = latest.rows[0];
      if (
        (previous?.version ?? 0) !== input.expectedVersion ||
        (previous &&
          BigInt(input.throughPosition) < BigInt(previous.through_position))
      )
        throw conflict("LOAN_CONTEXT_SUMMARY_CONFLICT");
      const watermark =
        await sql`SELECT id FROM loan.messages WHERE workspace_id=${scope.workspaceId}::uuid
        AND contact_id=${input.contactId} AND position=${input.throughPosition}::bigint AND direction <> 'note'`.execute(
          db,
        );
      if (!watermark.rows.length)
        throw invalid("LOAN_CONTEXT_SUMMARY_EVIDENCE_INVALID");
      const evidenceIds = [
        ...new Set(
          input.segments.flatMap((segment) => [...segment.evidenceMessageIds]),
        ),
      ];
      const evidence = await sql<{
        id: string;
        campaign_id: string | null;
        lead_id: string | null;
      }>`
        SELECT m.id,coalesce(a.campaign_id,t.context_json->'identity'->>'campaignId',operational.campaign_id) AS campaign_id,
          coalesce(a.lead_id,t.context_json->'identity'->>'leadId',operational.lead_id) AS lead_id FROM loan.messages m LEFT JOIN loan.whatsapp_admissions a
          ON a.workspace_id=m.workspace_id AND a.inbound_message_id=m.id
        LEFT JOIN loan.response_outbox o ON o.workspace_id=m.workspace_id AND o.outbound_message_id=m.id AND o.status='SENT'
        LEFT JOIN loan.response_turns t ON t.workspace_id=o.workspace_id AND t.turn_id=o.turn_id
        LEFT JOIN loan.outbound_commands operational ON operational.workspace_id=m.workspace_id AND operational.outbound_message_id=m.id AND operational.status='SENT'
        WHERE m.workspace_id=${scope.workspaceId}::uuid AND m.contact_id=${input.contactId}
          AND m.id=ANY(${evidenceIds}::text[]) AND m.position<=${input.throughPosition}::bigint AND m.direction <> 'note'`.execute(
        db,
      );
      if (evidence.rows.length !== evidenceIds.length)
        throw invalid("LOAN_CONTEXT_SUMMARY_EVIDENCE_INVALID");
      for (const segment of input.segments) {
        if (segment.scope !== "LEAD") continue;
        const belongs =
          await sql`SELECT 1 FROM loan.applications l JOIN loan.campaign_leads c
          ON c.workspace_id=l.workspace_id AND c.application_id=l.id AND c.contact_id=l.contact_id
          WHERE l.workspace_id=${scope.workspaceId}::uuid AND l.id=${segment.leadId}
            AND l.contact_id=${input.contactId} AND c.campaign_id=${segment.campaignId}`.execute(
            db,
          );
        if (
          !belongs.rows.length ||
          evidence.rows.some(
            (row) =>
              segment.evidenceMessageIds.includes(row.id) &&
              row.lead_id !== null &&
              (row.lead_id !== segment.leadId ||
                row.campaign_id !== segment.campaignId),
          )
        ) {
          throw invalid("LOAN_CONTEXT_SUMMARY_EVIDENCE_INVALID");
        }
      }
      const summary: LoanConversationSummary = {
        version: input.expectedVersion + 1,
        throughPosition: input.throughPosition,
        segments: input.segments,
      };
      await sql`INSERT INTO loan.context_summaries(workspace_id,contact_id,version,through_position,segments,created_by_principal_id,created_at)
        VALUES (${scope.workspaceId}::uuid,${input.contactId},${summary.version},${summary.throughPosition}::bigint,
          ${JSON.stringify(summary.segments)}::jsonb,${actor.principalId}::uuid,${this.clock.now()})`.execute(
        db,
      );
      return summary;
    });
  }

  async linkDocument(
    actor: ActorContext,
    input: { loanDocumentId: string; knowledgeDocumentId: string },
  ): Promise<void> {
    requireOwner(actor);
    validUuid(input.knowledgeDocumentId);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockWorkspace(scope, true);
      const db = tenantDatabase(scope);
      const eligible =
        await sql`SELECT 1 FROM loan.documents l JOIN knowledge.curated_documents d
        ON d.workspace_id=l.workspace_id AND d.document_id=${input.knowledgeDocumentId}::uuid
        WHERE l.workspace_id=${scope.workspaceId}::uuid AND l.id=${input.loanDocumentId}
          AND l.payload->>'purpose'='Agent reference'`.execute(db);
      if (!eligible.rows.length)
        throw invalid("LOAN_CONTEXT_DOCUMENT_LINK_INVALID");
      await sql`INSERT INTO loan.context_document_links(workspace_id,loan_document_id,knowledge_document_id)
        VALUES (${scope.workspaceId}::uuid,${input.loanDocumentId},${input.knowledgeDocumentId}::uuid)
        ON CONFLICT(workspace_id,loan_document_id) DO UPDATE SET knowledge_document_id=excluded.knowledge_document_id`.execute(
        db,
      );
    });
  }

  async assignAgentCollections(
    actor: ActorContext,
    input: { agentId: string; collectionIds: readonly string[] },
  ): Promise<void> {
    requireOwner(actor);
    if (
      input.collectionIds.length > 100 ||
      new Set(input.collectionIds).size !== input.collectionIds.length
    )
      throw invalid();
    input.collectionIds.forEach(validUuid);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockWorkspace(scope, true);
      const db = tenantDatabase(scope);
      const agent =
        await sql`SELECT 1 FROM loan.agents WHERE workspace_id=${scope.workspaceId}::uuid AND id=${input.agentId}`.execute(
          db,
        );
      const bases =
        await sql`SELECT knowledge_base_id FROM knowledge.knowledge_bases WHERE workspace_id=${scope.workspaceId}::uuid
        AND knowledge_base_id=ANY(${[...input.collectionIds]}::uuid[]) AND status='ACTIVE'`.execute(
          db,
        );
      if (
        !agent.rows.length ||
        bases.rows.length !== input.collectionIds.length
      )
        throw invalid("LOAN_CONTEXT_COLLECTION_ASSIGNMENT_INVALID");
      await sql`DELETE FROM loan.context_agent_collections WHERE workspace_id=${scope.workspaceId}::uuid AND agent_id=${input.agentId}`.execute(
        db,
      );
      for (const id of input.collectionIds)
        await sql`INSERT INTO loan.context_agent_collections(workspace_id,agent_id,collection_id)
        VALUES (${scope.workspaceId}::uuid,${input.agentId},${id}::uuid)`.execute(
          db,
        );
    });
  }
}

async function readAdmission(
  scope: TenantScope,
  admissionId: string,
): Promise<LoanContextIdentity> {
  const result =
    await sql<LoanContextIdentity>`SELECT admission_id AS "admissionId",workspace_id AS "workspaceId",
    contact_id AS "contactId",campaign_id AS "campaignId",lead_id AS "leadId",agent_id AS "agentId",
    binding_version::text AS "bindingVersion",inbound_message_id AS "inboundMessageId",
    admitted_through_position::text AS "admittedThroughPosition" FROM loan.whatsapp_admissions
    WHERE workspace_id=${scope.workspaceId}::uuid AND admission_id=${admissionId}::uuid AND status<>'SUPPRESSED'`.execute(
      tenantDatabase(scope),
    );
  if (!result.rows[0]) throw missing();
  return result.rows[0];
}

async function readSnapshot(
  scope: TenantScope,
  actor: ActorContext,
  identity: LoanContextIdentity,
): Promise<LoanContextSnapshot> {
  const revision = await lockWorkspace(scope);
  const persisted = await readAdmission(scope, identity.admissionId);
  if (
    Object.keys(persisted).some(
      (key) =>
        persisted[key as keyof LoanContextIdentity] !==
        identity[key as keyof LoanContextIdentity],
    )
  )
    throw stale();
  const db = tenantDatabase(scope);
  const binding =
    await sql`SELECT 1 FROM loan.whatsapp_bindings WHERE workspace_id=${scope.workspaceId}::uuid
    AND contact_id=${identity.contactId} AND active AND campaign_id=${identity.campaignId} AND lead_id=${identity.leadId}
    AND agent_id=${identity.agentId} AND binding_version=${identity.bindingVersion}::bigint FOR SHARE`.execute(
      db,
    );
  if (!binding.rows.length) throw stale();
  const core = await sql<{
    contact: LoanContact;
    lead: LoanLead;
    campaign: LoanCampaign;
    agent: LoanAgent;
    funnel: LoanFunnel;
    human: boolean;
    conversation_control: LoanConversationControl;
    topic_mismatch: boolean;
  }>`
    SELECT c.payload AS contact,l.payload AS lead,p.payload AS campaign,a.payload AS agent,f.payload AS funnel,
      COALESCE(control.human,false) AS human,
      jsonb_build_object('mode',CASE WHEN COALESCE(control.human,false) THEN 'ADVISOR' ELSE 'AI' END,
        'latestTransition',CASE WHEN control.id IS NULL THEN NULL ELSE
          jsonb_build_object('kind',CASE WHEN control.human THEN 'HANDOFF_TO_ADVISOR' ELSE 'RETURN_TO_AI' END,
            'messageId',control.id,'position',control.position::text,'at',control.at) END) AS conversation_control,
      ad.topic_mismatch
    FROM loan.contacts c JOIN loan.applications l ON l.workspace_id=c.workspace_id AND l.id=${identity.leadId} AND l.contact_id=c.id
    JOIN loan.campaigns p ON p.workspace_id=c.workspace_id AND p.id=${identity.campaignId}
    JOIN loan.agents a ON a.workspace_id=p.workspace_id AND a.id=p.agent_id AND a.id=${identity.agentId}
    JOIN loan.funnels f ON f.workspace_id=p.workspace_id AND f.id=p.funnel_id
    JOIN loan.whatsapp_admissions ad ON ad.workspace_id=c.workspace_id AND ad.admission_id=${identity.admissionId}::uuid
    LEFT JOIN LATERAL (
      SELECT id,position,payload->>'at' AS at,(payload->>'text') LIKE '%advisor%' AS human
      FROM loan.messages WHERE workspace_id=c.workspace_id AND contact_id=c.id AND is_handoff
      ORDER BY position DESC LIMIT 1
    ) control ON true
    WHERE c.workspace_id=${scope.workspaceId}::uuid AND c.id=${identity.contactId}`.execute(
    db,
  );
  const row = core.rows[0];
  if (
    !row ||
    row.human ||
    row.contact.consent !== "Opted in" ||
    row.campaign.status !== "Active" ||
    !row.agent.active ||
    row.lead.closure ||
    ["Closed", "Disbursed"].includes(row.lead.stage) ||
    row.lead.product !== row.campaign.product
  )
    throw stale();
  const membership = row.campaign.leads.filter(
    (lead) => lead.contactId === identity.contactId,
  );
  if (
    membership.length !== 1 ||
    membership[0]?.applicationId !== identity.leadId
  )
    throw stale();
  const inputRows = await messages(scope, identity, "input", "0", 1);
  const input = inputRows[0];
  if (
    !input ||
    input.id !== identity.inboundMessageId ||
    input.direction !== "inbound" ||
    input.leadId !== identity.leadId
  )
    throw stale();
  const summaries = await sql<{
    version: number;
    throughPosition: string;
    segments: LoanConversationSummary["segments"];
  }>`
    SELECT s.version,s.through_position::text AS "throughPosition",s.segments FROM loan.context_summaries s
    WHERE s.workspace_id=${scope.workspaceId}::uuid AND s.contact_id=${identity.contactId}
      AND (s.through_position < ${identity.admittedThroughPosition}::bigint
        OR (s.through_position = ${identity.admittedThroughPosition}::bigint AND EXISTS (
          SELECT 1 FROM loan.tool_executions e WHERE e.workspace_id=s.workspace_id
            AND e.admission_id=${identity.admissionId}::uuid AND e.round=1
            AND e.result->>'summaryVersion'=s.version::text
        ))) ORDER BY s.version DESC LIMIT 1`.execute(db);
  const summary = summaries.rows[0] ?? null;
  const attachments = await listForContext(scope, identity);
  const availableDocuments = await listLibraryDocumentsForContext(
    scope,
    identity.campaignId,
  );
  const provenance = await sql<
    NonNullable<LoanContextSnapshot["crmFieldSources"]>[number]
  >`SELECT entity_type AS entity,field_name AS field,source,
    evidence_message_ids AS "evidenceMessageIds",evidence_attachment_ids AS "evidenceAttachmentIds",false AS verified
    FROM loan.crm_field_sources WHERE workspace_id=${scope.workspaceId}::uuid
      AND ((entity_type='CONTACT' AND record_id=${identity.contactId}) OR (entity_type='LEAD' AND record_id=${identity.leadId}))
    ORDER BY entity_type,field_name`.execute(db);
  const recent = await messages(scope, identity, "recent", "-1", 8);
  const delta = await messages(
    scope,
    identity,
    "delta",
    summary?.throughPosition ?? "-1",
    201,
  );
  const { fingerprint: dependencyFingerprint } =
    await readLoanContextDependencies(scope, actor, identity);
  const sourceFingerprint = sha256(
    JSON.stringify({
      dependencyFingerprint,
      identity,
      core: {
        ...row,
        campaign: loanCampaignDependencies(row.campaign, identity.contactId),
      },
      summary,
      attachments,
      availableDocuments,
      crmFieldSources: provenance.rows,
      permissions: [...actor.grantedPermissions].sort(),
      permissionsVersion: actor.permissionsVersion,
      // Current control metadata is pinned in core even when its note is outside
      // the recent window. Ordinary notes are never transcript evidence.
      input,
      recent,
      delta,
    }),
  );
  return {
    identity,
    workspaceRevision: revision,
    sourceFingerprint,
    dependencyFingerprint,
    contact: row.contact,
    lead: row.lead,
    campaign: row.campaign,
    agent: row.agent,
    funnel: row.funnel,
    input,
    recentMessages: recent.reverse(),
    unsummarizedMessages: delta.slice(0, 200),
    historyOverflow: delta.length > 200,
    summary,
    topicMismatch: row.topic_mismatch,
    conversationControl: row.conversation_control,
    attachments,
    availableDocuments,
    crmFieldSources: provenance.rows,
  };
}

async function messages(
  scope: TenantScope,
  identity: LoanContextIdentity,
  mode: "input" | "recent" | "delta",
  after: string,
  limit: number,
): Promise<LoanContextMessage[]> {
  const condition =
    mode === "input"
      ? sql`m.position=${identity.admittedThroughPosition}::bigint`
      : sql`m.position<${identity.admittedThroughPosition}::bigint AND m.position>${after}::bigint`;
  const result = await sql<{
    payload: Omit<LoanContextMessage, "position" | "leadId" | "campaignId">;
    position: string;
    campaign_id: string | null;
    lead_id: string | null;
  }>`
    SELECT m.payload,m.position::text,coalesce(a.campaign_id,t.context_json->'identity'->>'campaignId',operational.campaign_id) AS campaign_id,
      coalesce(a.lead_id,t.context_json->'identity'->>'leadId',operational.lead_id) AS lead_id FROM loan.messages m
    LEFT JOIN loan.whatsapp_admissions a ON a.workspace_id=m.workspace_id AND a.inbound_message_id=m.id
    LEFT JOIN loan.response_outbox o ON o.workspace_id=m.workspace_id AND o.outbound_message_id=m.id AND o.status='SENT'
    LEFT JOIN loan.response_turns t ON t.workspace_id=o.workspace_id AND t.turn_id=o.turn_id
    LEFT JOIN loan.outbound_commands operational ON operational.workspace_id=m.workspace_id AND operational.outbound_message_id=m.id AND operational.status='SENT'
    WHERE m.workspace_id=${scope.workspaceId}::uuid AND m.contact_id=${identity.contactId} AND m.direction<>'note' AND ${condition}
    ORDER BY m.position ${mode === "recent" ? sql`DESC` : sql`ASC`} LIMIT ${limit}`.execute(
    tenantDatabase(scope),
  );
  return result.rows.map((row) => ({
    ...row.payload,
    position: row.position,
    campaignId: row.campaign_id,
    leadId: row.lead_id,
  }));
}

async function lockWorkspace(
  scope: TenantScope,
  exclusive = false,
): Promise<string> {
  const result = await sql<{
    revision: string;
  }>`SELECT revision::text FROM loan.workspaces
    WHERE workspace_id=${scope.workspaceId}::uuid ${exclusive ? sql`FOR UPDATE` : sql`FOR SHARE`}`.execute(
    tenantDatabase(scope),
  );
  if (!result.rows[0]) throw missing();
  return result.rows[0].revision;
}

function validateIdentity(
  actor: ActorContext,
  identity: LoanContextIdentity,
): void {
  validUuid(identity.admissionId);
  if (actor.workspaceId !== identity.workspaceId) throw stale();
  for (const value of [
    identity.bindingVersion,
    identity.admittedThroughPosition,
  ])
    validPosition(value);
  for (const value of [
    identity.contactId,
    identity.campaignId,
    identity.leadId,
    identity.agentId,
    identity.inboundMessageId,
  ]) {
    if (typeof value !== "string" || !value.length || value.length > 256)
      throw invalid();
  }
}
function validateSummary(input: SaveLoanContextSummary): void {
  validPosition(input.throughPosition);
  if (
    !input.contactId ||
    !Number.isSafeInteger(input.expectedVersion) ||
    input.expectedVersion < 0 ||
    input.expectedVersion >= 2147483647 ||
    !Array.isArray(input.segments) ||
    !input.segments.length ||
    input.segments.length > 32
  )
    throw invalid();
  for (const segment of input.segments as LoanConversationSummary["segments"]) {
    if (
      !["CONTACT", "LEAD"].includes(segment.scope) ||
      typeof segment.text !== "string" ||
      !segment.text.trim() ||
      segment.text.length > 8000 ||
      !Array.isArray(segment.evidenceMessageIds) ||
      !segment.evidenceMessageIds.length ||
      segment.evidenceMessageIds.length > 200 ||
      segment.evidenceMessageIds.some(
        (id: unknown) =>
          typeof id !== "string" || !id.length || id.length > 256,
      ) ||
      (segment.scope === "CONTACT"
        ? segment.campaignId !== null || segment.leadId !== null
        : !segment.campaignId || !segment.leadId)
    )
      throw invalid();
  }
  if (Buffer.byteLength(JSON.stringify(input.segments), "utf8") > 32768)
    throw invalid();
}
function validPosition(value: string): void {
  if (
    !/^(?:0|[1-9]\d{0,18})$/.test(value) ||
    BigInt(value) > 9223372036854775807n
  )
    throw invalid();
}
function validUuid(value: string): void {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  )
    throw invalid();
}
function requirePermission(actor: ActorContext, permission: string): void {
  if (!actor.grantedPermissions.includes(permission))
    throw applicationFailure({
      code: "FORBIDDEN",
      category: "AUTHORIZATION",
      retryable: false,
      safeMessage: "Permission denied",
    });
}
function requireOwner(actor: ActorContext): void {
  requirePermission(actor, "loan:write");
  requirePermission(actor, "knowledge:write");
  if (actor.membershipRole !== "OWNER")
    throw applicationFailure({
      code: "FORBIDDEN",
      category: "AUTHORIZATION",
      retryable: false,
      safeMessage: "Owner permission required",
    });
}
function stale(): Error {
  return conflict("LOAN_CONTEXT_STALE_SCOPE");
}
function sourceChanged(): Error {
  return applicationFailure({
    code: "LOAN_CONTEXT_SOURCE_CHANGED",
    category: "CONFLICT",
    retryable: true,
    safeMessage:
      "Context sources changed during processing; retry the saved message",
  });
}
function conflict(code: string): Error {
  return applicationFailure({
    code,
    category: "CONFLICT",
    retryable: false,
    safeMessage:
      "The context source or active campaign changed; rebuild from a current admission",
  });
}
function invalid(code = "LOAN_CONTEXT_INPUT_INVALID"): Error {
  return applicationFailure({
    code,
    category: "VALIDATION",
    retryable: false,
    safeMessage: "Invalid context input or evidence",
  });
}
function missing(): Error {
  return applicationFailure({
    code: "LOAN_CONTEXT_NOT_FOUND",
    category: "NOT_FOUND",
    retryable: false,
    safeMessage: "The requested context source was not found",
  });
}
