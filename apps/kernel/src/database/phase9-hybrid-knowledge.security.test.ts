import { readFile } from "node:fs/promises";

import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  loadTestConfig,
  principalA,
  workspaceA,
  workspaceB,
} from "../testing/test-environment.js";
import { securityDirectory } from "./paths.js";

const config = loadTestConfig();
const SEEDED_CHUNK_ID = "10000000-0000-7000-8000-000000000531";
const PHASE_NINE_MODEL = "durbash-local-hash-embedding-v1";

let owner: pg.Client;
let app: pg.Client;
let worker: pg.Client;

describe("Phase 9 Knowledge embedding security", () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: config.database.migrationUrl! });
    app = new pg.Client({ connectionString: config.database.url });
    worker = new pg.Client({ connectionString: config.database.workerUrl });
    await Promise.all([owner.connect(), app.connect(), worker.connect()]);
  });

  afterAll(async () => {
    await Promise.all([owner?.end(), app?.end(), worker?.end()]);
  });

  it("denies every direct embedding capability to the application role", async () => {
    const privileges = await owner.query<{
      can_select: boolean;
      can_insert: boolean;
      can_update: boolean;
      can_delete: boolean;
    }>(
      `SELECT pg_catalog.has_table_privilege(
                'durbash_app', 'knowledge.chunk_embeddings', 'SELECT'
              ) AS can_select,
              pg_catalog.has_table_privilege(
                'durbash_app', 'knowledge.chunk_embeddings', 'INSERT'
              ) AS can_insert,
              pg_catalog.has_table_privilege(
                'durbash_app', 'knowledge.chunk_embeddings', 'UPDATE'
              ) AS can_update,
              pg_catalog.has_table_privilege(
                'durbash_app', 'knowledge.chunk_embeddings', 'DELETE'
              ) AS can_delete`,
    );
    expect(privileges.rows[0]).toEqual({
      can_select: false,
      can_insert: false,
      can_update: false,
      can_delete: false,
    });

    await app.query("BEGIN");
    await app.query("SELECT platform.set_tenant_context($1, $2)", [
      workspaceA,
      principalA,
    ]);
    try {
      await expect(
        app.query("SELECT 1 FROM knowledge.chunk_embeddings LIMIT 1"),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await app.query("ROLLBACK");
    }
  });

  it("lets the worker read only its tenant and never write embeddings", async () => {
    const privileges = await owner.query<{
      can_update_retrieval_runs: boolean;
    }>(
      `SELECT pg_catalog.has_table_privilege(
                'durbash_worker', 'knowledge.retrieval_runs', 'UPDATE'
              ) AS can_update_retrieval_runs`,
    );
    expect(privileges.rows[0]).toEqual({
      can_update_retrieval_runs: false,
    });

    await worker.query("BEGIN");
    await worker.query("SELECT platform.set_tenant_context($1, $2)", [
      workspaceA,
      principalA,
    ]);
    try {
      const own = await worker.query<{ workspace_id: string }>(
        `SELECT workspace_id::text AS workspace_id
           FROM knowledge.chunk_embeddings
          WHERE chunk_id = $1
            AND embedding_model_version = $2`,
        [SEEDED_CHUNK_ID, PHASE_NINE_MODEL],
      );
      const foreign = await worker.query(
        `SELECT 1
           FROM knowledge.chunk_embeddings
          WHERE workspace_id = $1
            AND chunk_id = $2
            AND embedding_model_version = $3`,
        [workspaceB, SEEDED_CHUNK_ID, PHASE_NINE_MODEL],
      );

      expect(own.rows).toEqual([{ workspace_id: workspaceA }]);
      expect(foreign.rowCount).toBe(0);
    } finally {
      await worker.query("ROLLBACK");
    }

    await worker.query("BEGIN");
    await worker.query("SELECT platform.set_tenant_context($1, $2)", [
      workspaceA,
      principalA,
    ]);
    try {
      await expect(
        worker.query(
          `INSERT INTO knowledge.chunk_embeddings (
             workspace_id, chunk_id, embedding_model_version,
             embedding_dimensions, content_hash, embedding
           ) SELECT workspace_id, chunk_id, 'phase9-worker-forbidden-v1',
                    96, $3, embedding
               FROM knowledge.chunk_embeddings
              WHERE workspace_id = $1
                AND chunk_id = $2
              LIMIT 1`,
          [workspaceA, SEEDED_CHUNK_ID, "a".repeat(64)],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await worker.query("ROLLBACK");
    }

    await worker.query("BEGIN");
    try {
      const withoutContext = await worker.query(
        "SELECT 1 FROM knowledge.chunk_embeddings",
      );
      expect(withoutContext.rowCount).toBe(0);
    } finally {
      await worker.query("ROLLBACK");
    }

    await worker.query("BEGIN");
    await worker.query("SELECT platform.set_tenant_context($1, $2)", [
      workspaceA,
      principalA,
    ]);
    try {
      await expect(
        worker.query(
          `UPDATE knowledge.retrieval_runs
              SET updated_at = updated_at
            WHERE workspace_id = $1`,
          [workspaceA],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await worker.query("ROLLBACK");
    }
  });

  it("makes the catalog audit detect Phase 9 index and grant drift", async () => {
    const auditSql = await readFile(
      `${securityDirectory}/catalog-audit.sql`,
      "utf8",
    );

    await owner.query("BEGIN");
    await owner.query("SET LOCAL ROLE durbash_owner");
    await owner.query("DROP INDEX knowledge.chunk_embeddings_lookup_idx");
    try {
      await expect(owner.query(auditSql)).rejects.toThrow(
        /embedding lookup index is missing or malformed/,
      );
    } finally {
      await owner.query("ROLLBACK");
    }

    await owner.query("BEGIN");
    await owner.query("SET LOCAL ROLE durbash_owner");
    await owner.query(
      `ALTER TABLE knowledge.retrieval_runs
         DROP CONSTRAINT retrieval_runs_version_identity_check,
         ADD CONSTRAINT retrieval_runs_version_identity_check
           CHECK (retrieval_policy_version > 0)`,
    );
    try {
      await expect(owner.query(auditSql)).rejects.toThrow(
        /Phase 9 retrieval checks are missing or unvalidated/,
      );
    } finally {
      await owner.query("ROLLBACK");
    }

    await owner.query("BEGIN");
    await owner.query("SET LOCAL ROLE durbash_owner");
    await owner.query(
      "GRANT SELECT ON knowledge.chunk_embeddings TO durbash_app",
    );
    try {
      await expect(owner.query(auditSql)).rejects.toThrow(
        /direct grants on knowledge\.chunk_embeddings for durbash_app/,
      );
    } finally {
      await owner.query("ROLLBACK");
    }
  });
});
