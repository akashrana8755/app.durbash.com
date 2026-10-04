import type { LoanTelemetrySink } from "../loan-observability/contracts.js";
import { noopLoanTelemetry } from "../loan-observability/telemetry.js";
import { Value } from "@sinclair/typebox/value";
import { sql } from "kysely";
import {
  LoanWorkspaceDataSchema,
  type LoanMessage,
  type LoanWorkspaceData,
} from "@durbash/contracts";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  canonicalJson,
  sha256,
  type ActorContext,
  type Clock,
  type IdGenerator,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";
import type {
  LoanContextPackage,
  LoanConversationSummary,
} from "../loan-context/types.js";
import type {
  LoanToolAction,
  LoanDocumentSendPlan,
  LoanToolExecutionResult,
  LoanToolResult,
  LoanTurnOutput,
  LoanCustomerDocumentRead,
} from "../loan-tools/contracts.js";
import { isCustomerDocumentRead } from "../loan-tools/contracts.js";
import {
  documentReadEvidenceIds,
  validatedCustomerDocumentReads,
} from "../loan-response/document-reads.js";
import { readLoanDocumentInScope } from "./postgres-loan-document-read-service.js";
import { validateLoanTurnOutput } from "../loan-tools/registry.js";
import { readLibraryDocumentForSend } from "./postgres-loan-library-service.js";
import {
  assertLoanContextDependencies,
  readLoanContextDependencies,
  type LoanContextProvenance,
} from "./postgres-loan-context-dependencies.js";

type Contact = LoanWorkspaceData["contacts"][number];
type Lead = LoanWorkspaceData["applications"][number];
type Task = LoanWorkspaceData["tasks"][number];
type Change = {
  entity:
    "CONTACT" | "LEAD" | "ATTACHMENT" | "SUMMARY" | "TASK" | "CONVERSATION";
  recordId: string;
  field: string;
  before: unknown;
  after: unknown;
};
interface State {
  contact: Contact;
  lead: Lead;
  campaign: LoanWorkspaceData["campaigns"][number];
  funnel: LoanWorkspaceData["funnels"][number];
  revision: string;
  summaryVersion: number | null;
  previousSummary: LoanConversationSummary | null;
  lastAiResumePosition: string | null;
}
interface Plan {
  contact: Contact;
  lead: Lead;
  changes: Map<string, Change[]>;
  classifications: {
    attachmentId: string;
    documentType: string;
    checklistItem: string | null;
  }[];
  summary: LoanConversationSummary | null;
  task: Task | null;
  note: LoanMessage | null;
  suppressReply: boolean;
  documentToSend: LoanDocumentSendPlan | null;
  documentReads: LoanCustomerDocumentRead[];
}
const COMMON_FIELDS = new Set([
  "purpose",
  "tenureMonths",
  "monthlyIncome",
  "existingEmi",
  "employmentMonths",
  "creditScore",
]);
const PRODUCT_FIELDS: Record<Lead["product"], readonly string[]> = {
  "Home loan": ["propertyLocation", "propertyValue", "downPayment"],
  "Personal loan": [],
  "Business loan": ["businessType", "yearsInBusiness", "annualTurnover"],
  "Vehicle loan": [
    "vehicleType",
    "vehiclePrice",
    "vehicleCondition",
    "downPayment",
  ],
  "Education loan": ["institution", "course", "studyCountry", "estimatedFees"],
  "Loan against property": [
    "propertyLocation",
    "propertyType",
    "propertyValue",
    "outstandingLoan",
  ],
};
const ORDER: Record<LoanToolAction["tool"], number> = {
  get_customer_document_fields: -2,
  search_customer_documents: -1,
  send_document: 9,
  update_contact_details: 0,
  update_lead_details: 1,
  classify_lead_document: 2,
  change_funnel_stage: 3,
  set_next_action: 4,
  save_conversation_summary: 5,
  handoff_to_advisor: 6,
  record_contact_opt_out: 7,
  close_lead: 8,
};

