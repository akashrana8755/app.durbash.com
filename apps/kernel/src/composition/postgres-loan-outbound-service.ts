import type { LoanTelemetrySink } from "../loan-observability/contracts.js";
import { noopLoanTelemetry } from "../loan-observability/telemetry.js";
import {
  assertStaffLead,
  lockStaffAccess,
  auditStaffAction,
  isStaffAdvisor,
  staffForbidden,
} from "../loan-staff/access-policy.js";
import { createHash, randomUUID } from "node:crypto";
import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  resolveLoanTemplateValues,
  renderLoanTemplateText,
  validateLoanTemplateDelivery,
  type LoanWorkspaceData,
} from "@durbash/contracts";
import {
  applicationFailure,
  principalId,
  type ActorContext,
  type Clock,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";
import {
  canonicalWhatsappPhone,
  boundedWhatsappText,
} from "../loan-whatsapp/webhook.js";
import type { LoanResponseSender } from "../loan-response/contracts.js";
import {
  loanFollowUpConfigHash,
  type LaunchLoanCampaign,
  type LoanCampaignLaunchResult,
  type LoanOutboundResult,
  type ReconcileLoanOutbound,
  type SendAdvisorMessage,
  type SendLoanFollowUp,
} from "../loan-outbound/contracts.js";
import type { PostgresLoanWhatsappService } from "./postgres-loan-whatsapp-service.js";
import { validAgentGraph } from "../loan-context/builder.js";
import type {
  LoanLibrarySendService,
  LibraryFile,
} from "../loan-library/contracts.js";

type Campaign = LoanWorkspaceData["campaigns"][number];
type Target = {
  contactId: string;
  leadId: string;
  expectedBindingVersion: string;
  stage?: string;
  stageEnteredAt?: string;
};
type LaunchRow = {
  command_id: string;
  campaign_id: string;
  template_id: string;
  targets: Target[];
  principal_id: string;
};
type LaunchJobRow = LaunchRow & {
  state: LoanCampaignLaunchResult["status"];
  results: LoanOutboundResult[];
  requested_permissions_version: string;
  lease_token: string;
};
type Command = {
  commandId: string;
  contactId: string;
  leadId: string;
  campaignId: string;
  bindingVersion: string;
  kind: "LAUNCH" | "ADVISOR" | "FOLLOW_UP";
  templateId?: string;
  text?: string;
  libraryDocumentId?: string;
  document?: {
    libraryDocumentId: string;
    fileName: string;
    mimeType: string;
    byteSize: number;
    sha256: string;
  };
  followUp?: SendLoanFollowUp;
  launch?: {
    commandId: string;
    principalId: string;
    permissionsVersion: string;
    stage?: string;
    stageEnteredAt?: string;
  };
};
type Row = {
  command_id: string;
  contact_id: string;
  campaign_id: string;
  lead_id: string;
  binding_version: string;
  request_json: Command;
  kind: Command["kind"];
  account_id: string;
  recipient: string;
  reply_text: string;
  template_id: string | null;
  outbound_message_id: string;
  status: LoanOutboundResult["status"];
  provider_message_id: string | null;
  processing_token: string;
  reason: string | null;
  created_at: Date;
  sent_at: Date | null;
  send_started_at: Date | null;
};
type State = {
  contact: LoanWorkspaceData["contacts"][number];
  campaign: Campaign;
  lead: LoanWorkspaceData["applications"][number];
  agent: LoanWorkspaceData["agents"][number];
  funnel: LoanWorkspaceData["funnels"][number];
  active: boolean;
  binding_version: string;
  binding_campaign_id: string;
  binding_lead_id: string;
  human: boolean;
  latest_inbound_position: string;
  latest_inbound_at: Date | null;
  outbound_count: number;
};

/** Provider attempts
 * have a committed intent; timeout/commit loss remains UNKNOWN until owner review. */
export class PostgresLoanOutboundService {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly whatsapp: PostgresLoanWhatsappService,
    private readonly sender: LoanResponseSender,
    private readonly accountId: string,
    private readonly clock: Clock = { now: () => new Date() },
    private readonly library?: LoanLibrarySendService,
    private readonly routing?: {
      accountForCampaign(
        scope: TenantScope,
        campaignId: string,
      ): Promise<string>;
    },
    private readonly telemetry: LoanTelemetrySink = noopLoanTelemetry,
  ) {}

  async launch(
    actor: ActorContext,
    input: LaunchLoanCampaign,
  ): Promise<LoanCampaignLaunchResult> {
    if (isStaffAdvisor(actor)) throw staffForbidden();
    uuid(input.commandId);
    identifier(input.campaignId);
    return this.unitOfWork.withActor(actor, async (scope) => {
      const db = tenantDatabase(scope);
      await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR UPDATE`.execute(
        db,
      );
      await assertActor(scope, actor);
      const saved =
        await sql<LaunchRow>`SELECT * FROM loan.outbound_launches WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${input.commandId}::uuid`.execute(
          db,
        );
      if (saved.rows[0]) {
        if (
          saved.rows[0].campaign_id !== input.campaignId ||
          (input.templateId !== undefined &&
            saved.rows[0].template_id !== input.templateId)
        )
          throw failure("COMMAND_CONFLICT");
        return readLaunchResult(scope, saved.rows[0]);
      }
      const unfinished = await sql<{
        command_id: string;
      }>`SELECT l.command_id FROM loan.outbound_launches l JOIN loan.outbound_launch_jobs j USING(workspace_id,command_id)
        WHERE l.workspace_id=${scope.workspaceId}::uuid AND l.campaign_id=${input.campaignId} AND j.state IN ('QUEUED','PROCESSING') LIMIT 1`.execute(
        db,
      );
      if (unfinished.rows.length) throw failure("LAUNCH_ALREADY_ACTIVE");
      const rows = await sql<{
        payload: Campaign;
        agent: LoanWorkspaceData["agents"][number];
        funnel: LoanWorkspaceData["funnels"][number];
      }>`SELECT c.payload,a.payload AS agent,f.payload AS funnel FROM loan.campaigns c JOIN loan.agents a ON a.workspace_id=c.workspace_id AND a.id=c.agent_id JOIN loan.funnels f ON f.workspace_id=c.workspace_id AND f.id=c.payload->>'funnelId' WHERE c.workspace_id=${scope.workspaceId}::uuid AND c.id=${input.campaignId}`.execute(
        db,
      );
      const row = rows.rows[0];
      if (
        !row ||
        row.payload.status === "Completed" ||
        !row.agent.active ||
        !row.agent.configuration ||
        !validAgentGraph(row.agent.configuration.document) ||
        row.funnel.product !== row.payload.product ||
        !row.payload.leads.length
      )
        throw failure("CAMPAIGN_NOT_READY");
      const campaign = row.payload;
      await this.routing?.accountForCampaign(scope, campaign.id);
      const templateId = input.templateId ?? campaign.templateId;
      if (templateId !== campaign.templateId)
        throw failure("TEMPLATE_MISMATCH");
      const template = await readTemplate(scope, templateId);
      const targets: Target[] = [];
      const seen = new Set<string>();
      for (const member of campaign.leads) {
        if (!member.applicationId || seen.has(member.contactId))
          throw failure("LEAD_AMBIGUOUS");
        seen.add(member.contactId);
        const candidate = await sql<{
          contact: LoanWorkspaceData["contacts"][number];
          lead: LoanWorkspaceData["applications"][number];
          version: string;
          human: boolean;
        }>`SELECT c.payload AS contact,l.payload AS lead,coalesce(b.binding_version,0)::text AS version,COALESCE((SELECT (payload->>'text') LIKE '%advisor%' FROM loan.messages WHERE workspace_id=c.workspace_id AND contact_id=c.id AND is_handoff ORDER BY position DESC LIMIT 1),false) AS human FROM loan.contacts c JOIN loan.applications l ON l.workspace_id=c.workspace_id AND l.contact_id=c.id AND l.id=${member.applicationId} LEFT JOIN loan.whatsapp_bindings b ON b.workspace_id=c.workspace_id AND b.contact_id=c.id WHERE c.workspace_id=${scope.workspaceId}::uuid AND c.id=${member.contactId}`.execute(
          db,
        );
        const target = candidate.rows[0];
        if (
          !target ||
          target.contact.consent !== "Opted in" ||
          target.human ||
          target.lead.closure ||
          ["Closed", "Disbursed"].includes(target.lead.stage) ||
          target.lead.product !== campaign.product
        )
          throw failure("LEAD_NOT_READY");
        crmPhone(target.contact.phone);
        boundedWhatsappText(
          renderLoanTemplateText(
            template.body,
            "BODY",
            await templateValues(
              scope,
              template,
              target.contact,
              target.lead,
              campaign,
            ),
          ),
        );
        const stageEnteredAt =
          target.lead.stageEnteredAt ?? this.clock.now().toISOString();
        if (!target.lead.stageEnteredAt)
          await sql`UPDATE loan.applications SET payload=jsonb_set(payload,'{stageEnteredAt}',${JSON.stringify(stageEnteredAt)}::jsonb) WHERE workspace_id=${scope.workspaceId}::uuid AND id=${member.applicationId}`.execute(
            db,
          );
        targets.push({
          contactId: member.contactId,
          leadId: member.applicationId,
          expectedBindingVersion: target.version,
          stage: target.lead.stage,
          stageEnteredAt,
        });
      }
      await sql`UPDATE loan.campaigns SET payload=jsonb_set(payload,'{status}','"Active"'::jsonb) WHERE workspace_id=${scope.workspaceId}::uuid AND id=${campaign.id}`.execute(
        db,
      );
      await revision(scope, actor);
      await sql`INSERT INTO loan.outbound_launches(workspace_id,command_id,campaign_id,template_id,targets,principal_id) VALUES(${scope.workspaceId}::uuid,${input.commandId}::uuid,${campaign.id},${templateId},${JSON.stringify(targets)}::jsonb,${actor.principalId}::uuid)`.execute(
        db,
      );
      await sql`INSERT INTO loan.outbound_launch_jobs(workspace_id,command_id,requested_permissions_version) VALUES(${scope.workspaceId}::uuid,${input.commandId}::uuid,${actor.permissionsVersion})`.execute(
        db,
      );
      return {
        commandId: input.commandId,
        campaignId: campaign.id,
        status: "QUEUED",
        total: targets.length,
        completed: 0,
        results: [],
      };
    });
  }

  async getLaunch(
    actor: ActorContext,
    commandId: string,
  ): Promise<LoanCampaignLaunchResult> {
    if (isStaffAdvisor(actor)) throw staffForbidden();
    uuid(commandId);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await assertActor(scope, actor, ["loan:read"]);
      const launch = (
        await sql<LaunchRow>`SELECT * FROM loan.outbound_launches WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${commandId}::uuid`.execute(
          tenantDatabase(scope),
        )
      ).rows[0];
      if (!launch) throw failure("LAUNCH_NOT_FOUND", false, "NOT_FOUND");
      return readLaunchResult(scope, launch);
    });
  }

  async latestLaunch(
    actor: ActorContext,
    campaignId: string,
  ): Promise<{ launch: LoanCampaignLaunchResult | null }> {
    if (isStaffAdvisor(actor)) throw staffForbidden();
    identifier(campaignId);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await assertActor(scope, actor, ["loan:read"]);
      const launch = (
        await sql<LaunchRow>`SELECT * FROM loan.outbound_launches WHERE workspace_id=${scope.workspaceId}::uuid AND campaign_id=${campaignId} ORDER BY created_at DESC,command_id DESC LIMIT 1`.execute(
          tenantDatabase(scope),
        )
      ).rows[0];
      return { launch: launch ? await readLaunchResult(scope, launch) : null };
    });
  }

  /** One lease covers one original target. Every send reuses its committed command ID. */
  async tickLaunches(
    actor: ActorContext,
    options: { limit?: number } = {},
  ): Promise<{ processed: number }> {
    const limit = options.limit ?? 1;
    if (!Number.isInteger(limit) || limit < 1 || limit > 10)
      throw new Error("Invalid launch batch size");
    let processed = 0;
    for (let index = 0; index < limit; index++) {
      const lease = randomUUID();
      const launch = await this.unitOfWork.withActor(actor, async (scope) => {
        await assertActor(scope, actor);
        return (
          await sql<LaunchJobRow>`WITH candidate AS (
          SELECT j.workspace_id,j.command_id FROM loan.outbound_launch_jobs j JOIN loan.outbound_launches l USING(workspace_id,command_id)
          WHERE j.workspace_id=${scope.workspaceId}::uuid AND ((j.state='QUEUED' AND j.available_at<=clock_timestamp()) OR (j.state='PROCESSING' AND j.lease_until<=clock_timestamp()))
          ORDER BY j.available_at,l.created_at LIMIT 1 FOR UPDATE OF j SKIP LOCKED
        ), claimed AS (
          UPDATE loan.outbound_launch_jobs j SET state='PROCESSING',lease_token=${lease}::uuid,lease_until=clock_timestamp()+interval '5 minutes',attempts=attempts+1,updated_at=clock_timestamp()
          FROM candidate c WHERE j.workspace_id=c.workspace_id AND j.command_id=c.command_id RETURNING j.*
        ) SELECT l.*,j.state,j.results,j.requested_permissions_version::text,j.lease_token FROM claimed j JOIN loan.outbound_launches l USING(workspace_id,command_id)`.execute(
            tenantDatabase(scope),
          )
        ).rows[0];
      });
      if (!launch) break;
      const target = launch.targets[launch.results.length];
      if (!target) throw new Error("Invalid persisted launch progress");
      const commandId = derivedId(
        launch.command_id,
        `send:${target.contactId}`,
      );
      const origin = {
        commandId: launch.command_id,
        principalId: launch.principal_id,
        permissionsVersion: launch.requested_permissions_version,
        ...(target.stage ? { stage: target.stage } : {}),
        ...(target.stageEnteredAt
          ? { stageEnteredAt: target.stageEnteredAt }
          : {}),
      };
      let outcome: LoanOutboundResult | undefined;
      let errorCode: string | null = null;
      try {
        // A crash after provider completion but before job acknowledgement must
        // recover the original intent before touching a possibly newer binding.
        const previous = await this.unitOfWork.withActor(
          actor,
          async (scope) => {
            await assertActor(scope, actor);
            const row = await read(scope, commandId, true);
            return row ? await expire(scope, row) : undefined;
          },
        );
        if (previous?.status === "SENDING" && !previous.send_started_at) {
          const requester = await this.unitOfWork.withActor(actor, (scope) =>
            launchRequester(scope, actor, origin),
          );
          outcome = await this.send(requester, previous.request_json);
        } else if (previous) outcome = result(previous);
        else {
          const requester = await this.unitOfWork.withActor(actor, (scope) =>
            launchRequester(scope, actor, origin),
          );
          // Sending uses the original requester so assert_current_actor locks
          // that membership and its saved version through the provider call.
          const binding = await this.whatsapp.activate(
            requester,
            {
              activationId: derivedId(
                launch.command_id,
                `activate:${target.contactId}`,
              ),
              contactId: target.contactId,
              campaignId: launch.campaign_id,
              leadId: target.leadId,
              expectedBindingVersion: target.expectedBindingVersion,
            },
            async (scope) => {
              await assertActor(scope, requester);
              const { rows } = await sql<{
                payload: LoanWorkspaceData["applications"][number];
              }>`SELECT payload FROM loan.applications WHERE workspace_id=${scope.workspaceId}::uuid AND id=${target.leadId} AND contact_id=${target.contactId}`.execute(
                tenantDatabase(scope),
              );
              const lead = rows[0]?.payload;
              if (
                !lead ||
                (origin.stage !== undefined && lead.stage !== origin.stage) ||
                (origin.stageEnteredAt !== undefined &&
                  Date.parse(lead.stageEnteredAt ?? "") !==
                    Date.parse(origin.stageEnteredAt))
              )
                throw failure("STAGE_CHANGED");
            },
          );
          outcome = await this.send(requester, {
            commandId,
            kind: "LAUNCH",
            contactId: target.contactId,
            leadId: target.leadId,
            campaignId: launch.campaign_id,
            bindingVersion: binding.bindingVersion,
            templateId: launch.template_id,
            launch: origin,
          });
        }
      } catch (error) {
        const code =
          typeof error === "object" && error !== null && "code" in error
            ? String(error.code)
            : "LOAN_OUTBOUND_LAUNCH_FAILED";
        errorCode = /^[A-Z0-9_]{1,100}$/.test(code)
          ? code
          : "LOAN_OUTBOUND_LAUNCH_FAILED";
        // Business gates cancel this target. Unexpected infrastructure failures
        // leave the same target queued; no new send intent is generated.
        const retryable =
          typeof error === "object" &&
          error !== null &&
          "retryable" in error &&
          error.retryable === true;
        if (
          !retryable &&
          /^(?:LOAN_OUTBOUND_|LOAN_WHATSAPP_|LOAN_STAFF_|WHATSAPP_)/.test(
            errorCode,
          ) &&
          errorCode !== "LOAN_OUTBOUND_LAUNCH_FAILED"
        )
          outcome = {
            commandId,
            contactId: target.contactId,
            status: "CANCELLED",
            reason: errorCode,
          };
      }
      await this.unitOfWork.withActor(actor, async (scope) => {
        const terminal = outcome !== undefined && outcome.status !== "SENDING";
        const results =
          outcome && outcome.status !== "SENDING"
            ? [...launch.results, outcome]
            : launch.results;
        const state =
          results.length === launch.targets.length
            ? results.every((item) => item.status === "SENT")
              ? "COMPLETE"
              : "PARTIAL"
            : "QUEUED";
        await sql`UPDATE loan.outbound_launch_jobs SET state=${state},results=${JSON.stringify(results)}::jsonb,lease_token=NULL,lease_until=NULL,available_at=clock_timestamp()+${terminal ? 0 : errorCode === "LOAN_PROVIDER_THROTTLED" ? 1 : 30}*interval '1 second',last_error_code=${errorCode},updated_at=clock_timestamp() WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${launch.command_id}::uuid AND lease_token=${lease}::uuid`.execute(
          tenantDatabase(scope),
        );
      });
      processed++;
      if (errorCode === "LOAN_PROVIDER_THROTTLED") break;
    }
    return { processed };
  }

  async sendAdvisor(
    actor: ActorContext,
    input: SendAdvisorMessage,
  ): Promise<LoanOutboundResult> {
    uuid(input.commandId);
    identifier(input.contactId);
    identifier(input.leadId);
    if (input.libraryDocumentId) {
      uuid(input.libraryDocumentId);
      if (
        input.templateId ||
        typeof input.text !== "string" ||
        input.text.length > 1024
      )
        throw failure("INVALID_COMMAND");
      if (input.text.trim()) boundedWhatsappText(input.text);
    } else boundedWhatsappText(input.text);
    const command = await this.unitOfWork.withActor(actor, async (scope) => {
      await assertStaffLead(scope, actor, input.leadId);
      await assertActor(scope, actor);
      const replay = await read(scope, input.commandId);
      if (replay) {
        const old = replay.request_json;
        if (
          old.kind !== "ADVISOR" ||
          old.contactId !== input.contactId ||
          old.leadId !== input.leadId ||
          old.text !== input.text ||
          old.templateId !== input.templateId ||
          old.libraryDocumentId !== input.libraryDocumentId
        )
          throw failure("COMMAND_CONFLICT");
        return old;
      }
      const rows = await sql<{
        campaign_id: string;
        lead_id: string;
        binding_version: string;
      }>`SELECT campaign_id,lead_id,binding_version::text FROM loan.whatsapp_bindings WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${input.contactId} AND active`.execute(
        tenantDatabase(scope),
      );
      const b = rows.rows[0];
      if (!b || b.lead_id !== input.leadId) throw failure("STALE_BINDING");
      return {
        ...input,
        kind: "ADVISOR" as const,
        campaignId: b.campaign_id,
        bindingVersion: b.binding_version,
      };
    });
    return this.send(actor, command);
  }

  sendFollowUp(
    actor: ActorContext,
    input: SendLoanFollowUp,
  ): Promise<LoanOutboundResult> {
    if (isStaffAdvisor(actor)) throw staffForbidden();
    uuid(input.commandId);
    identifier(input.contactId);
    identifier(input.leadId);
    identifier(input.campaignId);
    if (
      !/^\d{1,19}$/.test(input.bindingVersion) ||
      !/^(?:-1|\d{1,19})$/.test(input.baselineInboundPosition) ||
      !Number.isFinite(Date.parse(input.stageEnteredAt))
    )
      throw failure("INVALID_COMMAND");
    return this.send(actor, {
      commandId: input.commandId,
      kind: "FOLLOW_UP",
      contactId: input.contactId,
      campaignId: input.campaignId,
      leadId: input.leadId,
      bindingVersion: input.bindingVersion,
      templateId: input.templateId,
      followUp: input,
    });
  }

  async get(
    actor: ActorContext,
    commandId: string,
  ): Promise<LoanOutboundResult> {
    uuid(commandId);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockStaffAccess(scope, actor);
      await assertActor(scope, actor);
      const row = await read(scope, commandId, true);
      if (!row) throw failure("NOT_FOUND");
      await assertStaffLead(scope, actor, row.lead_id);
      return result(await expire(scope, row));
    });
  }

  async reconcile(
    actor: ActorContext,
    input: ReconcileLoanOutbound,
  ): Promise<LoanOutboundResult> {
    uuid(input.commandId);
    if (isStaffAdvisor(actor)) throw staffForbidden();
    uuid(input.reconciliationId);
    if (actor.membershipRole !== "OWNER")
      throw failure("OWNER_REQUIRED", false, "AUTHORIZATION");
    if (
      !input.reason.trim() ||
      input.reason.length > 1000 ||
      (input.outcome === "CONFIRMED_SENT" &&
        !validProviderId(input.providerMessageId))
    )
      throw failure("INVALID_COMMAND");
    return this.unitOfWork.withActor(actor, async (scope) => {
      const db = tenantDatabase(scope);
      await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR UPDATE`.execute(
        db,
      );
      await assertActor(scope, actor);
      const original = await read(scope, input.commandId);
      if (!original) throw failure("NOT_FOUND");
      await lock(scope, original.contact_id, original.kind === "LAUNCH");
      const row = await expire(
        scope,
        (await read(scope, input.commandId, true))!,
      );
      const prior = await sql<{
        command_id: string;
        outcome: string;
        provider_message_id: string | null;
        reason: string;
      }>`SELECT * FROM loan.outbound_reconciliations WHERE workspace_id=${scope.workspaceId}::uuid AND reconciliation_id=${input.reconciliationId}::uuid`.execute(
        db,
      );
      if (prior.rows[0]) {
        const p = prior.rows[0];
        if (
          p.command_id !== input.commandId ||
          p.outcome !== input.outcome ||
          p.provider_message_id !== (input.providerMessageId ?? null) ||
          p.reason !== input.reason
        )
          throw failure("COMMAND_CONFLICT");
        return result(row);
      }
      if (row.status !== "UNKNOWN")
        throw failure("RECONCILIATION_NOT_REQUIRED");
      await sql`INSERT INTO loan.outbound_reconciliations(workspace_id,reconciliation_id,command_id,outcome,provider_message_id,reason,principal_id) VALUES(${scope.workspaceId}::uuid,${input.reconciliationId}::uuid,${input.commandId}::uuid,${input.outcome},${input.providerMessageId ?? null},${input.reason},${actor.principalId}::uuid)`.execute(
        db,
      );
      if (input.outcome === "CONFIRMED_SENT")
        await persistSent(scope, row, input.providerMessageId!, row.created_at);
      else
        await sql`UPDATE loan.outbound_commands SET status='CANCELLED',reason='OWNER_CANCELLED' WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${input.commandId}::uuid`.execute(
          db,
        );
      return result((await read(scope, input.commandId))!);
    });
  }

  private async send(
    actor: ActorContext,
    input: Command,
  ): Promise<LoanOutboundResult> {
    const scope = {
      workspaceId: actor.workspaceId,
      traceId: input.commandId,
      contactId: input.contactId,
      campaignId: input.campaignId,
      leadId: input.leadId,
      jobId: input.commandId,
    };
    const result = await this.telemetry.run(scope, "send", () =>
      this.dispatch(actor, input),
    );
    this.telemetry.record({
      correlation: {
        ...scope,
        ...(result.providerMessageId
          ? { providerMessageId: result.providerMessageId }
          : {}),
      },
      stage: "delivery",
      outcome:
        result.status === "SENT"
          ? "succeeded"
          : result.status === "UNKNOWN"
            ? "unknown"
            : "suppressed",
      occurredAt: new Date().toISOString(),
    });
    return result;
  }

  private async dispatch(
    actor: ActorContext,
    input: Command,
  ): Promise<LoanOutboundResult> {
    const token = randomUUID();
    const prepared = await this.unitOfWork.withActor(actor, async (scope) => {
      await lock(scope, input.contactId);
      await assertActor(scope, actor);
      await assertStaffLead(scope, actor, input.leadId);
      const old = await read(scope, input.commandId, true);
      if (old) {
        if (
          loanFollowUpConfigHash({
            ...old.request_json,
            document: undefined,
          }) !== loanFollowUpConfigHash({ ...input, document: undefined })
        )
          throw failure("COMMAND_CONFLICT");
        // Capacity refusal occurred before dispatch; reclaim that unstarted
        // intent. A committed start is never retried, even after process loss.
        if (old.status === "SENDING" && !old.send_started_at) {
          await sql`UPDATE loan.outbound_commands SET processing_token=${token}::uuid
            WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${input.commandId}::uuid AND send_started_at IS NULL`.execute(
            tenantDatabase(scope),
          );
          return { row: (await read(scope, input.commandId))!, fresh: true };
        }
        return { row: await expire(scope, old), fresh: false };
      }
      if (
        input.libraryDocumentId &&
        (!this.library || !this.sender.sendDocument)
      )
        throw failure("DOCUMENT_TRANSPORT_UNAVAILABLE");
      const target = await guard(
        scope,
        actor,
        input,
        this.clock.now(),
        undefined,
        this.library,
      );
      const command = {
        ...input,
        ...(target.document
          ? { document: documentMetadata(target.document) }
          : {}),
      };
      const messageId = randomUUID();
      const accountId = this.routing
        ? await this.routing.accountForCampaign(scope, input.campaignId)
        : this.accountId;
      await sql`INSERT INTO loan.outbound_commands(workspace_id,command_id,kind,contact_id,campaign_id,lead_id,binding_version,request_json,account_id,recipient,reply_text,template_id,outbound_message_id,status,processing_token,principal_id) VALUES(${scope.workspaceId}::uuid,${input.commandId}::uuid,${input.kind},${input.contactId},${input.campaignId},${input.leadId},${input.bindingVersion}::bigint,${JSON.stringify(command)}::jsonb,${accountId},${target.recipient},${target.text},${input.templateId ?? null},${messageId},'SENDING',${token}::uuid,${actor.principalId}::uuid)`.execute(
        tenantDatabase(scope),
      );
      return { row: (await read(scope, input.commandId))!, fresh: true };
    });
    if (!prepared.fresh) return result(prepared.row);
    await this.sender.beforeDispatch?.({
      accountId: prepared.row.account_id,
      kind: input.kind,
      document: !!input.libraryDocumentId,
    });
    let attempted = false;
    try {
      const dispatch = await this.unitOfWork.withActor(actor, async (scope) => {
        // Final control/source checks and send-start commit are short. No
        // provider request is made while workspace/contact locks are held.
        await lock(scope, input.contactId);
        await assertActor(scope, actor);
        await assertStaffLead(scope, actor, input.leadId);
        const row = (await read(scope, input.commandId, true))!;
        if (
          row.status !== "SENDING" ||
          row.processing_token !== token ||
          row.send_started_at
        )
          return { result: result(row) };
        const target = await guard(
          scope,
          actor,
          input,
          this.clock.now(),
          input.commandId,
          this.library,
        );
        if (
          (this.routing &&
            (await this.routing.accountForCampaign(scope, input.campaignId)) !==
              row.account_id) ||
          target.recipient !== row.recipient ||
          target.text !== row.reply_text ||
          loanFollowUpConfigHash(
            target.document ? documentMetadata(target.document) : null,
          ) !== loanFollowUpConfigHash(row.request_json.document ?? null)
        )
          throw failure("SOURCE_CHANGED");
        if (
          row.account_id.startsWith("meta:") &&
          target.template &&
          !this.sender.sendTemplate
        )
          throw failure("TEMPLATE_TRANSPORT_UNAVAILABLE");
        const marked =
          await sql`UPDATE loan.outbound_commands SET send_started_at=clock_timestamp()
          WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${input.commandId}::uuid AND status='SENDING'
            AND processing_token=${token}::uuid AND send_started_at IS NULL RETURNING command_id`.execute(
            tenantDatabase(scope),
          );
        if (!marked.rows.length) throw failure("SOURCE_CHANGED");
        return { row, target };
      });
      if ("result" in dispatch) return dispatch.result;
      attempted = true;
      const { row, target } = dispatch;
      const sent =
        target.document && target.bytes
          ? await this.sender.sendDocument!({
              accountId: row.account_id,
              recipient: row.recipient,
              caption: row.request_json.text ?? "",
              fileName: target.document.fileName,
              mimeType: target.document.mimeType,
              bytes: target.bytes,
            })
          : row.account_id.startsWith("meta:") && target.template
            ? await this.sender.sendTemplate!({
                accountId: row.account_id,
                recipient: row.recipient,
                template: target.template,
                variables: target.variables,
              })
            : await this.sender.sendText({
                accountId: row.account_id,
                recipient: row.recipient,
                text: row.reply_text,
              });
      if (!validProviderId(sent.providerMessageId))
        throw failure("INVALID_PROVIDER_RESULT");
      return await this.unitOfWork.withActor(actor, async (scope) => {
        // Launch receipt mutates campaign delivery and revision, so acquire the
        // workspace write lock only for this bounded completion transaction.
        await lock(scope, input.contactId, input.kind === "LAUNCH");
        const saved = (await read(scope, input.commandId, true))!;
        if (
          saved.status !== "SENDING" ||
          saved.processing_token !== token ||
          !saved.send_started_at
        )
          return result(saved);
        await persistSent(
          scope,
          saved,
          sent.providerMessageId,
          this.clock.now(),
        );
        await auditStaffAction(scope, actor, "ADVISOR_MESSAGE_SENT", {
          commandId: input.commandId,
          leadId: input.leadId,
          contactId: input.contactId,
        });
        return result((await read(scope, input.commandId))!);
      });
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "providerAttempted" in error &&
        error.providerAttempted === false
      )
        attempted = false;
      return this.unitOfWork.withActor(actor, async (scope) => {
        const row = (await read(scope, input.commandId, true))!;
        if (row.status === "SENDING" && row.processing_token === token) {
          const code =
            typeof error === "object" && error !== null && "code" in error
              ? String(error.code)
              : "PRE_SEND_CHANGED";
          const reason = attempted
            ? "DELIVERY_UNKNOWN"
            : /^[A-Z0-9_]{1,100}$/u.test(code)
              ? code
              : "PRE_SEND_CHANGED";
          await sql`UPDATE loan.outbound_commands SET status=${attempted ? "UNKNOWN" : "CANCELLED"},reason=${reason}
            WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${input.commandId}::uuid AND processing_token=${token}::uuid`.execute(
            tenantDatabase(scope),
          );
        }
        return result((await read(scope, input.commandId))!);
      });
    }
  }
}

