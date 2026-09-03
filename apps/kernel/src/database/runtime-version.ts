import pg from "pg";

export interface DatabaseRuntimeVersion {
  readonly postgres_server_version: string;
  readonly pgvector_extension_version: string;
}

/** Reads exact database versions at the infrastructure boundary. */
export async function readDatabaseRuntimeVersion(
  databaseUrl: string,
): Promise<DatabaseRuntimeVersion> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const result = await client.query<{
      pgvector_extension_version: string | null;
      postgres_server_version: string;
    }>(`
      SELECT
        current_setting('server_version') AS postgres_server_version,
        (
          SELECT extversion
          FROM pg_catalog.pg_extension
          WHERE extname = 'vector'
        ) AS pgvector_extension_version
    `);
    const row = result.rows[0];
    if (row === undefined || row.pgvector_extension_version === null) {
      throw new Error(
        "Kernel evaluation requires an installed pgvector extension version",
      );
    }
    return {
      postgres_server_version: row.postgres_server_version,
      pgvector_extension_version: row.pgvector_extension_version,
    };
  } finally {
    await client.end();
  }
}
