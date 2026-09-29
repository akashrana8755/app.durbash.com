import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadTestConfig } from "../testing/test-environment.js";
import { securityDirectory } from "./paths.js";

const config = loadTestConfig();
const tenantA = randomUUID();
const tenantB = randomUUID();
const actorA = randomUUID();
const actorB = randomUUID();
const connectionA = randomUUID();
const connectionB = randomUUID();
const encryptedFixture =
  "synthetic-encrypted-envelope-preserved-for-retired-connection";
const table = "loan.whatsapp_cloud_retired_connections";
let owner: pg.Client;
let app: pg.Client;
let worker: pg.Client;
let auditSql: string;

async function snapshot(
  client: pg.Client,
  workspace: string,
  principal: string,
  connection = randomUUID(),
  enabled = false,
  enabledAt: string | null = null,
) {
  return client.query(
    `INSERT INTO ${table}(
       workspace_id,connection_id,revision,phone_number_id,waba_id,app_id,
       encrypted_credentials,token_last4,campaign_ids,updated_by_principal_id,
       retired_by_principal_id,enabled,enabled_at,validation_success,webhook_verified_at
     ) VALUES($1,$2,7,'123','234','345',$3,'1234',ARRAY['reserved-campaign'],$4,$4,$5,$6,true,clock_timestamp())
     RETURNING connection_id`,
    [workspace, connection, encryptedFixture, principal, enabled, enabledAt],
  );
}

async function asTenant<T>(
  client: pg.Client,
  action: () => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT platform.set_tenant_context($1,$2)", [
      tenantA,
      actorA,
    ]);
    return await action();
  } finally {
    await client.query("ROLLBACK");
  }
}

describe("Retired WhatsApp connection database security", () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: config.database.migrationUrl! });
    app = new pg.Client({ connectionString: config.database.url });
    worker = new pg.Client({ connectionString: config.database.workerUrl });
    await Promise.all([owner.connect(), app.connect(), worker.connect()]);
    await owner.query("SET ROLE durbash_owner");
    for (const [workspace, principal] of [
      [tenantA, actorA],
      [tenantB, actorB],
    ]) {
      await owner.query(
        "INSERT INTO platform.workspaces(workspace_id,slug,display_name) VALUES($1::uuid,$1::text,'Retired connection security fixture')",
        [workspace],
      );
      await owner.query(
        "INSERT INTO iam.principals(principal_id,principal_type,identity_provider,external_subject,display_name) VALUES($1::uuid,'HUMAN','retired-cloud-test',$1::text,'Fixture owner')",
        [principal],
      );
      await owner.query(
        "INSERT INTO iam.workspace_memberships(workspace_id,principal_id,role,permissions) VALUES($1,$2,'OWNER',ARRAY['loan:read','loan:write','staff:owner'])",
        [workspace, principal],
      );
    }
    await snapshot(owner, tenantA, actorA, connectionA);
    await snapshot(owner, tenantA, actorA);
    await snapshot(owner, tenantB, actorB, connectionB);
    auditSql = await readFile(`${securityDirectory}/catalog-audit.sql`, "utf8");
  });

  afterAll(async () => {
    try {
      if (owner) {
        await owner.query("ROLLBACK");
        await owner.query(
          "DELETE FROM platform.workspaces WHERE workspace_id=ANY($1::uuid[])",
          [[tenantA, tenantB]],
        );
        await owner.query(
          "DELETE FROM iam.principals WHERE principal_id=ANY($1::uuid[])",
          [[actorA, actorB]],
        );
      }
    } finally {
      await Promise.all([owner?.end(), app?.end(), worker?.end()]);
    }
  });

  it("retains several original account snapshots without making other tenants visible", async () => {
    await asTenant(app, async () => {
      const visible = await app.query(
        `SELECT workspace_id,encrypted_credentials,campaign_ids,enabled,enabled_at FROM ${table}`,
      );
      expect(visible.rowCount).toBe(2);
      for (const row of visible.rows)
        expect(row).toEqual({
          workspace_id: tenantA,
          encrypted_credentials: encryptedFixture,
          campaign_ids: ["reserved-campaign"],
          enabled: false,
          enabled_at: null,
        });
      const foreign = await app.query(
        `SELECT connection_id FROM ${table} WHERE connection_id=$1`,
        [connectionB],
      );
      expect(foreign.rowCount).toBe(0);
      await expect(snapshot(app, tenantA, actorA)).resolves.toMatchObject({
        rowCount: 1,
      });
    });
    expect((await app.query(`SELECT 1 FROM ${table}`)).rowCount).toBe(0);
  });

  it("rejects foreign-tenant inserts even for an authenticated application session", async () => {
    await asTenant(app, async () => {
      await expect(snapshot(app, tenantB, actorB)).rejects.toMatchObject({
        code: "42501",
      });
    });
  });

  it("keeps connection IDs globally unique across archived tenants", async () => {
    await expect(
      snapshot(owner, tenantB, actorB, connectionA),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it.each([
    `UPDATE ${table} SET campaign_ids='{}' WHERE connection_id=$1`,
    `DELETE FROM ${table} WHERE connection_id=$1`,
  ])("denies application mutation: %s", async (query) => {
    await asTenant(app, async () => {
      await expect(app.query(query, [connectionA])).rejects.toMatchObject({
        code: "42501",
      });
    });
  });

  it("gives the worker no access to retired encrypted credentials", async () => {
    const privileges = await owner.query<{ allowed: boolean }>(
      `SELECT pg_catalog.has_table_privilege('durbash_worker',$1,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS allowed`,
      [table],
    );
    expect(privileges.rows[0]?.allowed).toBe(false);
    await asTenant(worker, async () => {
      await expect(
        worker.query(`SELECT 1 FROM ${table}`),
      ).rejects.toMatchObject({
        code: "42501",
      });
    });
  });

  it.each([true, false])(
    "rejects activation state on retired snapshots when enabled=%s",
    async (enabled) => {
      await asTenant(app, async () => {
        await expect(
          snapshot(
            app,
            tenantA,
            actorA,
            randomUUID(),
            enabled,
            new Date().toISOString(),
          ),
        ).rejects.toMatchObject({
          code: "23514",
          constraint: "whatsapp_cloud_retired_disabled",
        });
      });
    },
  );

  it("passes the complete catalog audit with the archive's restricted grants", async () => {
    await owner.query(auditSql);
  });

  it.each<[string, RegExp]>([
    [
      `GRANT UPDATE ON ${table} TO durbash_app`,
      /Retired WhatsApp connections must be append-only/,
    ],
    [
      `GRANT UPDATE(campaign_ids) ON ${table} TO durbash_app`,
      /Retired WhatsApp connections must be append-only/,
    ],
    [
      `GRANT SELECT ON ${table} TO durbash_worker`,
      /Retired WhatsApp connections must be append-only/,
    ],
    [
      `ALTER TABLE ${table} DROP CONSTRAINT whatsapp_cloud_retired_disabled`,
      /Retired WhatsApp connections must remain disabled/,
    ],
    [
      `ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`,
      /ENABLE and FORCE RLS/,
    ],
  ])("detects unsafe archive catalog changes: %s", async (query, message) => {
    await owner.query("BEGIN");
    try {
      await owner.query(query);
      await expect(owner.query(auditSql)).rejects.toThrow(message);
    } finally {
      await owner.query("ROLLBACK");
    }
  });
});
