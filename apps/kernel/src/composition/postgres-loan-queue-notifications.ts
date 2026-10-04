import pg from "pg";

/** Notification is an acceleration hint. Durable polling always remains active. */
export async function listenForLoanWork(
  databaseUrl: string,
  workspaceId: string,
  wake: () => void,
  onError: () => void,
): Promise<() => Promise<void>> {
  const client = new pg.Client({
    connectionString: databaseUrl,
    application_name: "durbash-loan-queue-listener",
    connectionTimeoutMillis: 5000,
  });
  client.on("error", onError);
  client.on("notification", (event) => {
    if (event.channel === "loan_inbound_ready" && event.payload === workspaceId)
      wake();
  });
  try {
    await client.connect();
    await client.query("LISTEN loan_inbound_ready");
  } catch {
    onError();
    await client.end().catch(() => undefined);
  }
  return () => client.end().catch(() => undefined);
}
