import { Value } from "@sinclair/typebox/value";
import { sql } from "kysely";
import {
  LoanMessageSchema,
  LoanMessagesQuerySchema,
  LoanWorkspaceDataSchema,
  LOAN_WORKSPACE_MAX_BYTES,
  createEmptyLoanWorkspaceData,
  validateLoanWorkspaceReferences,
  type AppendLoanMessageResponse,
  type LoanMessage,
  type LoanMessageSummary,
  type LoanMessagesPage,
  type LoanMessagesQuery,
  type LoanWorkspaceData,
  type LoanWorkspaceSnapshot,
  type SaveLoanWorkspaceRequest,
} from "@durbash/contracts";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  type ActorContext,
  type TenantScope,
  type TenantUnitOfWork,
} from "@durbash/shared";
import {
  isStaffAdvisor,
  lockStaffAccess,
  assignedLeadSql,
  visibleMessageSql,
  scopeAdvisorWorkspace,
  staffForbidden,
  assertStaffActiveContact,
  auditStaffAction,
} from "../loan-staff/access-policy.js";
import type { LoanWorkspaceHttpService } from "../loan-workspace/http-service.js";
import { withCloudDelivery } from "./loan-message-delivery.js";

const collections = [
  "contacts",
  "agents",
  "templates",
  "documents",
  "funnels",
  "applications",
  "campaigns",
  "tasks",
] as const satisfies readonly (keyof LoanWorkspaceData)[];

export class PostgresLoanWorkspaceService implements LoanWorkspaceHttpService {
  constructor(private readonly unitOfWork: TenantUnitOfWork) {}

