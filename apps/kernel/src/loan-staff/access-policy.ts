import { randomUUID } from "node:crypto";
import { sql, type RawBuilder } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  type ActorContext,
  type TenantScope,
} from "@durbash/shared";
import type { LoanWorkspaceData } from "@durbash/contracts";

export function isStaffAdvisor(actor: ActorContext): boolean {
  return (
    actor.principalType === "HUMAN" &&
    actor.membershipRole !== "OWNER" &&
    actor.grantedPermissions.includes("staff:advisor")
  );
}
export function canManageStaffLeads(actor: ActorContext): boolean {
  return (
    actor.principalType === "HUMAN" &&
    (actor.membershipRole === "OWNER" ||
      actor.grantedPermissions.includes("staff:manager"))
  );
}
export function staffForbidden(): Error {
  return applicationFailure({
    code: "LOAN_STAFF_FORBIDDEN",
    category: "AUTHORIZATION",
    retryable: false,
    safeMessage: "You do not have access to this lead or action.",
  });
}
export function assignedLeadSql(
  actor: ActorContext,
  lead: RawBuilder<unknown>,
): RawBuilder<boolean> {
  return isStaffAdvisor(actor)
    ? sql<boolean>`EXISTS (SELECT 1 FROM loan.staff_lead_assignments staff_assignment WHERE staff_assignment.workspace_id=platform.current_workspace_id() AND staff_assignment.lead_id=${lead} AND staff_assignment.principal_id=${actor.principalId}::uuid)`
    : sql<boolean>`true`;
}
export async function lockStaffAccess(
  scope: TenantScope,
  actor: ActorContext,
): Promise<void> {
  if (
    actor.principalType !== "HUMAN" ||
    !actor.grantedPermissions.some((p) => p.startsWith("staff:"))
  )
    return;
  await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR SHARE`.execute(
    tenantDatabase(scope),
  );
  const current = await sql<{
    allowed: boolean;
  }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},${actor.principalType},ARRAY['loan:read']::text[]) AS allowed`.execute(
    tenantDatabase(scope),
  );
  if (!current.rows[0]?.allowed) throw staffForbidden();
}
export async function assertStaffLead(
  scope: TenantScope,
  actor: ActorContext,
  leadId: string,
): Promise<void> {
  await lockStaffAccess(scope, actor);
  if (!isStaffAdvisor(actor)) return;
  const rows =
    await sql`SELECT lead_id FROM loan.staff_lead_assignments WHERE workspace_id=${scope.workspaceId}::uuid AND lead_id=${leadId} AND principal_id=${actor.principalId}::uuid`.execute(
      tenantDatabase(scope),
    );
  if (!rows.rows.length) throw staffForbidden();
}
export async function assertStaffActiveContact(
  scope: TenantScope,
  actor: ActorContext,
  contactId: string,
): Promise<{ leadId: string; campaignId: string } | undefined> {
  if (!isStaffAdvisor(actor)) return undefined;
  await lockStaffAccess(scope, actor);
  const rows = await sql<{
    lead_id: string;
    campaign_id: string;
  }>`SELECT b.lead_id,b.campaign_id FROM loan.whatsapp_bindings b WHERE b.workspace_id=${scope.workspaceId}::uuid AND b.contact_id=${contactId} AND b.active AND ${assignedLeadSql(actor, sql`b.lead_id`)}`.execute(
    tenantDatabase(scope),
  );
  if (!rows.rows[0]) throw staffForbidden();
  return { leadId: rows.rows[0].lead_id, campaignId: rows.rows[0].campaign_id };
}
/** Attribution is immutable; current contact ownership must never reveal another campaign's messages. */
export function visibleMessageSql(
  actor: ActorContext,
  alias = "loan.messages",
): RawBuilder<boolean> {
  if (!isStaffAdvisor(actor)) return sql<boolean>`true`;
  const workspace = sql.ref(`${alias}.workspace_id`),
    message = sql.ref(`${alias}.id`);
  return sql<boolean>`EXISTS(SELECT 1 FROM (
    SELECT a.lead_id FROM loan.whatsapp_admissions a WHERE a.workspace_id=${workspace} AND a.inbound_message_id=${message}
    UNION ALL SELECT a.lead_id FROM loan.response_outbox o JOIN loan.response_turns t ON t.workspace_id=o.workspace_id AND t.turn_id=o.turn_id JOIN loan.whatsapp_admissions a ON a.workspace_id=t.workspace_id AND a.admission_id=t.admission_id WHERE o.workspace_id=${workspace} AND o.outbound_message_id=${message}
    UNION ALL SELECT c.lead_id FROM loan.outbound_commands c WHERE c.workspace_id=${workspace} AND c.outbound_message_id=${message}
    UNION ALL SELECT s.lead_id FROM loan.staff_message_attribution s WHERE s.workspace_id=${workspace} AND s.message_id=${message}
  ) attributed JOIN loan.staff_lead_assignments access ON access.workspace_id=${workspace} AND access.lead_id=attributed.lead_id AND access.principal_id=${actor.principalId}::uuid)`;
}
export async function auditStaffAction(
  scope: TenantScope,
  actor: ActorContext,
  action: string,
  details: Record<string, unknown>,
): Promise<void> {
  // Ordinary legacy tokens stay compatible with pre-staff test fixtures.
  if (!actor.grantedPermissions.some((p) => p.startsWith("staff:"))) return;
  await sql`INSERT INTO loan.staff_audit(workspace_id,id,actor_principal_id,action,details) VALUES(${scope.workspaceId}::uuid,${randomUUID()}::uuid,${actor.principalId}::uuid,${action},${JSON.stringify(details)}::jsonb)`.execute(
    tenantDatabase(scope),
  );
}
export function scopeAdvisorWorkspace(
  data: LoanWorkspaceData,
  leadIds: ReadonlySet<string>,
): LoanWorkspaceData {
  const applications = data.applications.filter((a) => leadIds.has(a.id));
  const contactIds = new Set(applications.map((a) => a.contactId));
  const campaigns = data.campaigns
    .map((c) => ({
      ...c,
      leads: c.leads.filter(
        (l) => l.applicationId && leadIds.has(l.applicationId),
      ),
    }))
    .filter((c) => c.leads.length);
  const agentIds = new Set(campaigns.map((c) => c.agentId)),
    funnelIds = new Set(campaigns.map((c) => c.funnelId));
  const funnels = data.funnels.filter((f) => funnelIds.has(f.id));
  const templateIds = new Set(campaigns.map((c) => c.templateId));
  for (const f of funnels)
    for (const stage of Object.values(f.followUps ?? {}))
      for (const step of stage?.steps ?? [])
        if (step.templateId) templateIds.add(step.templateId);
  const documentIds = new Set(campaigns.flatMap((c) => c.documentIds));
  return {
    ...data,
    contacts: data.contacts.filter((c) => contactIds.has(c.id)),
    applications,
    campaigns,
    funnels,
    agents: data.agents.filter((a) => agentIds.has(a.id)),
    templates: data.templates.filter((t) => templateIds.has(t.id)),
    documents: data.documents.filter((d) => documentIds.has(d.id)),
    tasks: data.tasks.filter((t) => leadIds.has(t.applicationId)),
    messages: [],
  };
}

export function staffAdvisorNameSql(
  actor: ActorContext,
  lead: RawBuilder<unknown>,
  legacy: RawBuilder<unknown>,
): RawBuilder<string> {
  if (!actor.grantedPermissions.some((p) => p.startsWith("staff:")))
    return sql<string>`${legacy}`;
  return sql<string>`COALESCE((SELECT COALESCE(staff_binding.display_name,p.display_name) FROM loan.staff_lead_assignments assignment JOIN iam.principals p ON p.principal_id=assignment.principal_id LEFT JOIN loan.staff_bindings staff_binding ON staff_binding.workspace_id=assignment.workspace_id AND staff_binding.principal_id=assignment.principal_id WHERE assignment.workspace_id=platform.current_workspace_id() AND assignment.lead_id=${lead}),'Unassigned')`;
}