/** Executes each admitted tool round atomically; model output never supplies record identity. */
export class PostgresLoanToolService {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly verifyKnowledgeInScope?: (
      actor: ActorContext,
      context: LoanContextPackage,
      scope: TenantScope,
    ) => Promise<void>,
    private readonly telemetry: LoanTelemetrySink = noopLoanTelemetry,
  ) {}

  async execute(
    actor: ActorContext,
    context: LoanContextPackage,
    proposal: LoanTurnOutput,
    executionId: string,
    leaseToken: string,
    options?: { turnId: string; round: 2 },
  ): Promise<LoanToolExecutionResult> {
    return this.telemetry.run(
      {
        workspaceId: actor.workspaceId,
        traceId: actor.traceId,
        contactId: context.identity.contactId,
        campaignId: context.identity.campaignId,
        leadId: context.identity.leadId,
        turnId: options?.turnId ?? executionId,
      },
      "tools",
      () =>
        this.executeBatch(
          actor,
          context,
          proposal,
          executionId,
          leaseToken,
          options,
        ),
    );
  }

  private async executeBatch(
    actor: ActorContext,
    context: LoanContextPackage,
    proposal: LoanTurnOutput,
    executionId: string,
    leaseToken: string,
    options?: { turnId: string; round: 2 },
  ): Promise<LoanToolExecutionResult> {
    if (options && options.round !== 2)
      throw conflict("LOAN_TOOL_ROUND_INVALID", false);
    const round = options?.round ?? 1;
    const turnId = options?.turnId ?? executionId;
    const output = validateLoanTurnOutput(proposal);
    if (
      !actor.grantedPermissions.includes("loan:write") ||
      actor.workspaceId !== context.identity.workspaceId
    )
      throw forbidden();
    uuid(executionId);
    uuid(turnId);
    uuid(leaseToken);
    uuid(context.buildId);
    if (round === 2 && executionId === turnId)
      throw conflict("LOAN_TOOL_ROUND_INVALID", false);
    const requestHash = sha256({
      identity: context.identity,
      buildId: context.buildId,
      output,
      ...(round === 2 ? { round } : {}),
    });
    return this.unitOfWork.withActor(actor, async (scope) => {
      const db = tenantDatabase(scope);
      await requireCurrentPermission(scope, actor);
      const replay = await sql<{
        request_hash: string;
        result: LoanToolExecutionResult;
        execution_id: string;
      }>`SELECT execution_id,request_hash,result FROM loan.tool_executions
        WHERE workspace_id=${scope.workspaceId}::uuid AND admission_id=${context.identity.admissionId}::uuid AND round=${round}`.execute(
        db,
      );
      if (replay.rows[0]) {
        if (
          replay.rows[0].execution_id !== executionId ||
          replay.rows[0].request_hash !== requestHash
        )
          throw conflict("LOAN_TOOL_REPLAY_CONFLICT", false);
        return replay.rows[0].result;
      }
      const state = await readState(scope, actor, context);
      const lease = await sql<{
        context_json: unknown;
        model_output: unknown;
        tool_result: LoanToolExecutionResult | null;
        continuation_context: unknown;
        continuation_output: unknown;
        continuation_execution_id: string | null;
        status: string;
      }>`SELECT context_json,model_output,tool_result,continuation_context,continuation_output,continuation_execution_id,status
        FROM loan.response_turns WHERE workspace_id=${scope.workspaceId}::uuid
        AND turn_id=${turnId}::uuid AND admission_id=${context.identity.admissionId}::uuid
        AND processing_token=${leaseToken}::uuid AND lease_until>clock_timestamp()
        AND status IN('MODEL_READY','ACTIONS_DONE') FOR UPDATE`.execute(db);
      if (!lease.rows.length) throw conflict("LOAN_TOOL_LEASE_LOST", true);
      const turn = lease.rows[0]!;
      if (
        sha256(round === 2 ? turn.continuation_context : turn.context_json) !==
          sha256(context) ||
        sha256(round === 2 ? turn.continuation_output : turn.model_output) !==
          sha256(output) ||
        (round === 2 && turn.continuation_execution_id !== executionId)
      )
        throw conflict("LOAN_TOOL_PROPOSAL_MISMATCH", false);
      const priorAppliedTools = new Set<string>();
      const documentReadSources = new Map<string, string>();
      if (round === 2) {
        const previous = await sql<{
          execution_id: string;
          result: LoanToolExecutionResult;
        }>`SELECT execution_id,result FROM loan.tool_executions
          WHERE workspace_id=${scope.workspaceId}::uuid AND admission_id=${context.identity.admissionId}::uuid AND round=1`.execute(
          db,
        );
        const first = previous.rows[0];
        if (
          turn.status !== "ACTIONS_DONE" ||
          turn.tool_result === null ||
          !first ||
          first.execution_id !== turnId ||
          sha256(first.result) !== sha256(turn.tool_result)
        )
          throw conflict("LOAN_TOOL_PREVIOUS_ROUND_MISMATCH", false);
        for (const result of first.result.results)
          if (result.status === "APPLIED") priorAppliedTools.add(result.tool);
        const reads = validatedCustomerDocumentReads(
          context,
          validateLoanTurnOutput(turn.model_output),
          first.result,
        );
        const eligible = new Set(documentReadEvidenceIds(reads));
        for (const read of reads)
          for (const document of read.documents)
            if (eligible.has(document.attachmentId))
              documentReadSources.set(
                document.attachmentId,
                document.sourceSha256,
              );
      }
      await this.verifyKnowledgeInScope?.(actor, context, scope);
      const plan: Plan = {
        contact: structuredClone(state.contact),
        lead: structuredClone(state.lead),
        changes: new Map(),
        classifications: [],
        summary: null,
        task: null,
        note: null,
        suppressReply: false,
        documentToSend: null,
        documentReads: [],
      };
      const results: LoanToolResult[] = [];
      let rejection: string | null = null;
      try {
        if (
          context.disposition === "BLOCKED" ||
          (context.disposition === "NEEDS_CLARIFICATION" &&
            output.proposedActions.length)
        )
          reject("CONTEXT_NOT_ACTIONABLE");
        if (
          output.proposedActions.some((action) =>
            isCustomerDocumentRead(action.tool),
          ) &&
          (round === 2 ||
            output.proposedActions.some(
              (action) =>
                !isCustomerDocumentRead(action.tool) &&
                action.tool !== "save_conversation_summary",
            ))
        )
          reject("DOCUMENT_READ_REQUIRES_SEPARATE_ROUND");
        for (const action of [...output.proposedActions].sort(
          (a, b) => ORDER[a.tool] - ORDER[b.tool],
        )) {
          if (priorAppliedTools.has(action.tool))
            reject("TOOL_ALREADY_APPLIED");
          if (
            !context.llmRequest.availableTools.some(
              (tool) => tool.name === action.tool,
            )
          )
            reject("TOOL_NOT_AVAILABLE");
          const changes: Change[] = [];
          plan.changes.set(action.id, changes);
          await validateEvidence(
            scope,
            context,
            state,
            action,
            documentReadSources,
          );
          await this.planAction(scope, context, state, plan, action, changes);
        }
        if (
          !Value.Check(
            LoanWorkspaceDataSchema.properties.contacts.items,
            plan.contact,
          ) ||
          !Value.Check(
            LoanWorkspaceDataSchema.properties.applications.items,
            plan.lead,
          )
        )
          reject("CRM_VALIDATION_FAILED");
      } catch (error) {
        if (!(error instanceof ToolRejection)) throw error;
        rejection = error.code;
      }
      for (const action of output.proposedActions)
        results.push({
          actionId: action.id,
          tool: action.tool,
          status: rejection ? "REJECTED" : "APPLIED",
          code:
            rejection ??
            (action.tool === "send_document"
              ? "DOCUMENT_READY_FOR_DELIVERY"
              : "OK"),
          changedFields: rejection
            ? []
            : (plan.changes.get(action.id) ?? []).map(
                (change) => `${change.entity.toLowerCase()}.${change.field}`,
              ),
        });
      let revision = state.revision;
      if (!rejection) {
        const hasCrmChange =
          canonicalJson(plan.contact) !== canonicalJson(state.contact) ||
          canonicalJson(plan.lead) !== canonicalJson(state.lead) ||
          plan.task !== null ||
          plan.note !== null;
        if (canonicalJson(plan.contact) !== canonicalJson(state.contact))
          await sql`UPDATE loan.contacts SET payload=${JSON.stringify(plan.contact)}::jsonb WHERE workspace_id=${scope.workspaceId}::uuid AND id=${context.identity.contactId}`.execute(
            db,
          );
        if (canonicalJson(plan.lead) !== canonicalJson(state.lead))
          await sql`UPDATE loan.applications SET payload=${JSON.stringify(plan.lead)}::jsonb WHERE workspace_id=${scope.workspaceId}::uuid AND id=${context.identity.leadId}`.execute(
            db,
          );
        if (plan.task)
          await sql`INSERT INTO loan.tasks(workspace_id,id,position,payload)
          SELECT ${scope.workspaceId}::uuid,${plan.task.id},coalesce(max(position),-1)+1,${JSON.stringify(plan.task)}::jsonb FROM loan.tasks WHERE workspace_id=${scope.workspaceId}::uuid
          ON CONFLICT(workspace_id,id) DO UPDATE SET payload=excluded.payload`.execute(
            db,
          );
        if (plan.note)
          await sql`INSERT INTO loan.messages(workspace_id,id,payload,occurred_at)
          VALUES (${scope.workspaceId}::uuid,${plan.note.id},${JSON.stringify(plan.note)}::jsonb,${plan.note.at}::timestamptz)`.execute(
            db,
          );
        for (const item of plan.classifications)
          await sql`UPDATE loan.lead_attachments SET document_type=${item.documentType},checklist_name=${item.checklistItem}
          WHERE workspace_id=${scope.workspaceId}::uuid AND attachment_id=${item.attachmentId}::uuid`.execute(
            db,
          );
        if (plan.summary)
          await sql`INSERT INTO loan.context_summaries(workspace_id,contact_id,version,through_position,segments,created_by_principal_id,created_at)
          VALUES(${scope.workspaceId}::uuid,${context.identity.contactId},${plan.summary.version},${plan.summary.throughPosition}::bigint,
            ${JSON.stringify(plan.summary.segments)}::jsonb,${actor.principalId}::uuid,${this.clock.now()})`.execute(
            db,
          );
        if (hasCrmChange) {
          const updated = await sql<{
            revision: string;
          }>`UPDATE loan.workspaces SET revision=revision+1,updated_at=${this.clock.now()},updated_by_principal_id=${actor.principalId}::uuid
            WHERE workspace_id=${scope.workspaceId}::uuid RETURNING revision::text`.execute(
            db,
          );
          revision = updated.rows[0]!.revision;
        }
      }
      const provenanceUpdates: LoanContextProvenance[] = [];
      if (!rejection)
        for (const action of output.proposedActions)
          if (
            action.tool === "update_contact_details" ||
            action.tool === "update_lead_details"
          )
            for (const change of plan.changes.get(action.id) ?? [])
              provenanceUpdates.push({
                entity_type: change.entity,
                record_id: change.recordId,
                field_name: change.field,
                source: action.evidenceAttachmentIds.length
                  ? "DOCUMENT_EXTRACTION"
                  : "CUSTOMER_MESSAGE",
                evidence_message_ids: action.evidenceMessageIds,
                evidence_attachment_ids: action.evidenceAttachmentIds,
              });
      const { fingerprint: dependencyFingerprint } =
        await readLoanContextDependencies(scope, actor, context.identity, {
          provenanceUpdates,
        });
      const result: LoanToolExecutionResult = {
        results,
        dependencyFingerprint,
        workspaceRevision: revision,
        summaryVersion:
          !rejection && plan.summary
            ? plan.summary.version
            : state.summaryVersion,
        suppressReply: rejection !== null || plan.suppressReply,
        ...(!rejection && plan.note ? { handoffMessageId: plan.note.id } : {}),
        ...(!rejection && !plan.suppressReply && plan.documentToSend
          ? { documentToSend: plan.documentToSend }
          : {}),
        ...(!rejection && plan.documentReads.length
          ? { documentReads: plan.documentReads }
          : {}),
      };
      await sql`INSERT INTO loan.tool_executions(workspace_id,execution_id,admission_id,context_build_id,request_hash,result,executed_by_principal_id,created_at,round)
        VALUES(${scope.workspaceId}::uuid,${executionId}::uuid,${context.identity.admissionId}::uuid,${context.buildId}::uuid,${requestHash},${JSON.stringify(result)}::jsonb,${actor.principalId}::uuid,${this.clock.now()},${round})`.execute(
        db,
      );
      for (const action of output.proposedActions) {
        const changes = rejection ? [] : (plan.changes.get(action.id) ?? []);
        await sql`INSERT INTO loan.tool_audit(workspace_id,execution_id,action_id,tool_name,status,code,evidence,changes,created_at)
          VALUES(${scope.workspaceId}::uuid,${executionId}::uuid,${action.id},${action.tool},${rejection ? "REJECTED" : "APPLIED"},${rejection ?? "OK"},
            ${JSON.stringify({ messageIds: action.evidenceMessageIds, attachmentIds: action.evidenceAttachmentIds })}::jsonb,${JSON.stringify(changes)}::jsonb,${this.clock.now()})`.execute(
          db,
        );
        if (
          action.tool === "update_contact_details" ||
          action.tool === "update_lead_details"
        ) {
          for (const change of changes)
            await sql`INSERT INTO loan.crm_field_sources(workspace_id,entity_type,record_id,field_name,source,evidence_message_ids,evidence_attachment_ids,execution_id)
            VALUES(${scope.workspaceId}::uuid,${change.entity},${change.recordId},${change.field},${action.evidenceAttachmentIds.length ? "DOCUMENT_EXTRACTION" : "CUSTOMER_MESSAGE"},
              ${JSON.stringify(action.evidenceMessageIds)}::jsonb,${JSON.stringify(action.evidenceAttachmentIds)}::jsonb,${executionId}::uuid)
            ON CONFLICT(workspace_id,entity_type,record_id,field_name) DO UPDATE SET source=excluded.source,evidence_message_ids=excluded.evidence_message_ids,
              evidence_attachment_ids=excluded.evidence_attachment_ids,execution_id=excluded.execution_id,updated_at=clock_timestamp()`.execute(
              db,
            );
        }
      }
      return result;
    });
  }

  private async planAction(
    scope: TenantScope,
    context: LoanContextPackage,
    state: State,
    plan: Plan,
    action: LoanToolAction,
    changes: Change[],
  ): Promise<void> {
    const identity = context.identity;
    const change = (
      entity: Change["entity"],
      recordId: string,
      field: string,
      before: unknown,
      after: unknown,
    ) => {
      if (canonicalJson(before ?? null) !== canonicalJson(after ?? null))
        changes.push({
          entity,
          recordId,
          field,
          before: before ?? null,
          after: after ?? null,
        });
    };
    switch (action.tool) {
      case "get_customer_document_fields":
      case "search_customer_documents":
        if (!action.evidenceMessageIds.includes(identity.inboundMessageId))
          reject("CURRENT_CUSTOMER_REQUEST_REQUIRED");
        plan.documentReads.push(
          await readLoanDocumentInScope(scope, context, action),
        );
        break;
      case "send_document": {
        if (plan.suppressReply)
          reject("DOCUMENT_CONFLICTS_WITH_TERMINAL_ACTION");
        if (
          !action.evidenceMessageIds.includes(identity.inboundMessageId) ||
          action.evidenceAttachmentIds.length
        )
          reject("CURRENT_CUSTOMER_REQUEST_REQUIRED");
        if (
          !context.trace.availableDocumentIds?.includes(
            action.arguments.libraryDocumentId,
          )
        )
          reject("DOCUMENT_NOT_AVAILABLE");
        try {
          const { document } = await readLibraryDocumentForSend(scope, {
            libraryDocumentId: action.arguments.libraryDocumentId,
            campaignId: identity.campaignId,
            ai: true,
          });
          plan.documentToSend = {
            libraryDocumentId: document.id,
            fileName: document.fileName,
            mimeType: document.mimeType,
            byteSize: document.byteSize,
            sha256: document.sha256,
            caption: action.arguments.caption,
          };
        } catch {
          reject("DOCUMENT_NOT_AVAILABLE");
        }
        break;
      }
      case "update_contact_details":
        for (const [field, value] of Object.entries(action.arguments.fields)) {
          rejectConflictingDocumentValue(
            action,
            plan.contact[field as keyof Contact],
            value,
          );
          change(
            "CONTACT",
            identity.contactId,
            field,
            plan.contact[field as keyof Contact],
            value,
          );
          Object.assign(plan.contact, { [field]: value });
        }
        break;
      case "update_lead_details":
        for (const [field, value] of Object.entries(action.arguments.fields)) {
          if (field === "amount") {
            rejectConflictingDocumentValue(action, plan.lead.amount, value);
            change("LEAD", identity.leadId, "amount", plan.lead.amount, value);
            plan.lead.amount = value as number;
          } else {
            if (
              !COMMON_FIELDS.has(field) &&
              !PRODUCT_FIELDS[plan.lead.product].includes(field)
            )
              reject("FIELD_NOT_APPLICABLE_TO_PRODUCT");
            const before = (
              plan.lead.details as Record<string, unknown> | undefined
            )?.[field];
            rejectConflictingDocumentValue(action, before, value);
            change("LEAD", identity.leadId, `details.${field}`, before, value);
            plan.lead.details = { ...plan.lead.details, [field]: value };
          }
        }
        break;
      case "classify_lead_document": {
        const item = action.arguments;
        if (!action.evidenceAttachmentIds.includes(item.attachmentId))
          reject("DOCUMENT_EVIDENCE_REQUIRED");
        const rows = await sql<{
          document_type: string | null;
          checklist_name: string | null;
        }>`SELECT document_type,checklist_name FROM loan.lead_attachments
          WHERE workspace_id=${scope.workspaceId}::uuid AND attachment_id=${item.attachmentId}::uuid AND lead_id=${identity.leadId}
            AND contact_id=${identity.contactId} AND campaign_id=${identity.campaignId} AND status='READY' FOR UPDATE`.execute(
          tenantDatabase(scope),
        );
        const row = rows.rows[0];
        if (!row) reject("DOCUMENT_NOT_READY");
        if (item.checklistItem !== null) {
          const candidates = plan.lead.documents.filter(
            (doc) => doc.name === item.checklistItem,
          );
          if (candidates.length !== 1)
            reject("DOCUMENT_CHECKLIST_ITEM_UNKNOWN");
          const doc = candidates[0]!;
          change(
            "LEAD",
            identity.leadId,
            `documents.${doc.name}.received`,
            doc.received,
            true,
          );
          doc.received = true;
        }
        plan.classifications.push(item);
        change(
          "ATTACHMENT",
          item.attachmentId,
          "documentType",
          row.document_type,
          item.documentType,
        );
        change(
          "ATTACHMENT",
          item.attachmentId,
          "checklistItem",
          row.checklist_name,
          item.checklistItem,
        );
        break;
      }
      case "change_funnel_stage": {
        const stage = action.arguments.stage;
        const stages = state.funnel.stages;
        const before = stages.indexOf(plan.lead.stage),
          after = stages.indexOf(stage);
        if (before < 0 || after < 0 || after < before || after > before + 1)
          reject("FUNNEL_TRANSITION_NOT_ALLOWED");
        if (stage === "Application submitted" || stage === "Under review") {
          if (
            plan.lead.amount <= 0 ||
            !plan.contact.name.trim() ||
            plan.lead.documents.length === 0 ||
            plan.lead.documents.some(
              (doc) => !doc.received || doc.verified !== true,
            )
          )
            reject("FUNNEL_REQUIREMENTS_UNMET");
        }
        change("LEAD", identity.leadId, "stage", plan.lead.stage, stage);
        if (plan.lead.stage !== stage) {
          plan.lead.stage = stage;
          plan.lead.stageEnteredAt = this.clock.now().toISOString();
        }
        break;
      }
      case "set_next_action": {
        const { description, dueAt } = action.arguments;
        if (dueAt !== null) {
          const due = Date.parse(dueAt),
            now = this.clock.now().getTime();
          if (!Number.isFinite(due) || due <= now || due > now + 366 * 86400000)
            reject("CALLBACK_TIME_INVALID");
          // Audit provenance distinguishes tool callbacks from operator tasks.
          // The server selects the current pending callback; the model cannot.
          const pending = await sql<{
            payload: Task;
          }>`SELECT task.payload FROM loan.tasks task
            JOIN loan.tool_audit audit ON audit.workspace_id=task.workspace_id
              AND audit.tool_name='set_next_action' AND audit.status='APPLIED'
              AND EXISTS(SELECT 1 FROM jsonb_array_elements(audit.changes) AS change
                WHERE change->>'entity'='TASK' AND change->>'recordId'=task.id)
            JOIN loan.tool_executions execution ON execution.workspace_id=audit.workspace_id AND execution.execution_id=audit.execution_id
            JOIN loan.whatsapp_admissions admission ON admission.workspace_id=execution.workspace_id AND admission.admission_id=execution.admission_id
            WHERE task.workspace_id=${scope.workspaceId}::uuid AND task.contact_id=${identity.contactId} AND task.application_id=${identity.leadId}
              AND task.payload->>'completed'='false' AND task.payload->>'kind'='Follow-up'
              AND admission.contact_id=${identity.contactId} AND admission.lead_id=${identity.leadId} AND admission.campaign_id=${identity.campaignId}
            ORDER BY audit.created_at DESC,task.position DESC,audit.execution_id DESC LIMIT 1 FOR UPDATE OF task`.execute(
            tenantDatabase(scope),
          );
          const previousTask = pending.rows[0]?.payload;
          plan.task = {
            id: previousTask?.id ?? this.ids.next(),
            contactId: identity.contactId,
            applicationId: identity.leadId,
            title: description,
            kind: "Follow-up",
            due: new Date(due).toISOString(),
            completed: false,
          };
          change("TASK", plan.task.id, "task", previousTask ?? null, plan.task);
        }
        change(
          "LEAD",
          identity.leadId,
          "details.nextAction",
          plan.lead.details?.nextAction,
          description,
        );
        plan.lead.details = { ...plan.lead.details, nextAction: description };
        break;
      }
      case "save_conversation_summary": {
        if (
          action.arguments.throughPosition !==
            identity.admittedThroughPosition ||
          !context.trace.summaryCoverageComplete
        )
          reject("SUMMARY_COVERAGE_INVALID");
        const segments = action.arguments.segments.map((segment) => ({
          ...segment,
          campaignId: segment.scope === "LEAD" ? identity.campaignId : null,
          leadId: segment.scope === "LEAD" ? identity.leadId : null,
        }));
        for (const segment of segments) {
          if (
            segment.evidenceMessageIds.some(
              (id) => !action.evidenceMessageIds.includes(id),
            )
          )
            reject("SUMMARY_EVIDENCE_INVALID");
          if (segment.scope === "LEAD") {
            const other = await sql`SELECT 1 FROM loan.messages m
                LEFT JOIN loan.whatsapp_admissions a ON a.workspace_id=m.workspace_id AND a.inbound_message_id=m.id
                LEFT JOIN loan.response_outbox o ON o.workspace_id=m.workspace_id AND o.outbound_message_id=m.id AND o.status='SENT'
                LEFT JOIN loan.response_turns t ON t.workspace_id=o.workspace_id AND t.turn_id=o.turn_id
              WHERE m.workspace_id=${scope.workspaceId}::uuid AND m.id=ANY(${[...segment.evidenceMessageIds]}::text[])
              AND (coalesce(a.lead_id,t.context_json->'identity'->>'leadId')<>${identity.leadId}
                OR coalesce(a.campaign_id,t.context_json->'identity'->>'campaignId')<>${identity.campaignId}) LIMIT 1`.execute(
              tenantDatabase(scope),
            );
            if (other.rows.length) reject("SUMMARY_EVIDENCE_WRONG_LEAD");
          }
        }
        if (Buffer.byteLength(JSON.stringify(segments), "utf8") > 32768)
          reject("SUMMARY_TOO_LARGE");
        plan.summary = {
          version: (state.summaryVersion ?? 0) + 1,
          throughPosition: identity.admittedThroughPosition,
          segments,
        };
        change(
          "SUMMARY",
          identity.contactId,
          "summaryVersion",
          state.summaryVersion,
          plan.summary.version,
        );
        break;
      }
      case "handoff_to_advisor":
        change(
          "CONTACT",
          identity.contactId,
          "owner",
          plan.contact.owner,
          state.campaign.owner.trim() || "Advisor",
        );
        plan.contact.owner = state.campaign.owner.trim() || "Advisor";
        plan.note = {
          id: this.ids.next(),
          contactId: identity.contactId,
          direction: "note",
          sender: "System",
          text: `Conversation assigned to advisor ${plan.contact.owner}. ${action.arguments.reason}`,
          at: this.clock.now().toISOString(),
        };
        change(
          "CONVERSATION",
          identity.contactId,
          "humanTakeover",
          false,
          true,
        );
        plan.suppressReply = true;
        break;
      case "record_contact_opt_out":
        change(
          "CONTACT",
          identity.contactId,
          "consent",
          plan.contact.consent,
          "Opted out",
        );
        plan.contact.consent = "Opted out";
        plan.suppressReply = true;
        break;
      case "close_lead": {
        const previous = plan.lead.stage,
          at = this.clock.now().toISOString();
        if (!state.funnel.stages.includes("Closed"))
          reject("FUNNEL_TRANSITION_NOT_ALLOWED");
        const closure = {
          ...action.arguments,
          closedAt: at,
          previousStage: previous,
        };
        change("LEAD", identity.leadId, "closure", plan.lead.closure, closure);
        change("LEAD", identity.leadId, "stage", previous, "Closed");
        plan.lead.closure = closure;
        plan.lead.stage = "Closed";
        plan.lead.stageEnteredAt = at;
        plan.lead.lifecycleHistory = [
          ...(plan.lead.lifecycleHistory ?? []),
          {
            type: "closed",
            at,
            reason: closure.reason,
            outcome: closure.outcome,
            stage: previous,
          },
        ];
        plan.suppressReply = true;
        break;
      }
    }
  }
}

