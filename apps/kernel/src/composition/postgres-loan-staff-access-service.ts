import { Type, type TProperties } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { sql } from "kysely";
import {
  LoanWorkspaceDataSchema,
  type LoanWorkspaceData,
  type LoanWorkspaceSnapshot,
} from "@durbash/contracts";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  type ActorContext,
  type TenantUnitOfWork,
} from "@durbash/shared";
import {
  assertStaffLead,
  assignedLeadSql,
  auditStaffAction,
  canManageStaffLeads,
  isStaffAdvisor,
  lockStaffAccess,
  staffForbidden,
} from "../loan-staff/access-policy.js";
import type { LoanWorkspaceHttpService } from "../loan-workspace/http-service.js";

const contactSchema = LoanWorkspaceDataSchema.properties.contacts.items;
const applicationSchema = LoanWorkspaceDataSchema.properties.applications.items;
const contactKeys = [
  "name",
  "city",
  "language",
  "email",
  "state",
  "occupation",
  "employer",
] as const;
const applicationKeys = [
  "amount",
  "lender",
  "details",
  "documents",
  "stage",
  "stageEnteredAt",
  "lifecycleHistory",
] as const;
function subset(properties: TProperties, keys: readonly string[]) {
  return Object.fromEntries(
    keys.map((k) => [k, Type.Optional(properties[k]!)]),
  );
}
export const LoanStaffLeadPatchSchema = Type.Object(
  {
    expectedRevision: Type.Integer({
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    }),
    contact: Type.Optional(
      Type.Object(subset(contactSchema.properties, contactKeys), {
        additionalProperties: false,
        minProperties: 1,
      }),
    ),
    application: Type.Optional(
      Type.Object(
        {
          ...subset(applicationSchema.properties, applicationKeys),
          closure: Type.Optional(
            Type.Union([applicationSchema.properties.closure, Type.Null()]),
          ),
        },
        { additionalProperties: false, minProperties: 1 },
      ),
    ),
    tasks: Type.Optional(
      Type.Array(
        Type.Object(
          {
            id: Type.String({ minLength: 1, maxLength: 128 }),
            completed: Type.Boolean(),
          },
          { additionalProperties: false },
        ),
        { minItems: 1, maxItems: 100 },
      ),
    ),
  },
  { additionalProperties: false, minProperties: 2 },
);
export interface LoanStaffLeadPatch {
  expectedRevision: number;
  contact?: Partial<
    Pick<LoanWorkspaceData["contacts"][number], (typeof contactKeys)[number]>
  >;
  application?: Partial<
    Pick<
      LoanWorkspaceData["applications"][number],
      (typeof applicationKeys)[number]
    >
  > & { closure?: LoanWorkspaceData["applications"][number]["closure"] | null };
  tasks?: { id: string; completed: boolean }[];
}
export interface LoanStaffAssignment {
  leadId: string;
  principalId: string;
  assignedAt: string;
  assignedByPrincipalId: string;
}
export interface StaffAuthorizedRequest {
  method: string;
  route: string;
  params?: unknown;
  query?: unknown;
  body?: unknown;
}

