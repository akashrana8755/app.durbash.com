import { randomUUID } from "node:crypto";

import { sql } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createEmptyLoanWorkspaceData,
  type LoanWorkspaceData,
  type LoanMessage,
} from "@durbash/contracts";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
  tenantDatabase,
} from "@durbash/infra/postgres";
import {
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
  type TenantUnitOfWork,
} from "@durbash/shared";

import { loadTestConfig } from "../testing/test-environment.js";
import { PostgresLoanWorkspaceService } from "./postgres-loan-workspace-service.js";

const config = loadTestConfig();
const principal = principalId(randomUUID());
const workspaceIds: string[] = [];
const admin = new pg.Client({
  connectionString: config.database.migrationUrl!,
});
let database: PostgresConnection;
let unitOfWork: PostgresTenantUnitOfWork;
let service: PostgresLoanWorkspaceService;

describe("PostgreSQL loan workspace persistence", () => {
  beforeAll(async () => {
    await admin.connect();
    await admin.query("SET ROLE durbash_owner");
    await admin.query(
      `INSERT INTO iam.principals
        (principal_id, principal_type, identity_provider, external_subject, display_name)
       VALUES ($1::uuid, 'HUMAN', 'loan-persistence-test', $1::text, 'Loan persistence test')`,
      [principal],
    );
    database = connection(config.database.url);
    await database.assertRuntimeRole("durbash_app");
    unitOfWork = new PostgresTenantUnitOfWork(database);
    service = new PostgresLoanWorkspaceService(unitOfWork);
  });

  afterAll(async () => {
    await database?.destroy();
    // Only this suite's randomly allocated tenants are removed. Shared fixtures
    // and any user workspace remain untouched, including on a test failure.
    if (workspaceIds.length > 0) {
      await admin.query(
        "DELETE FROM platform.workspaces WHERE workspace_id = ANY($1::uuid[])",
        [workspaceIds],
      );
    }
    await admin.query("DELETE FROM iam.principals WHERE principal_id = $1", [
      principal,
    ]);
    await admin.end();
  });

  it("opens a new tenant with empty collections without creating demo records", async () => {
    const actor = await createActor();
    expect(await service.load(actor)).toEqual({
      revision: 0,
      data: createEmptyLoanWorkspaceData(),
      messageSummaries: [],
    });
    const result = await admin.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM loan.workspaces WHERE workspace_id = $1",
      [actor.workspaceId],
    );
    expect(result.rows[0]?.count).toBe(0);
  });

  it("round-trips separate entity rows and nested optional information across new connections", async () => {
    const actor = await createActor();
    const data = exampleData();
    expect(
      await service.save(actor, { expectedRevision: 0, data }),
    ).toMatchObject({
      revision: 1,
      data,
    });
    const secondConnection = connection(config.database.url);
    try {
      const reopened = new PostgresLoanWorkspaceService(
        new PostgresTenantUnitOfWork(secondConnection),
      );
      expect(await reopened.load(actor)).toMatchObject({ revision: 1, data });
    } finally {
      await secondConnection.destroy();
    }
    const rows = await admin.query<{
      contact_id: string;
      product: string;
      stage: string;
      amount: string;
    }>(
      "SELECT contact_id, product, stage, amount FROM loan.applications WHERE workspace_id = $1",
      [actor.workspaceId],
    );
    expect(rows.rows).toEqual([
      {
        contact_id: "customer-1",
        product: "Home loan",
        stage: "Closed",
        amount: "2500000",
      },
    ]);
    for (const table of [
      "contacts",
      "applications",
      "agents",
      "templates",
      "documents",
      "funnels",
      "campaigns",
      "tasks",
      "messages",
      "campaign_leads",
      "campaign_documents",
      "funnel_steps",
    ]) {
      const result = await sql<{ count: number }>`
        SELECT count(*)::integer AS count FROM ${sql.table(`loan.${table}`)}
        WHERE workspace_id = ${actor.workspaceId}::uuid
      `.execute(database.database);
      // A connection without tenant context must not see even its own records.
      expect(result.rows[0]?.count).toBe(0);
    }
    const joins = await admin.query<{
      leads: number;
      documents: number;
      steps: number;
    }>(
      `SELECT
       (SELECT count(*)::integer FROM loan.campaign_leads WHERE workspace_id = $1) AS leads,
       (SELECT count(*)::integer FROM loan.campaign_documents WHERE workspace_id = $1) AS documents,
       (SELECT count(*)::integer FROM loan.funnel_steps WHERE workspace_id = $1) AS steps`,
      [actor.workspaceId],
    );
    expect(joins.rows[0]).toEqual({ leads: 1, documents: 1, steps: 1 });
  });

  it("keeps paused campaign templates readable while protecting provider status and content", async () => {
    const actor = await createActor();
    const data = exampleData();
    await service.save(actor, { expectedRevision: 0, data });
    const bound = {
      ...data.templates[0]!,
      status: "Paused" as const,
      meta: {
        id: "123456",
        wabaId: "987654",
        connectionId: randomUUID(),
        lastCheckedAt: new Date().toISOString(),
      },
    };
    await admin.query(
      "UPDATE loan.templates SET payload=$3::jsonb WHERE workspace_id=$1 AND id=$2",
      [actor.workspaceId, bound.id, JSON.stringify(bound)],
    );
    const loaded = await service.load(actor);
    expect(loaded.data.templates[0]!.status).toBe("Paused");
    for (const change of [
      { status: "Approved" as const },
      { body: "Changed provider body" },
      { meta: undefined },
    ]) {
      const edited = structuredClone(loaded.data);
      edited.templates[0] = {
        ...edited.templates[0]!,
        ...change,
      } as LoanWorkspaceData["templates"][number];
      // JSON snapshots omit undefined, as a browser attempting to drop linkage would.
      await expect(
        service.save(actor, {
          expectedRevision: loaded.revision,
          data: JSON.parse(JSON.stringify(edited)) as LoanWorkspaceData,
        }),
      ).rejects.toMatchObject({ code: "LOAN_WORKSPACE_INVALID" });
    }
    loaded.data.templates[0]!.variableMappings = [
      {
        component: "BODY",
        parameter: "name",
        source: "contact.name",
        sample: "Review sample",
      },
    ];
    expect(
      (
        await service.save(actor, {
          expectedRevision: loaded.revision,
          data: loaded.data,
        })
      ).data.templates[0]!.variableMappings,
    ).toEqual(loaded.data.templates[0]!.variableMappings);
  });

  it("rejects browser-created Meta identities and preserves an unresolved submission", async () => {
    const actor = await createActor();
    const data = exampleData();
    const forged = structuredClone(data);
    forged.templates[0]!.meta = {
      id: "123456",
      wabaId: "987654",
      connectionId: randomUUID(),
      lastCheckedAt: new Date().toISOString(),
    };
    await expect(
      service.save(actor, { expectedRevision: 0, data: forged }),
    ).rejects.toMatchObject({ code: "LOAN_WORKSPACE_INVALID" });
    await service.save(actor, { expectedRevision: 0, data });
    await admin.query(
      "INSERT INTO loan.whatsapp_template_submissions(workspace_id,connection_id,template_id,name,language,definition_hash,state) VALUES($1,$2,$3,$4,$5,$6,'SUBMITTING')",
      [
        actor.workspaceId,
        randomUUID(),
        data.templates[0]!.id,
        data.templates[0]!.name,
        data.templates[0]!.language,
        "a".repeat(64),
      ],
    );
    const changed = structuredClone(data);
    changed.templates[0]!.body = "Another body";
    await expect(
      service.save(actor, { expectedRevision: 1, data: changed }),
    ).rejects.toMatchObject({ code: "LOAN_WORKSPACE_INVALID" });
  });

  it("isolates tenants with the same record IDs and rejects cross-tenant writes", async () => {
    const actorA = await createActor();
    const actorB = await createActor();
    const dataA = exampleData("Customer A");
    const dataB = exampleData("Customer B");
    await service.save(actorA, { expectedRevision: 0, data: dataA });
    await service.save(actorB, { expectedRevision: 0, data: dataB });
    expect((await service.load(actorA)).data).toEqual(dataA);
    expect((await service.load(actorB)).data).toEqual(dataB);
    await unitOfWork.withActor(actorA, async (scope) => {
      const visible = await sql<{ workspace_id: string; name: string }>`
        SELECT workspace_id, name FROM loan.contacts
      `.execute(tenantDatabase(scope));
      expect(visible.rows).toEqual([
        { workspace_id: actorA.workspaceId, name: "Customer A" },
      ]);
    });
    await expect(
      unitOfWork.withActor(actorA, async (scope) => {
        await sql`
        INSERT INTO loan.contacts (workspace_id, id, position, payload)
        VALUES (${actorB.workspaceId}::uuid, 'attempted-cross-tenant', 10,
          ${JSON.stringify({ ...dataA.contacts[0], id: "attempted-cross-tenant" })}::jsonb)
      `.execute(tenantDatabase(scope));
      }),
    ).rejects.toMatchObject({ code: "42501" });
    expect((await service.load(actorB)).data).toEqual(dataB);
  });

  it("allows one concurrent revision and reports a conflict instead of overwriting it", async () => {
    const actor = await createActor();
    await service.save(actor, { expectedRevision: 0, data: exampleData() });
    const contenders = [
      exampleData("First editor"),
      exampleData("Second editor"),
    ];
    const results = await Promise.allSettled(
      contenders.map((data) =>
        service.save(actor, { expectedRevision: 1, data }),
      ),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(
      rejected?.status === "rejected" ? rejected.reason : undefined,
    ).toMatchObject({
      code: "LOAN_WORKSPACE_REVISION_CONFLICT",
      category: "CONFLICT",
    });
    const accepted = results.find((result) => result.status === "fulfilled");
    expect(await service.load(actor)).toEqual(
      accepted?.status === "fulfilled" ? accepted.value : undefined,
    );
    expect((await service.load(actor)).revision).toBe(2);
  });

  it("rolls back every collection and revision when a transaction fails after replacement", async () => {
    const actor = await createActor();
    const original = exampleData();
    await service.save(actor, { expectedRevision: 0, data: original });
    const failBeforeCommit: TenantUnitOfWork = {
      withIdentity: (identity, work) => unitOfWork.withIdentity(identity, work),
      withActor: (identity, work) =>
        unitOfWork.withActor(identity, async (scope) => {
          const result = await work(scope);
          // Inject a real PostgreSQL FK failure after all replacements and the
          // revision update but before commit, through the same unit of work.
          await sql`
          INSERT INTO loan.campaign_documents (workspace_id, campaign_id, position, document_id)
          VALUES (${scope.workspaceId}::uuid, 'missing-campaign', 0, 'missing-document')
        `.execute(tenantDatabase(scope));
          return result;
        }),
    };
    const failingService = new PostgresLoanWorkspaceService(failBeforeCommit);
    await expect(
      failingService.save(actor, {
        expectedRevision: 1,
        data: createEmptyLoanWorkspaceData(),
      }),
    ).rejects.toMatchObject({ code: "23503" });
    expect(await service.load(actor)).toMatchObject({
      revision: 1,
      data: original,
    });
  });

  it("rejects invalid references at the service boundary and in database foreign keys", async () => {
    const actor = await createActor();
    const original = exampleData();
    await service.save(actor, { expectedRevision: 0, data: original });
    const invalid = structuredClone(original);
    invalid.applications[0]!.contactId = "nonexistent-customer";
    expect(() =>
      service.save(actor, { expectedRevision: 1, data: invalid }),
    ).toThrow("missing customer");
    await expect(
      unitOfWork.withActor(actor, async (scope) => {
        await sql`
        UPDATE loan.applications
        SET payload = ${JSON.stringify(invalid.applications[0])}::jsonb
        WHERE workspace_id = ${actor.workspaceId}::uuid
      `.execute(tenantDatabase(scope));
      }),
    ).rejects.toMatchObject({ code: "23503" });
    expect(await service.load(actor)).toMatchObject({
      revision: 1,
      data: original,
    });
  });

  it("imports browser history only into an empty workspace and never includes it in snapshots", async () => {
    const actor = await createActor();
    const data = exampleData();
    data.messages = [
      message("imported-1"),
      message("imported-2", { direction: "inbound" }),
    ];
    const imported = await service.importWorkspace(actor, {
      expectedRevision: 0,
      data,
    });
    expect(imported.data.messages).toEqual([]);
    expect(imported.messageSummaries[0]?.lastInboundAt).toBe(
      data.messages[1]!.at,
    );
    expect(
      (await service.listMessages(actor, { contactId: "customer-1" })).messages,
    ).toEqual(data.messages);
    await expect(
      service.importWorkspace(actor, { expectedRevision: 1, data }),
    ).rejects.toMatchObject({ code: "LOAN_WORKSPACE_NOT_EMPTY" });
    expect(() => service.save(actor, { expectedRevision: 1, data })).toThrow(
      "cannot be replaced",
    );
    const saved = await service.save(actor, {
      expectedRevision: 1,
      data: { ...data, messages: [] },
    });
    expect(saved.revision).toBe(2);
    expect(
      (await service.listMessages(actor, { contactId: "customer-1" })).messages,
    ).toEqual(data.messages);
  });

  it("deduplicates retries, rejects conflicting IDs, and leaves metadata revision unchanged", async () => {
    const actor = await createActor();
    await service.save(actor, { expectedRevision: 0, data: exampleData() });
    const original = message("retry-id");
    const results = await Promise.all([
      service.appendMessage(actor, original),
      service.appendMessage(actor, original),
    ]);
    expect(results[0]).toEqual(results[1]);
    expect(
      (await service.listMessages(actor, { contactId: "customer-1" })).messages,
    ).toEqual([original]);
    await expect(
      service.appendMessage(actor, { ...original, text: "Changed" }),
    ).rejects.toMatchObject({ code: "LOAN_MESSAGE_ID_CONFLICT" });
    expect((await service.load(actor)).revision).toBe(1);
    await expect(
      service.appendMessage(
        actor,
        message("missing", { contactId: "missing" }),
      ),
    ).rejects.toMatchObject({ code: "LOAN_CONTACT_NOT_FOUND" });
  });

  it("paginates by immutable recorded position without skipping tied timestamps or admitting foreign cursors", async () => {
    const actor = await createActor();
    const other = await createActor();
    const data = exampleData();
    data.contacts.push({ ...data.contacts[0]!, id: "customer-2" });
    await service.save(actor, { expectedRevision: 0, data });
    await service.save(other, { expectedRevision: 0, data: exampleData() });
    const history = Array.from({ length: 7 }, (_, index) =>
      message(`page-${index}`, { text: `Message ${index}` }),
    );
    for (const item of history) await service.appendMessage(actor, item);
    const newest = await service.listMessages(actor, {
      contactId: "customer-1",
      limit: "3",
    });
    expect(newest.messages).toEqual(history.slice(4));
    expect(newest.nextCursor).toBeTruthy();
    await service.appendMessage(actor, message("new-after-page"));
    const middle = await service.listMessages(actor, {
      contactId: "customer-1",
      limit: "3",
      before: newest.nextCursor!,
    });
    expect(middle.messages).toEqual(history.slice(1, 4));
    const oldest = await service.listMessages(actor, {
      contactId: "customer-1",
      limit: "3",
      before: middle.nextCursor!,
    });
    expect(oldest.messages).toEqual(history.slice(0, 1));
    expect(oldest.nextCursor).toBeNull();
    expect(() =>
      service.listMessages(actor, {
        contactId: "customer-2",
        before: newest.nextCursor!,
      }),
    ).toThrow("cursor");
    expect(() =>
      service.listMessages(other, {
        contactId: "customer-1",
        before: newest.nextCursor!,
      }),
    ).toThrow("cursor");
    expect(() =>
      service.listMessages(actor, { contactId: "customer-1", before: "bogus" }),
    ).toThrow("cursor");
    expect(
      (await service.listMessages(other, { contactId: "customer-1" })).messages,
    ).toEqual([]);
  });

  it("derives bounded summaries from all messages, including notes older than the loaded page", async () => {
    const actor = await createActor();
    await service.save(actor, { expectedRevision: 0, data: exampleData() });
    await service.appendMessage(
      actor,
      message("inbound", {
        direction: "inbound",
        at: "2026-09-21T00:00:00.000Z",
      }),
    );
    await service.appendMessage(
      actor,
      message("handoff", {
        direction: "note",
        text: "Conversation assigned to advisor Neha.",
      }),
    );
    for (let index = 0; index < 4; index++)
      await service.appendMessage(
        actor,
        message(`out-${index}`, {
          text: "😀".repeat(600),
          at: `2026-09-22T0${index}:00:00.000Z`,
        }),
      );
    const page = await service.listMessages(actor, {
      contactId: "customer-1",
      limit: "1",
    });
    expect(page.messages).toHaveLength(1);
    expect(page.summary.humanTakeover).toBe(true);
    expect(page.summary.lastInboundAt).toBe("2026-09-21T00:00:00.000Z");
    expect(page.summary.latestMessage!.text).toHaveLength(512);
    expect(Array.from(page.summary.latestMessage!.text)).toHaveLength(256);
    expect(page.summary.recentOutboundAt).toEqual([
      "2026-09-22T02:00:00.000Z",
      "2026-09-22T03:00:00.000Z",
    ]);
    await service.appendMessage(
      actor,
      message("return", {
        direction: "note",
        text: "Conversation assigned to AI assistant for follow-ups.",
      }),
    );
    expect(
      (
        await service.listMessages(actor, {
          contactId: "customer-1",
          limit: "1",
        })
      ).summary.humanTakeover,
    ).toBe(false);
  });

  it("keeps appends through concurrent metadata saves and reorders stable references", async () => {
    const actor = await createActor();
    const data = exampleData();
    data.contacts.push({
      ...data.contacts[0]!,
      id: "customer-2",
      name: "Second",
    });
    data.templates.push({ ...data.templates[0]!, id: "template-2" });
    await service.save(actor, { expectedRevision: 0, data });
    await service.appendMessage(
      actor,
      message("existing", { templateId: "template-1" }),
    );
    const reordered = {
      ...data,
      contacts: [...data.contacts].reverse(),
      templates: [...data.templates].reverse(),
    };
    const results = await Promise.all([
      service.save(actor, { expectedRevision: 1, data: reordered }),
      service.appendMessage(actor, message("concurrent-1")),
      service.appendMessage(actor, message("concurrent-2")),
    ]);
    expect(results).toHaveLength(3);
    const saved = await service.load(actor);
    expect(saved.revision).toBe(2);
    expect(saved.data.contacts.map((item) => item.id)).toEqual([
      "customer-2",
      "customer-1",
    ]);
    expect(saved.data.templates.map((item) => item.id)).toEqual([
      "template-2",
      "template-1",
    ]);
    expect(
      (await service.listMessages(actor, { contactId: "customer-1" })).messages
        .map((item) => item.id)
        .sort(),
    ).toEqual(["concurrent-1", "concurrent-2", "existing"]);
    await expect(
      service.save(actor, {
        expectedRevision: 2,
        data: createEmptyLoanWorkspaceData(),
      }),
    ).rejects.toMatchObject({ code: "LOAN_MESSAGE_REFERENCE_CONFLICT" });
    expect((await service.load(actor)).revision).toBe(2);
    const changed = structuredClone(reordered);
    changed.applications[0]!.product = "Business loan";
    changed.campaigns[0]!.product = "Business loan";
    changed.funnels[0]!.product = "Business loan";
    changed.documents[0]!.product = "Business loan";
    await service.save(actor, { expectedRevision: 2, data: changed });
    expect((await service.load(actor)).data.campaigns[0]!.product).toBe(
      "Business loan",
    );
  });

  it("keeps metadata and 50-message pages bounded beyond the former 4 MiB workspace limit", async () => {
    const actor = await createActor();
    const data = exampleData();
    for (let index = 2; index <= 10; index++)
      data.contacts.push({
        ...data.contacts[0]!,
        id: `customer-${index}`,
        name: `Customer ${index}`,
      });
    await service.save(actor, { expectedRevision: 0, data });
    // Bulk fixture creation only, restricted to this suite's fresh tenant.
    await admin.query(
      `INSERT INTO loan.messages (workspace_id, id, payload, occurred_at)
      SELECT $1::uuid, 'bulk-' || n, jsonb_build_object('id', 'bulk-' || n, 'contactId', 'customer-' || ((n % 10) + 1), 'text', repeat('x', 1024), 'direction', 'outbound', 'sender', 'Advisor', 'at', '2026-09-22T00:00:00.000Z'), '2026-09-22T00:00:00.000Z'::timestamptz
      FROM generate_series(1, 5000) n`,
      [actor.workspaceId],
    );
    const size = await admin.query<{ bytes: string }>(
      "SELECT sum(octet_length(payload::text))::text AS bytes FROM loan.messages WHERE workspace_id = $1",
      [actor.workspaceId],
    );
    expect(Number(size.rows[0]!.bytes)).toBeGreaterThan(4 * 1024 * 1024);
    expect(
      (await service.listMessages(actor, { contactId: "customer-1" })).messages,
    ).toHaveLength(50);
    await service.appendMessage(actor, message("after-large-history"));
    const saved = await service.save(actor, {
      expectedRevision: 1,
      data: {
        ...data,
        contacts: data.contacts.map((item, index) =>
          index === 0 ? { ...item, name: "Edited after large history" } : item,
        ),
      },
    });
    expect(saved.data.messages).toEqual([]);
    expect(JSON.stringify(saved).length).toBeLessThan(20_000);
    const count = await admin.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM loan.messages WHERE workspace_id = $1",
      [actor.workspaceId],
    );
    expect(count.rows[0]!.count).toBe(5001);
    await admin.query("ANALYZE loan.messages");
    const plan = await unitOfWork.withActor(actor, async (scope) =>
      sql`EXPLAIN (FORMAT JSON) SELECT payload FROM loan.messages WHERE workspace_id = ${scope.workspaceId}::uuid AND contact_id = 'customer-1' ORDER BY position DESC LIMIT 50`.execute(
        tenantDatabase(scope),
      ),
    );
    expect(JSON.stringify(plan.rows)).toContain("loan_messages_contact_idx");
    expect(JSON.stringify(plan.rows)).not.toContain("Seq Scan");
  });

  it("enforces append-only permissions on historical messages", async () => {
    const actor = await createActor();
    await service.save(actor, { expectedRevision: 0, data: exampleData() });
    await service.appendMessage(actor, message("immutable"));
    await expect(
      unitOfWork.withActor(actor, async (scope) =>
        sql`DELETE FROM loan.messages WHERE workspace_id = ${scope.workspaceId}::uuid`.execute(
          tenantDatabase(scope),
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      unitOfWork.withActor(actor, async (scope) =>
        sql`UPDATE loan.messages SET payload = payload WHERE workspace_id = ${scope.workspaceId}::uuid`.execute(
          tenantDatabase(scope),
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("withholds all loan access from the worker role", async () => {
    const worker = connection(config.database.workerUrl);
    try {
      await worker.assertRuntimeRole("durbash_worker");
      await expect(
        sql`SELECT * FROM loan.contacts`.execute(worker.database),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await worker.destroy();
    }
    const policies = await admin.query<{ name: string; secured: boolean }>(
      `SELECT c.relname AS name, (c.relrowsecurity AND c.relforcerowsecurity) AS secured
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'loan' AND c.relkind = 'r'`,
    );
    expect(policies.rows.map((row) => row.name)).toEqual(
      expect.arrayContaining([
        "contacts",
        "messages",
        "whatsapp_bindings",
        "whatsapp_admissions",
        "context_summaries",
        "context_builds",
      ]),
    );
    expect(policies.rows.every((row) => row.secured)).toBe(true);
    const catalogAccess = await admin.query<{ usage: boolean; data: boolean }>(
      `SELECT has_schema_privilege('durbash_migrator', 'loan', 'USAGE') AS usage,
              has_table_privilege('durbash_migrator', 'loan.contacts', 'SELECT') AS data`,
    );
    expect(catalogAccess.rows[0]).toEqual({ usage: true, data: false });
  });
});

function connection(url: string): PostgresConnection {
  return new PostgresConnection({
    url,
    poolMin: 0,
    poolMax: 3,
    applicationName: "loan-workspace-integration",
    statementTimeoutMs: 5000,
    lockTimeoutMs: 5000,
  });
}

async function createActor(): Promise<ActorContext> {
  const id = workspaceId(randomUUID());
  await admin.query(
    "INSERT INTO platform.workspaces (workspace_id, slug, display_name) VALUES ($1, $2, 'Loan persistence test')",
    [id, `loan-test-${id}`],
  );
  workspaceIds.push(id);
  await admin.query(
    "INSERT INTO iam.workspace_memberships (workspace_id, principal_id, role) VALUES ($1, $2, 'OWNER')",
    [id, principal],
  );
  return {
    requestId: requestId(randomUUID()),
    traceId: traceId(randomUUID()),
    workspaceId: id,
    principalId: principal,
    principalType: "HUMAN",
    authenticationMethod: "DEV_JWT",
    membershipRole: "OWNER",
    grantedPermissions: [],
    permissionsVersion: 1,
  };
}

function exampleData(name = "O'Reilly applicant"): LoanWorkspaceData {
  const at = "2026-09-20T12:00:00.000Z";
  return {
    version: 1,
    contacts: [
      {
        id: "customer-1",
        name,
        phone: "+919999999999",
        city: "Pune",
        language: "Hindi",
        group: "Imported",
        consent: "Opted in",
        owner: "Advisor",
        email: "applicant@example.com",
        state: "Maharashtra",
        occupation: "Engineer",
        employer: "Example",
      },
    ],
    applications: [
      {
        id: "application-1",
        contactId: "customer-1",
        product: "Home loan",
        amount: 2500000,
        stage: "Closed",
        stageEnteredAt: at,
        lender: "Example lender",
        documents: [{ name: "Income proof", received: true, verified: true }],
        details: {
          monthlyIncome: 100000,
          existingEmi: 5000,
          propertyValue: 4000000,
          notes: "Customer requested closure",
        },
        closure: {
          outcome: "Withdrawn",
          reason: "Plans changed",
          closedAt: at,
          previousStage: "Documents pending",
        },
        lifecycleHistory: [
          {
            type: "closed",
            at,
            reason: "Plans changed",
            outcome: "Withdrawn",
            stage: "Closed",
          },
        ],
      },
    ],
    agents: [
      {
        id: "agent-1",
        name: "Loan guide",
        role: "Qualification",
        initials: "LG",
        active: true,
        languages: ["Hindi"],
        handoff: "Advisor",
        configuration: {
          fileName: "agent.json",
          importedAt: at,
          revision: 1,
          document: {
            id: "graph-1",
            title: "Loan guide",
            ai_name: "Guide",
            type: "whatsapp",
            lang: "hi",
            version: 1,
            advanced_settings: {
              advanced_prompt: "Ask about loan requirements",
              extension: { values: [true, 7, null] },
            },
            flow: {
              id: "flow-1",
              version: 1,
              variables: [
                { name: "loan_amount", metadata: { optional: true } },
              ],
              functions: [],
              nodes: [
                {
                  id: "start",
                  type: "segment",
                  data: {
                    step: 1,
                    type: "start",
                    segment_type: "speak_action",
                    title: "Greeting",
                    outcomes: ["Complete"],
                  },
                },
                {
                  id: "end",
                  type: "end",
                  data: {
                    step: 2,
                    type: "end",
                    segment_type: "end",
                    title: "Finish",
                    outcomes: [],
                  },
                },
              ],
              edges: [
                {
                  id: "edge-1",
                  source: "start",
                  target: "end",
                  sourceHandle: "Complete",
                },
              ],
            },
          },
        },
      },
    ],
    templates: [
      {
        id: "template-1",
        name: "Reminder",
        language: "Hindi",
        category: "Utility",
        status: "Approved",
        body: "Please send the remaining documents.",
      },
    ],
    documents: [
      {
        id: "document-1",
        name: "Document guide.pdf",
        product: "Home loan",
        purpose: "Customer handout",
        size: "48 KB",
        updatedAt: at,
      },
    ],
    funnels: [
      {
        id: "funnel-1",
        name: "Home applications",
        product: "Home loan",
        stages: ["New enquiry", "Documents pending", "Closed"],
        followUps: {
          "New enquiry": {
            enabled: false,
            steps: [
              {
                id: "unconfigured",
                templateId: "",
                language: "Hindi",
                delay: 0,
                unit: "hours",
              },
            ],
            sendingWindow: { start: "09:00", end: "18:00", days: [1] },
            afterLast: { action: "stop", delay: 1, unit: "days" },
          },
          Closed: {
            enabled: false,
            steps: [],
            sendingWindow: { start: "09:00", end: "18:00", days: [1] },
            afterLast: { action: "stop", delay: 1, unit: "days" },
          },
          "Documents pending": {
            enabled: true,
            steps: [
              {
                id: "step-1",
                templateId: "template-1",
                language: "Hindi",
                delay: 2,
                unit: "days",
              },
            ],
            sendingWindow: {
              start: "09:00",
              end: "18:00",
              days: [1, 2, 3, 4, 5],
            },
            afterLast: { action: "task", delay: 1, unit: "days" },
          },
        },
      },
    ],
    campaigns: [
      {
        id: "campaign-1",
        name: "Home enquiries",
        product: "Home loan",
        objective: "Collect documents",
        status: "Paused",
        agentId: "agent-1",
        owner: "Advisor",
        audience: "Imported",
        leads: [
          {
            contactId: "customer-1",
            applicationId: "application-1",
            delivery: "Read",
            replied: true,
          },
        ],
        documentIds: ["document-1"],
        funnelId: "funnel-1",
        templateId: "template-1",
        schedule: "Now",
        createdAt: at,
      },
    ],
    tasks: [
      {
        id: "task-1",
        contactId: "customer-1",
        applicationId: "application-1",
        title: "Review documents",
        kind: "Documents",
        due: at,
        completed: true,
      },
    ],
    messages: [],
  };
}

function message(id: string, patch: Partial<LoanMessage> = {}): LoanMessage {
  return {
    id,
    contactId: "customer-1",
    text: "Hello",
    direction: "outbound",
    sender: "Advisor",
    at: "2026-09-22T10:00:00.000Z",
    ...patch,
  };
}
