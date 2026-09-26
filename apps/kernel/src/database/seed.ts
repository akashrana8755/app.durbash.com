import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import pg from "pg";

import { loadConfig, requireMigrationDatabaseUrl } from "../config/index.js";
import { indexKnowledgeEmbeddingsWithClient } from "./index-knowledge.js";
import { seedsDirectory } from "./paths.js";

export async function seed(databaseUrl: string): Promise<void> {
  const seedFiles = ["phase0.sql", "phase1.sql", "loan-workspace.sql"] as const;
  const scripts = await Promise.all(
    seedFiles.map((file) => readFile(`${seedsDirectory}/${file}`, "utf8")),
  );
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    for (const script of scripts) await client.query(script);
    await indexKnowledgeEmbeddingsWithClient(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
  process.stdout.write("seeded Phase 0 through Phase 12 fixtures\n");
}

function isMain(): boolean {
  const entry = process.argv[1];
  return (
    entry !== undefined &&
    path.resolve(entry) === fileURLToPath(import.meta.url)
  );
}

if (isMain()) {
  const config = loadConfig();
  await seed(requireMigrationDatabaseUrl(config));
}
