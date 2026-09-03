import pg from "pg";

export async function clearReliabilityFixtures(
  migrationUrl: string,
  workspaceId: string,
): Promise<void> {
  const client = new pg.Client({ connectionString: migrationUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    for (const table of [
      "audit.audit_events",
      "infra.inbox_receipts",
      "infra.outbox_events",
      "infra.jobs",
      "infra.idempotency_keys",
    ]) {
      await client.query(`DELETE FROM ${table} WHERE workspace_id = $1`, [
        workspaceId,
      ]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}
