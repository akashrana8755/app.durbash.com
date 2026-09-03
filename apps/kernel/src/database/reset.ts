import pg from "pg";

import { loadConfig, requireMigrationDatabaseUrl } from "../config/index.js";
import { migrate } from "./migrate.js";
import { assertSafeResetTarget } from "./reset-safety.js";
import { seed } from "./seed.js";

const schemas = [
  "evaluation",
  "context_engine",
  "tool_runtime",
  "agent_runtime",
  "audit",
  "infra",
  "tools",
  "knowledge",
  "memory",
  "crm",
  "conversation",
  "agent",
  "iam",
  "platform",
] as const;

async function reset(databaseUrl: string): Promise<void> {
  assertSafeResetTarget(databaseUrl);

  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    for (const schema of schemas) {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

const config = loadConfig();
if (config.environment === "production") {
  throw new Error("db:reset is disabled in production");
}
if (process.env["ALLOW_DATABASE_RESET"] !== "true") {
  throw new Error("db:reset requires ALLOW_DATABASE_RESET=true");
}
const migrationUrl = requireMigrationDatabaseUrl(config);
await reset(migrationUrl);
await migrate(migrationUrl);
await seed(migrationUrl);
