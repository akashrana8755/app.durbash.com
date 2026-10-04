import { createLoanApplication } from "../loan-server/application.js";
import { loadLoanServerConfig } from "../loan-server/config.js";
import { loadLoanRuntimeOptions } from "../loan-server/runtime-options.js";

try {
  const config = loadLoanServerConfig();
  const application = await createLoanApplication(
    config,
    undefined,
    loadLoanRuntimeOptions(config),
  );
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => process.exit(1), 180_000);
    deadline.unref();
    void application.close().then(
      () => clearTimeout(deadline),
      () => {
        process.exitCode = 1;
        application.http.log.error(
          { event_name: "loan_server.shutdown_failed" },
          "Loan server shutdown failed",
        );
      },
    );
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  try {
    await application.http.listen({ host: config.host, port: config.port });
  } catch {
    await application.close();
    throw new Error("Loan server listener failed");
  }
} catch {
  // Configuration and driver error objects can contain credentials. Never dump them.
  process.stderr.write(
    "Loan server startup failed; check the protected configuration and database readiness.\n",
  );
  process.exitCode = 1;
}
