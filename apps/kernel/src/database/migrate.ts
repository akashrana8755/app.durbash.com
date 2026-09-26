import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import path from "node:path";

import pg from "pg";

import { loadConfig, requireMigrationDatabaseUrl } from "../config/index.js";
import { migrationsDirectory } from "./paths.js";
import { readMigrations } from "./sql-files.js";

interface AppliedMigration {
  version: number;
  name: string;
  checksum_sha256: string;
}

export async function migrate(
  databaseUrl: string,
  directory = migrationsDirectory,
): Promise<number> {
  const migrations = await readMigrations(directory);
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  let migrationLockHeld = false;

  try {
    // One session owns the migration stream at a time. The lock spans every
    // per-file transaction so two deployers cannot both observe a missing
    // ledger row and race the same DDL.
    await client.query(
      "SELECT pg_advisory_lock($1, $2)",
      [1_146_442_323, 1_297_040_466],
    );
    migrationLockHeld = true;
    for (const migration of migrations) {
      const ledgerExists = await client.query<{ ledger: string | null }>(
        "SELECT to_regclass('platform.schema_migrations')::text AS ledger",
      );
      const existing =
        ledgerExists.rows[0]?.ledger === null
          ? undefined
          : (
              await client.query<AppliedMigration>(
                `SELECT version, name, checksum_sha256
                 FROM platform.schema_migrations
                 WHERE version = $1`,
                [migration.version],
              )
            ).rows[0];

      if (existing !== undefined) {
        if (
          existing.name !== migration.name ||
          existing.checksum_sha256 !== migration.checksum
        ) {
          throw new Error(
            `Migration ${migration.version} was modified after it was applied`,
          );
        }
        continue;
      }

      const startedAt = performance.now();
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL ROLE durbash_owner");
        await client.query(migration.sql);
        const executionMs = Math.max(
          0,
          Math.round(performance.now() - startedAt),
        );
        await client.query(
          `INSERT INTO platform.schema_migrations
             (version, name, checksum_sha256, execution_ms)
           VALUES ($1, $2, $3, $4)`,
          [migration.version, migration.name, migration.checksum, executionMs],
        );
        await client.query("COMMIT");
        process.stdout.write(`applied ${migration.name}\n`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    if (migrationLockHeld) {
      try {
        await client.query(
          "SELECT pg_advisory_unlock($1, $2)",
          [1_146_442_323, 1_297_040_466],
        );
      } catch {
        // Ending the session releases the lock even if the connection failed.
      }
    }
    await client.end();
  }

  return migrations.at(-1)?.version ?? 0;
}

function isMain(): boolean {
  const entry = process.argv[1];
  return (
    entry !== undefined &&
    // A dedicated deployment bundle imports this runner. import.meta.url
    // then belongs to that bundle, so only the original migration CLI may
    // auto-execute the development configuration loader below.
    /^migrate\.(?:ts|js|mjs|cjs)$/.test(path.basename(entry)) &&
    path.resolve(entry) === fileURLToPath(import.meta.url)
  );
}

if (isMain()) {
  const config = loadConfig();
  await migrate(requireMigrationDatabaseUrl(config));
}
