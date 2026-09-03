import { readFile } from "node:fs/promises";

import pg from "pg";

import { loadConfig, requireMigrationDatabaseUrl } from "../config/index.js";
import { securityDirectory } from "./paths.js";

export async function audit(databaseUrl: string): Promise<void> {
  const sql = await readFile(`${securityDirectory}/catalog-audit.sql`, "utf8");
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
  process.stdout.write("database security catalog audit passed\n");
}

const config = loadConfig();
await audit(requireMigrationDatabaseUrl(config));
