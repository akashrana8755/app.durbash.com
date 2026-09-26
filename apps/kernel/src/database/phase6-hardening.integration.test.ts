import { KERNEL_MIGRATION_VERSION } from "../composition/schema-version.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  loadTestConfig,
  principalA,
  workspaceA,
} from "../testing/test-environment.js";

const config = loadTestConfig();
let owner: pg.Client;

describe("Phase 6 database hardening", () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: config.database.migrationUrl! });
    await owner.connect();
  });

  afterAll(async () => owner?.end());

  it("installs validated payload ceilings and product/operations indexes", async () => {
    const constraints = await owner.query<{
      conname: string;
      convalidated: boolean;
    }>(
      `SELECT candidate.conname, candidate.convalidated
         FROM pg_catalog.pg_constraint AS candidate
        WHERE candidate.conname IN (
          'jobs_payload_size_check',
          'outbox_events_payload_size_check'
        )
        ORDER BY candidate.conname`,
    );
    const indexes = await owner.query<{ indexname: string }>(
      `SELECT indexname
         FROM pg_catalog.pg_indexes
        WHERE indexname IN (
          'contacts_product_timeline_idx',
          'conversations_product_timeline_idx',
          'jobs_workspace_status_age_idx',
          'outbox_events_workspace_status_age_idx'
        )
        ORDER BY indexname`,
    );
    const version = await owner.query<{ version: number }>(
      "SELECT max(version)::integer AS version FROM platform.schema_migrations",
    );

    expect(constraints.rows).toEqual([
      { conname: "jobs_payload_size_check", convalidated: true },
      { conname: "outbox_events_payload_size_check", convalidated: true },
    ]);
    expect(indexes.rows.map((row) => row.indexname)).toEqual([
      "contacts_product_timeline_idx",
      "conversations_product_timeline_idx",
      "jobs_workspace_status_age_idx",
      "outbox_events_workspace_status_age_idx",
    ]);
    expect(version.rows[0]?.version).toBe(KERNEL_MIGRATION_VERSION);
  });

  it("rejects oversized job and event payloads at the storage boundary", async () => {
    const app = new pg.Client({ connectionString: config.database.url });
    await app.connect();
    const oversized = { value: "x".repeat(66_000) };
    try {
      await app.query("BEGIN");
      await app.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        principalA,
      ]);
      await expect(
        app.query(
          `INSERT INTO infra.jobs (
             workspace_id, queue_name, partition_key, job_type, payload
           ) VALUES ($1, 'foundation', 'phase6-size', 'foundation.noop', $2::jsonb)`,
          [workspaceA, JSON.stringify(oversized)],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await app.query("ROLLBACK");

      await app.query("BEGIN");
      await app.query("SELECT platform.set_tenant_context($1, $2)", [
        workspaceA,
        principalA,
      ]);
      await expect(
        app.query(
          `INSERT INTO infra.outbox_events (
             workspace_id, event_type, aggregate_type, aggregate_id,
             aggregate_version, trace_id, correlation_id, payload
           ) VALUES (
             $1, 'phase6.size_test', 'phase6', 'oversized', 1,
             '00000000-0000-7000-8000-000000000991',
             'phase6-payload-size', $2::jsonb
           )`,
          [workspaceA, JSON.stringify(oversized)],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await app.query("ROLLBACK");
    } finally {
      await app.query("ROLLBACK").catch(() => undefined);
      await app.end();
    }
  });
});