async function readState(
  scope: TenantScope,
  actor: ActorContext,
  context: LoanContextPackage,
): Promise<State> {
  const db = tenantDatabase(scope),
    id = context.identity;
  const workspace = await sql<{
    revision: string;
  }>`SELECT revision::text FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR UPDATE`.execute(
    db,
  );
  const currentWorkspace = workspace.rows[0];
  if (!currentWorkspace) throw conflict("LOAN_CONTEXT_STALE_SCOPE", false);
  if (
    !context.sources.dependencyFingerprint &&
    currentWorkspace.revision !== context.sources.workspaceRevision
  ) {
    // Previously persisted turns keep their stricter legacy fence.
    throw conflict("LOAN_CONTEXT_SOURCE_CHANGED", true);
  }
  const build = await sql<{
    sources: unknown;
    trace: unknown;
    disposition: string;
  }>`SELECT sources,trace,disposition FROM loan.context_builds
    WHERE workspace_id=${scope.workspaceId}::uuid AND build_id=${context.buildId}::uuid AND admission_id=${id.admissionId}::uuid`.execute(
    db,
  );
  if (
    !build.rows[0] ||
    sha256(build.rows[0].sources) !== sha256(context.sources) ||
    sha256(build.rows[0].trace) !== sha256(context.trace) ||
    build.rows[0].disposition !== context.disposition
  )
    throw conflict("LOAN_TOOL_CONTEXT_INVALID", false);
  const active =
    await sql`SELECT b.contact_id FROM loan.whatsapp_bindings b JOIN loan.whatsapp_admissions a
    ON a.workspace_id=b.workspace_id AND a.admission_id=${id.admissionId}::uuid
    AND a.contact_id=b.contact_id AND a.campaign_id=b.campaign_id AND a.lead_id=b.lead_id AND a.agent_id=b.agent_id AND a.binding_version=b.binding_version
    WHERE b.workspace_id=${scope.workspaceId}::uuid AND b.contact_id=${id.contactId} AND b.active
      AND b.campaign_id=${id.campaignId} AND b.lead_id=${id.leadId} AND b.agent_id=${id.agentId} AND b.binding_version=${id.bindingVersion}::bigint
      AND a.inbound_message_id=${id.inboundMessageId} AND a.admitted_through_position=${id.admittedThroughPosition}::bigint AND a.status<>'SUPPRESSED'
    FOR UPDATE OF b`.execute(db);
  if (!active.rows.length) throw conflict("LOAN_CONTEXT_STALE_SCOPE", false);
  const core = await sql<{
    contact: Contact;
    lead: Lead;
    campaign: State["campaign"];
    funnel: State["funnel"];
    active: boolean;
    human: boolean;
    lastAiResumePosition: string | null;
  }>`
    SELECT c.payload AS contact,l.payload AS lead,p.payload AS campaign,f.payload AS funnel,(a.payload->>'active')::boolean AS active,
      coalesce((SELECT (payload->>'text') LIKE '%advisor%' FROM loan.messages WHERE workspace_id=c.workspace_id AND contact_id=c.id AND is_handoff ORDER BY position DESC LIMIT 1),false) AS human,
      (SELECT position::text FROM loan.messages WHERE workspace_id=c.workspace_id AND contact_id=c.id AND is_handoff
        AND (payload->>'text') NOT LIKE '%advisor%' ORDER BY position DESC LIMIT 1) AS "lastAiResumePosition"
    FROM loan.contacts c JOIN loan.applications l ON l.workspace_id=c.workspace_id AND l.id=${id.leadId} AND l.contact_id=c.id
    JOIN loan.campaigns p ON p.workspace_id=c.workspace_id AND p.id=${id.campaignId}
    JOIN loan.agents a ON a.workspace_id=p.workspace_id AND a.id=p.agent_id AND a.id=${id.agentId}
    JOIN loan.funnels f ON f.workspace_id=p.workspace_id AND f.id=p.funnel_id
    WHERE c.workspace_id=${scope.workspaceId}::uuid AND c.id=${id.contactId}`.execute(
    db,
  );
  const row = core.rows[0];
  if (
    !row ||
    row.human ||
    !row.active ||
    row.contact.consent !== "Opted in" ||
    row.campaign.status !== "Active" ||
    row.lead.closure ||
    ["Closed", "Disbursed"].includes(row.lead.stage) ||
    row.lead.product !== row.campaign.product
  )
    throw conflict("LOAN_CONTEXT_STALE_SCOPE", false);
  const matching = row.campaign.leads.filter(
    (lead) => lead.contactId === id.contactId,
  );
  if (matching.length !== 1 || matching[0]?.applicationId !== id.leadId)
    throw conflict("LOAN_CONTEXT_STALE_SCOPE", false);
  const summary = await sql<{
    version: number;
    throughPosition: string;
    segments: LoanConversationSummary["segments"];
  }>`SELECT version,through_position::text AS "throughPosition",segments
    FROM loan.context_summaries WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${id.contactId} ORDER BY version DESC LIMIT 1`.execute(
    db,
  );
  const previousSummary = summary.rows[0] ?? null;
  if ((previousSummary?.version ?? null) !== context.sources.summaryVersion)
    throw conflict("LOAN_CONTEXT_SOURCE_CHANGED", true);
  if (context.sources.dependencyFingerprint)
    await assertLoanContextDependencies(
      scope,
      actor,
      id,
      context.sources.dependencyFingerprint,
    );
  return {
    ...row,
    revision: currentWorkspace.revision,
    summaryVersion: previousSummary?.version ?? null,
    previousSummary,
  };
}