async function guard(
  scope: TenantScope,
  actor: ActorContext,
  input: Command,
  now: Date,
  ownCommandId?: string,
  library?: LoanLibrarySendService,
): Promise<{
  recipient: string;
  text: string;
  template: LoanWorkspaceData["templates"][number] | null;
  variables: Record<string, string>;
  document?: LibraryFile;
  bytes?: Uint8Array;
}> {
  const db = tenantDatabase(scope);
  const busy = await sql<{
    busy: boolean;
    unknown: boolean;
  }>`SELECT EXISTS(SELECT 1 FROM loan.response_contact_locks WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${input.contactId} AND lease_until>clock_timestamp()) AS busy,EXISTS(SELECT 1 FROM loan.outbound_commands WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${input.contactId} AND status IN ('UNKNOWN','SENDING') AND command_id<>${ownCommandId ?? input.commandId}::uuid) OR EXISTS(SELECT 1 FROM loan.response_turns WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${input.contactId} AND status='UNKNOWN') AS unknown`.execute(
    db,
  );
  if (busy.rows[0]?.busy) throw failure("RESPONSE_BUSY", true);
  if (busy.rows[0]?.unknown) throw failure("EARLIER_DELIVERY_PENDING", true);
  const state =
    await sql<State>`SELECT c.payload AS contact,p.payload AS campaign,l.payload AS lead,a.payload AS agent,f.payload AS funnel,b.active,b.binding_version::text,b.campaign_id AS binding_campaign_id,b.lead_id AS binding_lead_id,
    COALESCE((SELECT (payload->>'text') LIKE '%advisor%' FROM loan.messages WHERE workspace_id=c.workspace_id AND contact_id=c.id AND is_handoff ORDER BY position DESC LIMIT 1),false) AS human,
    COALESCE((SELECT max(position) FROM loan.messages WHERE workspace_id=c.workspace_id AND contact_id=c.id AND direction='inbound'),-1)::text AS latest_inbound_position,
    (SELECT max(occurred_at) FROM loan.messages WHERE workspace_id=c.workspace_id AND contact_id=c.id AND direction='inbound') AS latest_inbound_at,
    (SELECT count(*)::integer FROM loan.messages WHERE workspace_id=c.workspace_id AND contact_id=c.id AND direction='outbound' AND occurred_at>${new Date(now.valueOf() - 86400000)}) AS outbound_count
    FROM loan.contacts c JOIN loan.whatsapp_bindings b ON b.workspace_id=c.workspace_id AND b.contact_id=c.id
    JOIN loan.campaigns p ON p.workspace_id=c.workspace_id AND p.id=${input.campaignId}
    JOIN loan.applications l ON l.workspace_id=c.workspace_id AND l.id=${input.leadId} AND l.contact_id=c.id
    JOIN loan.agents a ON a.workspace_id=p.workspace_id AND a.id=p.agent_id AND a.id=b.agent_id
    JOIN loan.funnels f ON f.workspace_id=p.workspace_id AND f.id=p.payload->>'funnelId'
    WHERE c.workspace_id=${scope.workspaceId}::uuid AND c.id=${input.contactId}`.execute(
      db,
    );
  const row = state.rows[0];
  if (
    !row ||
    !row.active ||
    row.binding_version !== input.bindingVersion ||
    row.binding_campaign_id !== input.campaignId ||
    row.binding_lead_id !== input.leadId
  )
    throw failure("STALE_BINDING");
  if (row.contact.consent !== "Opted in") throw failure("CONSENT_REQUIRED");
  if (row.lead.closure || ["Closed", "Disbursed"].includes(row.lead.stage))
    throw failure("LEAD_CLOSED");
  if (row.lead.product !== row.campaign.product)
    throw failure("PRODUCT_MISMATCH");
  if (input.launch) {
    if (
      actor.principalId !== input.launch.principalId ||
      String(actor.permissionsVersion) !== input.launch.permissionsVersion
    )
      throw failure("LAUNCH_REQUESTER_CHANGED", false, "AUTHORIZATION");
    if (
      (input.launch.stage !== undefined &&
        row.lead.stage !== input.launch.stage) ||
      (input.launch.stageEnteredAt !== undefined &&
        Date.parse(row.lead.stageEnteredAt ?? "") !==
          Date.parse(input.launch.stageEnteredAt))
    )
      throw failure("STAGE_CHANGED");
  }
  const members = row.campaign.leads.filter(
    (l) => l.contactId === input.contactId,
  );
  if (members.length !== 1 || members[0]?.applicationId !== input.leadId)
    throw failure("LEAD_AMBIGUOUS");
  if (
    input.kind !== "ADVISOR" &&
    (row.human || row.campaign.status !== "Active" || !row.agent.active)
  )
    throw failure(row.human ? "HUMAN_TAKEOVER" : "CAMPAIGN_INACTIVE");
  if (
    input.kind === "ADVISOR" &&
    !["Active", "Paused"].includes(row.campaign.status)
  )
    throw failure("CAMPAIGN_INACTIVE");
  if (input.kind === "FOLLOW_UP") {
    const expected = input.followUp!;
    if (
      row.lead.stage !== expected.stage ||
      Date.parse(row.lead.stageEnteredAt ?? "") !==
        Date.parse(expected.stageEnteredAt)
    )
      throw failure("STAGE_CHANGED");
    if (row.latest_inbound_position !== expected.baselineInboundPosition)
      throw failure("REPLIED");
    if (
      row.lead.stage === "Documents pending" &&
      row.lead.documents.length > 0 &&
      row.lead.documents.every((d) => d.received)
    )
      throw failure("ACTION_COMPLETED");
    const config = row.funnel.followUps?.[row.lead.stage];
    if (
      !config?.enabled ||
      (expected.stepId !== undefined &&
        !config.steps.some(
          (s) => s.id === expected.stepId && s.templateId === input.templateId,
        )) ||
      (expected.followUpConfigHash !== undefined &&
        loanFollowUpConfigHash(config) !== expected.followUpConfigHash)
    )
      throw failure("FOLLOW_UP_CHANGED");
    if (row.outbound_count >= 2) throw failure("RATE_LIMIT", true);
    if (!withinWindow(now, config.sendingWindow))
      throw failure("WINDOW_CLOSED", true);
  }
  const template = input.templateId
    ? await readTemplate(scope, input.templateId)
    : null;
  const variables = template
    ? await templateValues(scope, template, row.contact, row.lead, row.campaign)
    : {};
  const file = input.libraryDocumentId
    ? await library?.loadForSendInScope(actor, scope, {
        libraryDocumentId: input.libraryDocumentId,
        campaignId: input.campaignId,
        ai: false,
      })
    : undefined;
  if (input.libraryDocumentId && !file) throw failure("DOCUMENT_UNAVAILABLE");
  const text = template
    ? boundedWhatsappText(
        renderLoanTemplateText(template.body, "BODY", variables),
      )
    : boundedWhatsappText(
        file && !input.text?.trim()
          ? file.document.fileName
          : (input.text ?? ""),
      );
  if (input.kind === "ADVISOR") {
    if (template && input.text !== text)
      throw failure("TEMPLATE_TEXT_MISMATCH");
    if (
      !template &&
      (!row.latest_inbound_at ||
        now.valueOf() - row.latest_inbound_at.valueOf() >= 86400000)
    )
      throw failure("TEMPLATE_REQUIRED");
  }
  // Actor changes committed before the dispatch boundary suppress sending.
  await assertActor(scope, actor);
  return {
    recipient: crmPhone(row.contact.phone),
    text,
    template,
    variables,
    ...file,
  };
}
function documentMetadata(
  document: LibraryFile,
): NonNullable<Command["document"]> {
  return {
    libraryDocumentId: document.id,
    fileName: document.fileName,
    mimeType: document.mimeType,
    byteSize: document.byteSize,
    sha256: document.sha256,
  };
}
async function lock(
  scope: TenantScope,
  contactId: string,
  exclusive = false,
): Promise<void> {
  const db = tenantDatabase(scope);
  await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid ${exclusive ? sql`FOR UPDATE` : sql`FOR SHARE`}`.execute(
    db,
  );
  const found =
    await sql`SELECT id FROM loan.contacts WHERE workspace_id=${scope.workspaceId}::uuid AND id=${contactId} FOR UPDATE`.execute(
      db,
    );
  if (!found.rows.length) throw failure("CONTACT_NOT_FOUND");
  await sql`INSERT INTO loan.response_contact_locks(workspace_id,contact_id) VALUES(${scope.workspaceId}::uuid,${contactId}) ON CONFLICT DO NOTHING`.execute(
    db,
  );
  await sql`SELECT contact_id FROM loan.response_contact_locks WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${contactId} FOR UPDATE`.execute(
    db,
  );
}
async function read(
  scope: TenantScope,
  id: string,
  locked = false,
): Promise<Row | undefined> {
  return (
    await sql<Row>`SELECT *,binding_version::text FROM loan.outbound_commands WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${id}::uuid ${locked ? sql`FOR UPDATE` : sql``}`.execute(
      tenantDatabase(scope),
    )
  ).rows[0];
}

async function launchRequester(
  scope: TenantScope,
  worker: ActorContext,
  origin: NonNullable<Command["launch"]>,
): Promise<ActorContext> {
  const { rows } = await sql<{
    principal_type: ActorContext["principalType"];
    role: ActorContext["membershipRole"];
    permissions: string[];
  }>`SELECT p.principal_type,m.role,m.permissions FROM iam.workspace_memberships m JOIN iam.principals p USING(principal_id)
    WHERE m.workspace_id=${scope.workspaceId}::uuid AND m.principal_id=${origin.principalId}::uuid AND m.status='ACTIVE' AND p.status='ACTIVE'
      AND m.permissions_version=${origin.permissionsVersion}::bigint AND m.permissions @> ARRAY['loan:read','loan:write']::text[]
      AND (m.role='OWNER' OR NOT m.permissions @> ARRAY['staff:advisor']::text[])`.execute(
    tenantDatabase(scope),
  );
  const current = rows[0];
  if (!current)
    throw failure("LAUNCH_REQUESTER_CHANGED", false, "AUTHORIZATION");
  return {
    ...worker,
    principalId: principalId(origin.principalId),
    principalType: current.principal_type,
    membershipRole: current.role,
    grantedPermissions: current.permissions,
    permissionsVersion: Number(origin.permissionsVersion),
  };
}

async function readLaunchResult(
  scope: TenantScope,
  launch: LaunchRow,
): Promise<LoanCampaignLaunchResult> {
  const db = tenantDatabase(scope);
  const job = (
    await sql<
      Pick<LaunchJobRow, "state" | "results">
    >`SELECT state,results FROM loan.outbound_launch_jobs WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${launch.command_id}::uuid`.execute(
      db,
    )
  ).rows[0];
  const commands = (
    await sql<Row>`SELECT *,binding_version::text FROM loan.outbound_commands WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=ANY(${launch.targets.map((target) => derivedId(launch.command_id, `send:${target.contactId}`))}::uuid[])`.execute(
      db,
    )
  ).rows;
  const current = new Map(commands.map((row) => [row.command_id, result(row)]));
  const results = job
    ? job.results.map((item) => current.get(item.commandId) ?? item)
    : launch.targets.map((target): LoanOutboundResult => {
        const commandId = derivedId(
          launch.command_id,
          `send:${target.contactId}`,
        );
        const saved = current.get(commandId);
        return saved && saved.status !== "SENDING"
          ? saved
          : {
              commandId,
              contactId: target.contactId,
              status: saved ? "UNKNOWN" : "CANCELLED",
              reason: saved
                ? "LEGACY_DELIVERY_UNRESOLVED"
                : "LEGACY_LAUNCH_NOT_QUEUED",
            };
      });
  const complete = !job || job.state === "COMPLETE" || job.state === "PARTIAL";
  return {
    commandId: launch.command_id,
    campaignId: launch.campaign_id,
    status: complete
      ? results.every((item) => item.status === "SENT")
        ? "COMPLETE"
        : "PARTIAL"
      : job.state === "PROCESSING" || results.length > 0
        ? "PROCESSING"
        : "QUEUED",
    total: launch.targets.length,
    completed: results.length,
    results,
  };
}
async function expire(scope: TenantScope, row: Row): Promise<Row> {
  if (row.status === "SENDING")
    await sql`UPDATE loan.outbound_commands SET status='UNKNOWN',reason='INTERRUPTED_DELIVERY' WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${row.command_id}::uuid AND send_started_at IS NOT NULL AND send_started_at<clock_timestamp()-interval '30 seconds'`.execute(
      tenantDatabase(scope),
    );
  return (await read(scope, row.command_id))!;
}
async function readTemplate(
  scope: TenantScope,
  id: string,
): Promise<LoanWorkspaceData["templates"][number]> {
  const rows = await sql<{
    payload: LoanWorkspaceData["templates"][number];
  }>`SELECT payload FROM loan.templates WHERE workspace_id=${scope.workspaceId}::uuid AND id=${id}`.execute(
    tenantDatabase(scope),
  );
  if (!rows.rows[0] || rows.rows[0].payload.status !== "Approved")
    throw failure("TEMPLATE_NOT_READY");
  return rows.rows[0].payload;
}
async function templateValues(
  scope: TenantScope,
  template: LoanWorkspaceData["templates"][number],
  contact: LoanWorkspaceData["contacts"][number],
  lead: LoanWorkspaceData["applications"][number],
  campaign: Campaign,
): Promise<Record<string, string>> {
  const deliveryError = validateLoanTemplateDelivery(template);
  if (deliveryError) throw failure("TEMPLATE_DELIVERY_NOT_READY");
  const advisor = template.variableMappings?.some(
    (mapping) => mapping.source === "advisor.name",
  )
    ? await sql<{
        name: string;
      }>`SELECT COALESCE(binding.display_name,principal.display_name) AS name FROM loan.staff_lead_assignments assignment JOIN iam.principals principal ON principal.principal_id=assignment.principal_id JOIN iam.workspace_memberships membership ON membership.workspace_id=assignment.workspace_id AND membership.principal_id=assignment.principal_id LEFT JOIN loan.staff_bindings binding ON binding.workspace_id=assignment.workspace_id AND binding.principal_id=assignment.principal_id WHERE assignment.workspace_id=${scope.workspaceId}::uuid AND assignment.lead_id=${lead.id} AND membership.status='ACTIVE'`.execute(
        tenantDatabase(scope),
      )
    : undefined;
  try {
    return resolveLoanTemplateValues(template, {
      contact,
      application: lead,
      campaign,
      ...(advisor?.rows[0]?.name ? { advisorName: advisor.rows[0].name } : {}),
    });
  } catch {
    throw failure("TEMPLATE_VARIABLE_MISSING");
  }
}
async function persistSent(
  scope: TenantScope,
  row: Row,
  providerId: string,
  at: Date,
): Promise<void> {
  const db = tenantDatabase(scope);
  const payload = {
    id: row.outbound_message_id,
    contactId: row.contact_id,
    text: row.reply_text,
    direction: "outbound",
    sender: row.kind === "ADVISOR" ? "Advisor" : "Campaign assistant",
    at: at.toISOString(),
    channel: row.account_id.startsWith("meta:") ? "whatsapp-cloud" : "whap",
    ...(row.account_id.startsWith("meta:")
      ? { deliveryStatus: "sent", deliveryUpdatedAt: at.toISOString() }
      : {}),
    ...(row.template_id ? { templateId: row.template_id } : {}),
    ...(row.request_json.document
      ? {
          documentAttachment: {
            libraryDocumentId: row.request_json.document.libraryDocumentId,
            fileName: row.request_json.document.fileName,
            mimeType: row.request_json.document.mimeType,
            byteSize: row.request_json.document.byteSize,
          },
        }
      : {}),
  };
  await sql`INSERT INTO loan.messages(workspace_id,id,payload,occurred_at) VALUES(${scope.workspaceId}::uuid,${row.outbound_message_id},${JSON.stringify(payload)}::jsonb,${at}) ON CONFLICT(workspace_id,id) DO NOTHING`.execute(
    db,
  );
  await sql`UPDATE loan.outbound_commands SET status='SENT',provider_message_id=${providerId},sent_at=${at},reason=NULL WHERE workspace_id=${scope.workspaceId}::uuid AND command_id=${row.command_id}::uuid`.execute(
    db,
  );
  if (row.kind === "LAUNCH" && !row.account_id.startsWith("meta:")) {
    await sql`UPDATE loan.campaigns SET payload=jsonb_set(payload,'{leads}',(SELECT jsonb_agg(CASE WHEN member->>'contactId'=${row.contact_id} AND member->>'applicationId'=${row.lead_id} THEN jsonb_set(member,'{delivery}','"Delivered"'::jsonb) ELSE member END ORDER BY ordinal) FROM jsonb_array_elements(payload->'leads') WITH ORDINALITY AS members(member,ordinal))) WHERE workspace_id=${scope.workspaceId}::uuid AND id=${row.campaign_id}`.execute(
      db,
    );
    await sql`UPDATE loan.workspaces SET revision=revision+1,updated_at=clock_timestamp(),updated_by_principal_id=platform.current_principal_id() WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
      db,
    );
  }
}
function result(row: Row): LoanOutboundResult {
  return {
    commandId: row.command_id,
    contactId: row.contact_id,
    status: row.status,
    ...(row.status === "SENT" ? { messageId: row.outbound_message_id } : {}),
    ...(row.provider_message_id
      ? { providerMessageId: row.provider_message_id }
      : {}),
    ...(row.reason ? { reason: row.reason } : {}),
  };
}
async function assertActor(
  scope: TenantScope,
  actor: ActorContext,
  requiredPermissions: readonly string[] = ["loan:read", "loan:write"],
): Promise<void> {
  if (
    requiredPermissions.some(
      (permission) => !actor.grantedPermissions.includes(permission),
    )
  )
    throw failure("FORBIDDEN", false, "AUTHORIZATION");
  const rows = await sql<{
    allowed: boolean;
  }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},${actor.principalType},${[...new Set([...actor.grantedPermissions, ...requiredPermissions])]}::text[]) AS allowed`.execute(
    tenantDatabase(scope),
  );
  if (!rows.rows[0]?.allowed)
    throw failure("ACTOR_CHANGED", false, "AUTHORIZATION");
}
async function revision(
  scope: TenantScope,
  actor: ActorContext,
): Promise<void> {
  await sql`UPDATE loan.workspaces SET revision=revision+1,updated_at=clock_timestamp(),updated_by_principal_id=${actor.principalId}::uuid WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
    tenantDatabase(scope),
  );
}
function uuid(value: string): void {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  )
    throw failure("INVALID_COMMAND");
}
function identifier(value: string): void {
  if (!value.trim() || value.length > 128) throw failure("INVALID_COMMAND");
}
function validProviderId(value: unknown): value is string {
  return typeof value === "string" && /^[^\s\p{Cc}]{1,256}$/u.test(value);
}
function derivedId(commandId: string, suffix: string): string {
  const h = createHash("sha256").update(`${commandId}:${suffix}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
function withinWindow(
  now: Date,
  window: { start: string; end: string; days: number[] },
): boolean {
  const ist = new Date(now.valueOf() + 330 * 60000);
  const time = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const minutes = (s: string) =>
    Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  return (
    window.days.includes(ist.getUTCDay()) &&
    time >= minutes(window.start) &&
    time < minutes(window.end)
  );
}
function failure(
  code: string,
  retryable = false,
  category: "CONFLICT" | "AUTHORIZATION" | "NOT_FOUND" = "CONFLICT",
): Error {
  return applicationFailure({
    code: `LOAN_OUTBOUND_${code}`,
    category,
    retryable,
    safeMessage:
      code === "TEMPLATE_VARIABLE_MISSING"
        ? "A required template field is missing. Check the variable mappings and this lead's information."
        : code === "TEMPLATE_DELIVERY_NOT_READY"
          ? "Complete the template's delivery settings, including the media URL for a media header, before sending."
          : "The local WhatsApp outbound command could not be completed.",
  });
}

function crmPhone(value: string): string {
  const digits = value.replace(/[\s()+.-]/gu, "");
  return canonicalWhatsappPhone(digits.length === 10 ? `91${digits}` : digits);
}