  load(actor: ActorContext): Promise<LoanWorkspaceSnapshot> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockStaffAccess(scope, actor);
      const metadata = await sql<{ revision: number }>`
        SELECT revision::float8 AS revision FROM loan.workspaces
        WHERE workspace_id = ${scope.workspaceId}::uuid FOR SHARE
      `.execute(tenantDatabase(scope));
      if (!metadata.rows[0])
        return {
          revision: 0,
          data: createEmptyLoanWorkspaceData(),
          messageSummaries: [],
        };
      const data = createEmptyLoanWorkspaceData();
      for (const collection of collections) {
        const result = await sql<{ payload: unknown }>`
          SELECT payload FROM ${sql.table(`loan.${collection}`)}
          WHERE workspace_id = ${scope.workspaceId}::uuid ORDER BY position
        `.execute(tenantDatabase(scope));
        Object.assign(data, {
          [collection]: result.rows.map((record) => record.payload),
        });
      }
      if (
        !Value.Check(LoanWorkspaceDataSchema, data) ||
        validateLoanWorkspaceReferences(data)
      ) {
        throw applicationFailure({
          code: "LOAN_WORKSPACE_DATA_INVALID",
          category: "INTERNAL",
          retryable: false,
          safeMessage: "The saved loan workspace could not be read",
        });
      }
      const visible = isStaffAdvisor(actor)
        ? scopeAdvisorWorkspace(
            data,
            new Set(
              (
                await sql<{
                  lead_id: string;
                }>`SELECT lead_id FROM loan.staff_lead_assignments WHERE workspace_id=${scope.workspaceId}::uuid AND principal_id=${actor.principalId}::uuid`.execute(
                  tenantDatabase(scope),
                )
              ).rows.map((r) => r.lead_id),
            ),
          )
        : data;
      return {
        revision: metadata.rows[0].revision,
        data: visible,
        messageSummaries: await summaries(scope, undefined, actor),
      };
    });
  }

  save(
    actor: ActorContext,
    request: SaveLoanWorkspaceRequest,
  ): Promise<LoanWorkspaceSnapshot> {
    if (isStaffAdvisor(actor)) throw staffForbidden();
    validateWorkspace(request);
    if (request.data.messages.length)
      throw invalidWorkspace(
        "Message history cannot be replaced. Reload the updated application before saving.",
      );
    return this.persist(actor, request, false);
  }

  importWorkspace(
    actor: ActorContext,
    request: SaveLoanWorkspaceRequest,
  ): Promise<LoanWorkspaceSnapshot> {
    if (isStaffAdvisor(actor)) throw staffForbidden();
    validateWorkspace(request);
    return this.persist(actor, request, true);
  }

  private persist(
    actor: ActorContext,
    request: SaveLoanWorkspaceRequest,
    importing: boolean,
  ): Promise<LoanWorkspaceSnapshot> {
    return this.unitOfWork.withActor(actor, async (scope) => {
      const database = tenantDatabase(scope);
      await sql`INSERT INTO loan.workspaces (workspace_id) VALUES (${scope.workspaceId}::uuid) ON CONFLICT (workspace_id) DO NOTHING`.execute(
        database,
      );
      const metadata = await sql<{
        revision: number;
      }>`SELECT revision::float8 AS revision FROM loan.workspaces WHERE workspace_id = ${scope.workspaceId}::uuid FOR UPDATE`.execute(
        database,
      );
      await lockStaffAccess(scope, actor);
      if (metadata.rows[0]?.revision !== request.expectedRevision)
        throw conflict(
          "LOAN_WORKSPACE_REVISION_CONFLICT",
          "This workspace changed in another session. Reload it before saving again.",
        );
      await protectProviderTemplates(scope, request.data.templates);
      if (importing) {
        for (const collection of [...collections, "messages"]) {
          const result = await sql<{
            present: boolean;
          }>`SELECT EXISTS (SELECT 1 FROM ${sql.table(`loan.${collection}`)} WHERE workspace_id = ${scope.workspaceId}::uuid) AS present`.execute(
            database,
          );
          if (result.rows[0]?.present)
            throw conflict(
              "LOAN_WORKSPACE_NOT_EMPTY",
              "Browser import is available only for an empty workspace.",
            );
        }
      }
      const protectedRows = await sql<{ present: boolean }>`
        SELECT EXISTS (
          SELECT 1 FROM loan.contacts c
          WHERE c.workspace_id = ${scope.workspaceId}::uuid AND NOT (c.id = ANY(${request.data.contacts.map((item) => item.id)}::text[]))
            AND EXISTS (SELECT 1 FROM loan.messages m WHERE m.workspace_id = c.workspace_id AND m.contact_id = c.id)
          UNION ALL
          SELECT 1 FROM loan.templates t
          WHERE t.workspace_id = ${scope.workspaceId}::uuid AND NOT (t.id = ANY(${request.data.templates.map((item) => item.id)}::text[]))
            AND EXISTS (SELECT 1 FROM loan.messages m WHERE m.workspace_id = t.workspace_id AND m.template_id = t.id)
        ) AS present
      `.execute(database);
      if (protectedRows.rows[0]?.present)
        throw conflict(
          "LOAN_MESSAGE_REFERENCE_CONFLICT",
          "Customers and templates with message history cannot be removed.",
        );
      for (const table of [
        "campaign_leads",
        "campaign_documents",
        "funnel_steps",
      ]) {
        await sql`DELETE FROM ${sql.table(`loan.${table}`)} WHERE workspace_id = ${scope.workspaceId}::uuid`.execute(
          database,
        );
      }
      for (const collection of collections) {
        await sql`
          INSERT INTO ${sql.table(`loan.${collection}`)} (workspace_id, id, position, payload)
          SELECT ${scope.workspaceId}::uuid, item.value ->> 'id', (item.ordinality - 1)::integer, item.value
          FROM jsonb_array_elements(${JSON.stringify(request.data[collection])}::jsonb) WITH ORDINALITY AS item(value, ordinality)
          ON CONFLICT (workspace_id, id) DO UPDATE SET position = EXCLUDED.position, payload = EXCLUDED.payload
        `.execute(database);
      }
      for (const collection of [...collections].reverse()) {
        await sql`DELETE FROM ${sql.table(`loan.${collection}`)} WHERE workspace_id = ${scope.workspaceId}::uuid AND NOT (id = ANY(${request.data[collection].map((item) => item.id)}::text[]))`.execute(
          database,
        );
      }
      await writeRelationships(scope);
      if (importing && request.data.messages.length) {
        await sql`
          INSERT INTO loan.messages (workspace_id, id, payload, occurred_at)
          SELECT ${scope.workspaceId}::uuid, item.value ->> 'id', item.value, (item.value ->> 'at')::timestamptz
          FROM jsonb_array_elements(${JSON.stringify(request.data.messages)}::jsonb) WITH ORDINALITY AS item(value, ordinality)
          ORDER BY item.ordinality
        `.execute(database);
      }
      const updated = await sql<{
        revision: number;
      }>`UPDATE loan.workspaces SET revision = revision + 1, updated_at = clock_timestamp(), updated_by_principal_id = ${actor.principalId}::uuid WHERE workspace_id = ${scope.workspaceId}::uuid RETURNING revision::float8 AS revision`.execute(
        database,
      );
      await auditStaffAction(
        scope,
        actor,
        importing ? "WORKSPACE_IMPORTED" : "WORKSPACE_UPDATED",
        { revision: updated.rows[0]!.revision },
      );
      return {
        revision: updated.rows[0]!.revision,
        data: { ...request.data, messages: [] },
        messageSummaries: await summaries(scope),
      };
    });
  }

  listMessages(
    actor: ActorContext,
    query: LoanMessagesQuery,
  ): Promise<LoanMessagesPage> {
    if (!Value.Check(LoanMessagesQuerySchema, query))
      throw invalidWorkspace("The message page request is invalid.");
    const before = query.before
      ? decodeCursor(actor.workspaceId, query.contactId, query.before)
      : null;
    const limit = Number(query.limit ?? 50);
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockWorkspace(scope);
      await lockStaffAccess(scope, actor);
      // Keep the page and its summary consistent with concurrent appends.
      await sql`SELECT id FROM loan.contacts WHERE workspace_id = ${scope.workspaceId}::uuid AND id = ${query.contactId} FOR SHARE`.execute(
        tenantDatabase(scope),
      );
      const summary = (await summaries(scope, query.contactId, actor))[0];
      if (!summary) throw missingContact();
      const result = await sql<{ payload: LoanMessage; position: string }>`
        SELECT payload, position::text FROM loan.messages
        WHERE workspace_id = ${scope.workspaceId}::uuid AND contact_id = ${query.contactId} AND ${visibleMessageSql(actor)}
          ${before === null ? sql`` : sql`AND position < ${before}::bigint`}
        ORDER BY loan.messages.position DESC LIMIT ${limit + 1}
      `.execute(tenantDatabase(scope));
      const selected = result.rows.slice(0, limit);
      const last = selected.at(-1);
      return {
        messages: await withCloudDelivery(
          scope,
          selected.map((row) => row.payload).reverse(),
        ),
        nextCursor:
          result.rows.length > limit && last
            ? encodeCursor(scope.workspaceId, query.contactId, last.position)
            : null,
        summary,
      };
    });
  }

  appendMessage(
    actor: ActorContext,
    message: LoanMessage,
  ): Promise<AppendLoanMessageResponse> {
    if (isStaffAdvisor(actor)) {
      if (
        message.direction !== "note" ||
        message.templateId ||
        message.documentAttachment ||
        !(
          message.text ===
            "Conversation assigned to AI assistant for follow-ups." ||
          /^Conversation assigned to advisor .+\.$/u.test(message.text)
        )
      )
        throw staffForbidden();
      message = {
        ...message,
        sender: actor.principalId,
        text:
          message.text ===
          "Conversation assigned to AI assistant for follow-ups."
            ? message.text
            : `Conversation assigned to advisor ${actor.principalId}.`,
      };
    }
    if (!Value.Check(LoanMessageSchema, message))
      throw invalidWorkspace("The message is invalid.");
    return this.unitOfWork.withActor(actor, async (scope) => {
      await lockWorkspace(scope);
      await lockStaffAccess(scope, actor);
      let binding = await assertStaffActiveContact(
        scope,
        actor,
        message.contactId,
      );
      if (
        !binding &&
        message.direction === "note" &&
        message.text.startsWith("Conversation assigned to ")
      ) {
        const attribution = await sql<{
          lead_id: string;
          campaign_id: string;
        }>`SELECT lead_id,campaign_id FROM loan.whatsapp_bindings WHERE workspace_id=${scope.workspaceId}::uuid AND contact_id=${message.contactId} AND active`.execute(
          tenantDatabase(scope),
        );
        if (attribution.rows[0])
          binding = {
            leadId: attribution.rows[0].lead_id,
            campaignId: attribution.rows[0].campaign_id,
          };
      }
      const database = tenantDatabase(scope);
      const contact = await sql<{
        id: string;
      }>`SELECT id FROM loan.contacts WHERE workspace_id = ${scope.workspaceId}::uuid AND id = ${message.contactId} FOR UPDATE`.execute(
        database,
      );
      if (!contact.rows[0]) throw missingContact();
      if (message.templateId) {
        const template = await sql<{
          present: boolean;
        }>`SELECT EXISTS (SELECT 1 FROM loan.templates WHERE workspace_id = ${scope.workspaceId}::uuid AND id = ${message.templateId}) AS present`.execute(
          database,
        );
        if (!template.rows[0]?.present)
          throw invalidWorkspace("The message template no longer exists.");
      }
      await sql`
        INSERT INTO loan.messages (workspace_id, id, payload, occurred_at)
        VALUES (${scope.workspaceId}::uuid, ${message.id}, ${JSON.stringify(message)}::jsonb, ${message.at}::timestamptz)
        ON CONFLICT (workspace_id, id) DO NOTHING
      `.execute(database);
      const result = await sql<{ payload: LoanMessage; same: boolean }>`
        SELECT payload, payload = ${JSON.stringify(message)}::jsonb AS same FROM loan.messages
        WHERE workspace_id = ${scope.workspaceId}::uuid AND id = ${message.id}
      `.execute(database);
      if (!result.rows[0]?.same)
        throw conflict(
          "LOAN_MESSAGE_ID_CONFLICT",
          "This message ID is already used by different content.",
        );
      if (binding)
        await sql`INSERT INTO loan.staff_message_attribution(workspace_id,message_id,lead_id,campaign_id,principal_id) VALUES(${scope.workspaceId}::uuid,${message.id},${binding.leadId},${binding.campaignId},${actor.principalId}::uuid) ON CONFLICT DO NOTHING`.execute(
          database,
        );
      await auditStaffAction(scope, actor, "CONVERSATION_CONTROL_CHANGED", {
        contactId: message.contactId,
        messageId: message.id,
        ...binding,
      });
      return {
        message: result.rows[0].payload,
        summary: (await summaries(scope, message.contactId, actor))[0]!,
      };
    });
  }
}