export class PostgresLoanStaffAccessService {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly workspace: LoanWorkspaceHttpService,
  ) {}

  /** Default deny for advisor endpoints; service-level checks hold locks through actual reads/writes. */
  async authorizeRequest(
    actor: ActorContext,
    input: StaffAuthorizedRequest,
  ): Promise<void> {
    if (actor.principalType !== "HUMAN" || actor.membershipRole === "OWNER")
      return;
    const { method, route } = input;
    if (
      (method === "GET" && route === "/api/v1/loan-auth/session") ||
      (method === "PATCH" && route === "/api/v1/loan-auth/profile") ||
      (method === "POST" && route === "/api/v1/loan-auth/logout")
    )
      return;
    if (actor.grantedPermissions.includes("staff:manager")) {
      if (route.startsWith("/api/v1/loan-team/")) {
        if (method === "GET" && route === "/api/v1/loan-team/members") return;
        throw staffForbidden();
      }
      if (
        route.startsWith("/api/v1/loan-staff/") &&
        !route.includes("/leads/") &&
        !route.endsWith("/assignments")
      )
        throw staffForbidden();
      if (
        !route.startsWith("/api/v1/loan-") &&
        !route.startsWith("/api/v1/knowledge")
      )
        throw staffForbidden();
      return;
    }
    if (!isStaffAdvisor(actor)) throw staffForbidden();
    const allow = new Set([
      "GET /api/v1/loan-workspace",
      "GET /api/v1/loan-workspace/messages",
      "POST /api/v1/loan-workspace/messages",
      "GET /api/v1/loan-workspace/advisor-queue",
      "GET /api/v1/loan-workspace/human-reply-queue",
      "GET /api/v1/loan-messaging/metrics",
      "GET /api/v1/loan-workspace/outbound/capabilities",
      "POST /api/v1/loan-workspace/outbound/advisor",
      "GET /api/v1/loan-workspace/outbound/:commandId",
      "GET /api/v1/loan-documents/contacts/:contactId",
      "GET /api/v1/loan-documents/leads/:leadId",
      "GET /api/v1/loan-documents/:attachmentId/download",
      "GET /api/v1/loan-workspace/library-documents",
      "GET /api/v1/loan-workspace/library-documents/:documentId/download",
      "GET /api/v1/loan-staff/assignments",
      "PATCH /api/v1/loan-staff/leads/:leadId",
    ]);
    if (!allow.has(`${method} ${route}`)) throw staffForbidden();
  }
  async listAssignments(
    actor: ActorContext,
  ): Promise<{ assignments: LoanStaffAssignment[] }> {
    if (!canManageStaffLeads(actor) && !isStaffAdvisor(actor))
      throw staffForbidden();
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockStaffAccess(scope, actor);
      const rows = await sql<{
        lead_id: string;
        principal_id: string;
        assigned_at: Date;
        assigned_by_principal_id: string;
      }>`SELECT assignment.* FROM loan.staff_lead_assignments assignment WHERE assignment.workspace_id=${scope.workspaceId}::uuid AND ${assignedLeadSql(actor, sql`assignment.lead_id`)} ORDER BY lead_id`.execute(
        tenantDatabase(scope),
      );
      return {
        assignments: rows.rows.map((r) => ({
          leadId: r.lead_id,
          principalId: r.principal_id,
          assignedAt: r.assigned_at.toISOString(),
          assignedByPrincipalId: r.assigned_by_principal_id,
        })),
      };
    });
  }
  async assign(
    actor: ActorContext,
    leadId: string,
    principalId: string | null,
  ): Promise<{ assignments: LoanStaffAssignment[] }> {
    if (!canManageStaffLeads(actor)) throw staffForbidden();
    await this.unitOfWork.withActor(actor, async (scope) => {
      const db = tenantDatabase(scope);
      await sql`SELECT revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR UPDATE`.execute(
        db,
      );
      const current = await sql<{
        allowed: boolean;
      }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},${actor.principalType},ARRAY['loan:write']::text[]) AS allowed`.execute(
        db,
      );
      if (!current.rows[0]?.allowed) throw staffForbidden();
      const lead =
        await sql`SELECT id FROM loan.applications WHERE workspace_id=${scope.workspaceId}::uuid AND id=${leadId}`.execute(
          db,
        );
      if (!lead.rows.length) throw staffForbidden();
      if (principalId !== null) {
        const member =
          await sql`SELECT m.principal_id FROM iam.workspace_memberships m JOIN iam.principals p ON p.principal_id=m.principal_id WHERE m.workspace_id=${scope.workspaceId}::uuid AND m.principal_id=${principalId}::uuid AND m.status='ACTIVE' AND p.status='ACTIVE' AND p.principal_type='HUMAN' AND (m.role='OWNER' OR m.permissions && ARRAY['staff:manager','staff:advisor']::text[])`.execute(
            db,
          );
        if (!member.rows.length) throw staffForbidden();
        await sql`INSERT INTO loan.staff_lead_assignments(workspace_id,lead_id,principal_id,assigned_by_principal_id) VALUES(${scope.workspaceId}::uuid,${leadId},${principalId}::uuid,${actor.principalId}::uuid) ON CONFLICT(workspace_id,lead_id) DO UPDATE SET principal_id=EXCLUDED.principal_id,assigned_by_principal_id=EXCLUDED.assigned_by_principal_id,assigned_at=clock_timestamp()`.execute(
          db,
        );
      } else
        await sql`DELETE FROM loan.staff_lead_assignments WHERE workspace_id=${scope.workspaceId}::uuid AND lead_id=${leadId}`.execute(
          db,
        );
      await auditStaffAction(scope, actor, "LEAD_ASSIGNED", {
        leadId,
        principalId,
      });
      await sql`UPDATE loan.workspaces SET revision=revision+1,updated_by_principal_id=${actor.principalId}::uuid,updated_at=clock_timestamp() WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
        db,
      );
    });
    return this.listAssignments(actor);
  }
  async patchLead(
    actor: ActorContext,
    leadId: string,
    patch: LoanStaffLeadPatch,
  ): Promise<LoanWorkspaceSnapshot> {
    if (!canManageStaffLeads(actor) && !isStaffAdvisor(actor))
      throw staffForbidden();
    if (!Value.Check(LoanStaffLeadPatchSchema, patch)) throw invalid();
    await this.unitOfWork.withActor(actor, async (scope) => {
      const db = tenantDatabase(scope);
      const revision = await sql<{
        revision: number;
      }>`SELECT revision::float8 AS revision FROM loan.workspaces WHERE workspace_id=${scope.workspaceId}::uuid FOR UPDATE`.execute(
        db,
      );
      await assertStaffLead(scope, actor, leadId);
      const permitted = await sql<{
        allowed: boolean;
      }>`SELECT loan.assert_current_actor(${actor.permissionsVersion},${actor.principalType},ARRAY['loan:write']::text[]) AS allowed`.execute(
        db,
      );
      if (!permitted.rows[0]?.allowed) throw staffForbidden();
      if (revision.rows[0]?.revision !== patch.expectedRevision)
        throw applicationFailure({
          code: "LOAN_WORKSPACE_REVISION_CONFLICT",
          category: "CONFLICT",
          retryable: false,
          safeMessage: "This workspace changed. Reload it before saving again.",
        });
      const record = await sql<{
        payload: LoanWorkspaceData["applications"][number];
      }>`SELECT payload FROM loan.applications WHERE workspace_id=${scope.workspaceId}::uuid AND id=${leadId} FOR UPDATE`.execute(
        db,
      );
      const old = record.rows[0]?.payload;
      if (!old) throw staffForbidden();
      if (patch.application) {
        const updated = {
          ...old,
          ...patch.application,
        } as LoanWorkspaceData["applications"][number];
        if (patch.application["closure"] === null) delete updated.closure;
        if (updated.stage !== old.stage)
          updated.stageEnteredAt = new Date().toISOString();
        else if (old.stageEnteredAt)
          updated.stageEnteredAt = old.stageEnteredAt;
        else delete updated.stageEnteredAt;
        if (!Value.Check(applicationSchema, updated)) throw invalid();
        if (
          (updated.stage === "Closed" || updated.stage === "Disbursed") !==
          Boolean(updated.closure)
        )
          throw invalid();
        await sql`UPDATE loan.applications SET payload=${JSON.stringify(updated)}::jsonb WHERE workspace_id=${scope.workspaceId}::uuid AND id=${leadId}`.execute(
          db,
        );
      }
      if (patch.contact) {
        const contact = await sql<{
          payload: LoanWorkspaceData["contacts"][number];
        }>`SELECT payload FROM loan.contacts WHERE workspace_id=${scope.workspaceId}::uuid AND id=${old.contactId} FOR UPDATE`.execute(
          db,
        );
        const updated = { ...contact.rows[0]?.payload, ...patch.contact };
        if (!Value.Check(contactSchema, updated)) throw invalid();
        await sql`UPDATE loan.contacts SET payload=${JSON.stringify(updated)}::jsonb WHERE workspace_id=${scope.workspaceId}::uuid AND id=${old.contactId}`.execute(
          db,
        );
      }
      for (const task of patch.tasks ?? []) {
        const updated =
          await sql`UPDATE loan.tasks SET payload=jsonb_set(payload,'{completed}',${JSON.stringify(task.completed)}::jsonb) WHERE workspace_id=${scope.workspaceId}::uuid AND id=${task.id} AND application_id=${leadId} RETURNING id`.execute(
            db,
          );
        if (!updated.rows.length) throw staffForbidden();
      }
      await auditStaffAction(scope, actor, "LEAD_UPDATED", {
        leadId,
        contactFields: Object.keys(patch.contact ?? {}),
        applicationFields: Object.keys(patch.application ?? {}),
        taskIds: patch.tasks?.map((t) => t.id) ?? [],
      });
      await sql`UPDATE loan.workspaces SET revision=revision+1,updated_by_principal_id=${actor.principalId}::uuid,updated_at=clock_timestamp() WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
        db,
      );
    });
    return this.workspace.load(actor);
  }
}
function invalid() {
  return applicationFailure({
    code: "LOAN_STAFF_PATCH_INVALID",
    category: "VALIDATION",
    retryable: false,
    safeMessage:
      "Only permitted lead fields and valid status transitions can be saved.",
  });
}