function rejectConflictingDocumentValue(
  action: LoanToolAction,
  before: unknown,
  after: unknown,
): void {
  if (
    action.evidenceAttachmentIds.length > 0 &&
    before !== undefined &&
    before !== null &&
    before !== "" &&
    canonicalJson(before) !== canonicalJson(after)
  )
    reject("DOCUMENT_VALUE_CONFLICT");
}

async function validateEvidence(
  scope: TenantScope,
  context: LoanContextPackage,
  state: State,
  action: LoanToolAction,
  documentReadSources: ReadonlyMap<string, string>,
): Promise<void> {
  const id = context.identity,
    db = tenantDatabase(scope);
  if (!action.evidenceMessageIds.length && !action.evidenceAttachmentIds.length)
    reject("EVIDENCE_REQUIRED");
  const available = new Set(context.trace.includedMessageIds);
  if (action.tool === "save_conversation_summary")
    for (const segment of state.previousSummary?.segments ?? []) {
      if (
        segment.scope === "CONTACT" ||
        (segment.leadId === id.leadId && segment.campaignId === id.campaignId)
      )
        for (const reference of segment.evidenceMessageIds)
          available.add(reference);
    }
  if (action.evidenceMessageIds.some((reference) => !available.has(reference)))
    reject("EVIDENCE_NOT_IN_CONTEXT");
  const messages = await sql<{
    id: string;
    direction: string;
    position: string;
    lead_id: string | null;
    campaign_id: string | null;
  }>`SELECT m.id,m.direction,m.position::text,coalesce(a.lead_id,t.context_json->'identity'->>'leadId') AS lead_id,
      coalesce(a.campaign_id,t.context_json->'identity'->>'campaignId') AS campaign_id FROM loan.messages m
    LEFT JOIN loan.whatsapp_admissions a ON a.workspace_id=m.workspace_id AND a.inbound_message_id=m.id
    LEFT JOIN loan.response_outbox o ON o.workspace_id=m.workspace_id AND o.outbound_message_id=m.id AND o.status='SENT'
    LEFT JOIN loan.response_turns t ON t.workspace_id=o.workspace_id AND t.turn_id=o.turn_id
    WHERE m.workspace_id=${scope.workspaceId}::uuid AND m.contact_id=${id.contactId} AND m.id=ANY(${[...action.evidenceMessageIds]}::text[])
      AND m.position<=${id.admittedThroughPosition}::bigint AND m.direction<>'note'`.execute(
    db,
  );
  if (messages.rows.length !== action.evidenceMessageIds.length)
    reject("EVIDENCE_INVALID");
  if (action.tool === "handoff_to_advisor") {
    const customerMessages = messages.rows.filter(
      (message) => message.direction === "inbound",
    );
    const lastResume = state.lastAiResumePosition;
    if (!customerMessages.length) reject("CUSTOMER_EVIDENCE_REQUIRED");
    if (
      lastResume !== null &&
      customerMessages.some(
        (message) => BigInt(message.position) <= BigInt(lastResume),
      )
    )
      reject("HANDOFF_EVIDENCE_BEFORE_AI_RESUME");
  }
  if (
    ![
      "update_contact_details",
      "record_contact_opt_out",
      "save_conversation_summary",
    ].includes(action.tool) &&
    messages.rows.some(
      (message) =>
        message.lead_id !== null &&
        (message.lead_id !== id.leadId ||
          message.campaign_id !== id.campaignId),
    )
  )
    reject("EVIDENCE_WRONG_LEAD");
  for (const attachmentId of action.evidenceAttachmentIds) uuid(attachmentId);
  if (
    action.evidenceAttachmentIds.some(
      (reference) =>
        !(context.trace.attachmentEvidenceIds ?? []).includes(reference),
    )
  )
    reject("DOCUMENT_EVIDENCE_NOT_IN_CONTEXT");
  const attachments = await sql<{
    attachment_id: string;
    extraction_status: string;
    sha256: string | null;
  }>`SELECT d.attachment_id,d.extraction_status,d.sha256 FROM loan.lead_attachments d JOIN loan.messages m
    ON m.workspace_id=d.workspace_id AND m.id=d.inbound_message_id
    WHERE d.workspace_id=${scope.workspaceId}::uuid AND d.attachment_id=ANY(${[...action.evidenceAttachmentIds]}::uuid[])
      AND d.contact_id=${id.contactId} AND d.lead_id=${id.leadId} AND d.campaign_id=${id.campaignId} AND d.status='READY'
      AND m.position<=${id.admittedThroughPosition}::bigint`.execute(db);
  if (attachments.rows.length !== action.evidenceAttachmentIds.length)
    reject("DOCUMENT_EVIDENCE_INVALID");
  if (
    attachments.rows.some(
      (file) =>
        documentReadSources.has(file.attachment_id) &&
        documentReadSources.get(file.attachment_id) !== file.sha256,
    )
  )
    reject("DOCUMENT_EVIDENCE_INVALID");
  if (
    ["update_contact_details", "update_lead_details"].includes(action.tool) &&
    action.evidenceAttachmentIds.length &&
    attachments.rows.some((file) => file.extraction_status !== "SUCCEEDED")
  )
    reject("DOCUMENT_EXTRACTION_REQUIRED");
  if (
    ["update_contact_details", "update_lead_details"].includes(action.tool) &&
    action.evidenceAttachmentIds.some(
      (id) =>
        !(context.trace.crmAttachmentEvidenceIds ?? []).includes(id) &&
        !documentReadSources.has(id),
    )
  )
    reject("DOCUMENT_EVIDENCE_NOT_IN_CONTEXT");
  if (
    action.tool !== "save_conversation_summary" &&
    !messages.rows.some((message) => message.direction === "inbound") &&
    !attachments.rows.length
  )
    reject("CUSTOMER_EVIDENCE_REQUIRED");
}

async function requireCurrentPermission(
  scope: TenantScope,
  actor: ActorContext,
): Promise<void> {
  const required = [
    ...new Set([...actor.grantedPermissions, "loan:read", "loan:write"]),
  ];
  const rows = await sql<{
    allowed: boolean;
  }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},${actor.principalType},${required}::text[]) AS allowed`.execute(
    tenantDatabase(scope),
  );
  if (!rows.rows[0]?.allowed) throw forbidden();
}
class ToolRejection extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
function reject(code: string): never {
  throw new ToolRejection(code);
}
function uuid(value: string): void {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  )
    throw applicationFailure({
      code: "LOAN_TOOL_INPUT_INVALID",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "Invalid tool execution identity",
    });
}
function forbidden(): Error {
  return applicationFailure({
    code: "LOAN_TOOL_PERMISSION_DENIED",
    category: "AUTHORIZATION",
    retryable: false,
    safeMessage: "Loan write permission is required",
  });
}
function conflict(code: string, retryable: boolean): Error {
  return applicationFailure({
    code,
    category: "CONFLICT",
    retryable,
    safeMessage: "The saved turn or its sources changed before tool execution",
  });
}