/** Provider content/status comes from lifecycle operations, never browser snapshots. */
async function protectProviderTemplates(
  scope: TenantScope,
  incoming: LoanWorkspaceData["templates"],
): Promise<void> {
  const db = tenantDatabase(scope);
  const rows = await sql<{
    payload: LoanWorkspaceData["templates"][number];
  }>`SELECT payload FROM loan.templates WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
    db,
  );
  const previous = new Map(
    rows.rows.map((row) => [row.payload.id, row.payload]),
  );
  const configured =
    await sql`SELECT 1 FROM loan.whatsapp_cloud_settings WHERE workspace_id=${scope.workspaceId}::uuid`.execute(
      db,
    );
  const reservations = await sql<{
    template_id: string;
  }>`SELECT template_id FROM loan.whatsapp_template_submissions WHERE workspace_id=${scope.workspaceId}::uuid AND state IN ('PREPARING','SUBMITTING','UNKNOWN')`.execute(
    db,
  );
  for (const reservation of reservations.rows) {
    const existing = previous.get(reservation.template_id);
    const candidate = incoming.find(
      (item) => item.id === reservation.template_id,
    );
    if (
      !existing ||
      !candidate ||
      stableTemplateDefinition(existing, true) !==
        stableTemplateDefinition(candidate, true)
    )
      throw invalidWorkspace(
        "This template has a submission awaiting confirmation. Refresh its status before changing or removing its content.",
      );
  }
  for (const template of incoming) {
    const existing = previous.get(template.id);
    if (!existing && (template.meta || template.id.startsWith("meta_")))
      throw invalidWorkspace(
        "Import Meta templates through Connections. Provider identity cannot be supplied by a workspace save.",
      );
    if (existing?.meta || existing?.id.startsWith("meta_")) {
      if (
        stableTemplateDefinition(existing) !==
        stableTemplateDefinition(template)
      )
        throw invalidWorkspace(
          "Submitted template content and approval status are managed by Meta. Save a new draft to change its content.",
        );
    } else if (
      template.meta ||
      (configured.rows.length &&
        !template.name.startsWith("simulator_") &&
        template.status !== "Draft")
    ) {
      throw invalidWorkspace(
        "Save this template as a draft, then submit it to Meta for approval.",
      );
    }
  }
}
function stableTemplateDefinition(
  template: LoanWorkspaceData["templates"][number],
  reserved = false,
): string {
  const { header } = template;
  const protectedFields = { ...template };
  delete protectedFields.variableMappings;
  delete protectedFields.header;
  const definition = {
    ...protectedFields,
    ...(header
      ? {
          header: {
            format: header.format,
            ...(header.text !== undefined ? { text: header.text } : {}),
            ...(!reserved && header.exampleHandle !== undefined
              ? { exampleHandle: header.exampleHandle }
              : {}),
          },
        }
      : {}),
  };
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, item]) => [key, canonical(item)]),
          )
        : value;
  return JSON.stringify(canonical(definition));
}

async function lockWorkspace(scope: TenantScope): Promise<void> {
  // Shared locks allow parallel appends; metadata writes take this row exclusively.
  await sql`SELECT revision FROM loan.workspaces WHERE workspace_id = ${scope.workspaceId}::uuid FOR SHARE`.execute(
    tenantDatabase(scope),
  );
}

async function summaries(
  scope: TenantScope,
  contactId?: string,
  actor?: ActorContext,
): Promise<LoanMessageSummary[]> {
  const result = await sql<{
    contact_id: string;
    latest: LoanMessage | null;
    last_inbound: Date | null;
    human_takeover: boolean;
    outbound: string[];
  }>`
    SELECT c.id AS contact_id, latest.payload AS latest,
      inbound.occurred_at AS last_inbound,
      COALESCE(handoff.is_human, false) AS human_takeover,
      COALESCE(outbound.times, ARRAY[]::text[]) AS outbound
    FROM loan.contacts c
    LEFT JOIN LATERAL (
      SELECT payload || jsonb_build_object('text', left(payload ->> 'text', 512)) AS payload
      FROM loan.messages WHERE workspace_id = c.workspace_id AND contact_id = c.id AND ${actor ? visibleMessageSql(actor) : sql`true`} AND direction <> 'note'
      ORDER BY position DESC LIMIT 1
    ) latest ON true
    LEFT JOIN LATERAL (
      SELECT occurred_at FROM loan.messages WHERE workspace_id = c.workspace_id AND contact_id = c.id AND ${actor ? visibleMessageSql(actor) : sql`true`} AND direction = 'inbound'
      ORDER BY occurred_at DESC, position DESC LIMIT 1
    ) inbound ON true
    LEFT JOIN LATERAL (
      SELECT (payload ->> 'text') LIKE '%advisor%' AS is_human
      FROM loan.messages WHERE workspace_id = c.workspace_id AND contact_id = c.id AND ${actor ? visibleMessageSql(actor) : sql`true`} AND is_handoff
      ORDER BY position DESC LIMIT 1
    ) handoff ON true
    LEFT JOIN LATERAL (
      SELECT array_agg(at ORDER BY occurred_at, position) AS times FROM (
        SELECT payload ->> 'at' AS at, occurred_at, position FROM loan.messages
        WHERE workspace_id = c.workspace_id AND contact_id = c.id AND ${actor ? visibleMessageSql(actor) : sql`true`} AND direction = 'outbound'
        ORDER BY occurred_at DESC, position DESC LIMIT 2
      ) recent
    ) outbound ON true
    WHERE c.workspace_id = ${scope.workspaceId}::uuid
      ${actor && isStaffAdvisor(actor) ? sql`AND EXISTS(SELECT 1 FROM loan.applications app WHERE app.workspace_id=c.workspace_id AND app.contact_id=c.id AND ${assignedLeadSql(actor, sql`app.id`)})` : sql``}
      ${contactId === undefined ? sql`` : sql`AND c.id = ${contactId}`}
    ORDER BY c.position
  `.execute(tenantDatabase(scope));
  const latestById = new Map(
    (
      await withCloudDelivery(
        scope,
        result.rows.flatMap((row) => (row.latest ? [row.latest] : [])),
      )
    ).map((message) => [message.id, message]),
  );
  return result.rows.map((row) => ({
    contactId: row.contact_id,
    ...(row.latest
      ? {
          latestMessage: {
            ...(latestById.get(row.latest.id) ?? row.latest),
            text: boundedPreview(row.latest.text),
          },
        }
      : {}),
    ...(row.last_inbound
      ? { lastInboundAt: row.last_inbound.toISOString() }
      : {}),
    humanTakeover: row.human_takeover,
    recentOutboundAt: row.outbound,
  }));
}

function boundedPreview(text: string): string {
  const preview = text.slice(0, 512);
  const last = preview.charCodeAt(preview.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? preview.slice(0, -1) : preview;
}

function encodeCursor(
  workspace: string,
  contact: string,
  position: string,
): string {
  return Buffer.from(
    JSON.stringify({ v: 1, workspace, contact, position }),
  ).toString("base64url");
}
function decodeCursor(
  workspace: string,
  contact: string,
  cursor: string,
): string {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
    if (typeof parsed !== "object" || parsed === null) throw new Error();
    const row = parsed as Record<string, unknown>;
    if (
      Object.keys(row).length !== 4 ||
      row["v"] !== 1 ||
      row["workspace"] !== workspace ||
      row["contact"] !== contact ||
      typeof row["position"] !== "string" ||
      !/^(0|[1-9][0-9]{0,18})$/.test(row["position"]) ||
      BigInt(row["position"]) > 9223372036854775807n
    )
      throw new Error();
    return row["position"];
  } catch {
    throw invalidWorkspace(
      "The message page cursor is invalid for this customer.",
    );
  }
}
function missingContact(): Error {
  return applicationFailure({
    code: "LOAN_CONTACT_NOT_FOUND",
    category: "NOT_FOUND",
    retryable: false,
    safeMessage: "The customer was not found in this workspace.",
  });
}
function conflict(code: string, safeMessage: string): Error {
  return applicationFailure({
    code,
    category: "CONFLICT",
    retryable: false,
    safeMessage,
  });
}
function validateWorkspace(request: SaveLoanWorkspaceRequest): void {
  if (
    !Number.isSafeInteger(request.expectedRevision) ||
    request.expectedRevision < 0 ||
    !Value.Check(LoanWorkspaceDataSchema, request.data)
  )
    throw invalidWorkspace();
  const referenceError = validateLoanWorkspaceReferences(request.data);
  if (referenceError) throw invalidWorkspace(referenceError);
  if (
    Buffer.byteLength(JSON.stringify(request.data), "utf8") >
    LOAN_WORKSPACE_MAX_BYTES
  )
    throw invalidWorkspace("The loan workspace exceeds the supported size");
}

async function writeRelationships(scope: TenantScope): Promise<void> {
  const database = tenantDatabase(scope);
  await sql`
    INSERT INTO loan.campaign_leads
      (workspace_id, campaign_id, position, contact_id, application_id)
    SELECT c.workspace_id, c.id, (lead.ordinality - 1)::integer,
           lead.value ->> 'contactId', nullif(lead.value ->> 'applicationId', '')
    FROM loan.campaigns AS c
    CROSS JOIN LATERAL jsonb_array_elements(c.payload -> 'leads')
      WITH ORDINALITY AS lead(value, ordinality)
    WHERE c.workspace_id = ${scope.workspaceId}::uuid
  `.execute(database);
  await sql`
    INSERT INTO loan.campaign_documents
      (workspace_id, campaign_id, position, document_id)
    SELECT c.workspace_id, c.id, (document.ordinality - 1)::integer,
           document.value
    FROM loan.campaigns AS c
    CROSS JOIN LATERAL jsonb_array_elements_text(c.payload -> 'documentIds')
      WITH ORDINALITY AS document(value, ordinality)
    WHERE c.workspace_id = ${scope.workspaceId}::uuid
  `.execute(database);
  await sql`
    INSERT INTO loan.funnel_steps
      (workspace_id, funnel_id, stage, position, template_id)
    SELECT f.workspace_id, f.id, stage.key, (step.ordinality - 1)::integer,
           nullif(step.value ->> 'templateId', '')
    FROM loan.funnels AS f
    CROSS JOIN LATERAL jsonb_each(coalesce(f.payload -> 'followUps', '{}'::jsonb))
      AS stage(key, value)
    CROSS JOIN LATERAL jsonb_array_elements(stage.value -> 'steps')
      WITH ORDINALITY AS step(value, ordinality)
    WHERE f.workspace_id = ${scope.workspaceId}::uuid
      AND nullif(step.value ->> 'templateId', '') IS NOT NULL
  `.execute(database);
}

function invalidWorkspace(message?: string): Error {
  return applicationFailure({
    code: "LOAN_WORKSPACE_INVALID",
    category: "VALIDATION",
    retryable: false,
    safeMessage: message ?? "The loan workspace data is invalid",
  });
}
