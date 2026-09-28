import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadTestConfig } from "../testing/test-environment.js";

const config = loadTestConfig();
let owner: pg.Client;
let app: pg.Client;
describe("curated knowledge database capabilities", () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: config.database.migrationUrl! });
    app = new pg.Client({ connectionString: config.database.url });
    await Promise.all([owner.connect(), app.connect()]);
    await owner.query("SET ROLE durbash_owner");
  });
  afterAll(async () => {
    await Promise.all([owner?.end(), app?.end()]);
  });
  it("forces tenant RLS and exposes raw drafts only to the application role", async () => {
    const result = await owner.query<{
      name: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      first_pk_column: string;
      app_read: boolean;
      app_delete: boolean;
      worker_read: boolean;
    }>(`
      SELECT c.relname AS name, c.relrowsecurity, c.relforcerowsecurity,
        (SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0] WHERE i.indrelid = c.oid AND i.indisprimary) AS first_pk_column,
        has_table_privilege('durbash_app', c.oid, 'SELECT') AS app_read,
        has_table_privilege('durbash_app', c.oid, 'DELETE') AS app_delete,
        has_table_privilege('durbash_worker', c.oid, 'SELECT') AS worker_read
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='knowledge' AND c.relname IN ('curated_documents','curated_versions','curated_qas') ORDER BY name`);
    expect(result.rows).toHaveLength(3);
    for (const row of result.rows)
      expect(row).toMatchObject({
        relrowsecurity: true,
        relforcerowsecurity: true,
        first_pk_column: "workspace_id",
        app_read: true,
        app_delete: false,
        worker_read: false,
      });
  });
  it("does not grant broad agent updates or destructive assignment privileges", async () => {
    const result = await owner.query<{
      revoke: boolean;
      assign: boolean;
      remove: boolean;
      edit_agent: boolean;
      rewrite_artifact: boolean;
    }>(`SELECT
      has_column_privilege('durbash_app','knowledge.agent_knowledge_bases','revoked_at','UPDATE') AS revoke,
      has_table_privilege('durbash_app','knowledge.agent_knowledge_bases','INSERT') AS assign,
      has_table_privilege('durbash_app','knowledge.agent_knowledge_bases','DELETE') AS remove,
      has_table_privilege('durbash_app','agent.agents','UPDATE') AS edit_agent,
      has_table_privilege('durbash_worker','knowledge.curated_versions','UPDATE') AS rewrite_artifact`);
    expect(result.rows[0]).toEqual({
      revoke: true,
      assign: true,
      remove: false,
      edit_agent: false,
      rewrite_artifact: false,
    });
  });
  it("returns no curation records to an unscoped runtime session", async () => {
    for (const table of [
      "curated_documents",
      "curated_versions",
      "curated_qas",
    ]) {
      const result = await app.query<{ count: number }>(
        `SELECT count(*)::integer AS count FROM knowledge.${table}`,
      );
      expect(result.rows[0]?.count).toBe(0);
    }
  });
});
