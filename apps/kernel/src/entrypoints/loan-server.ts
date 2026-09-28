import { createLoanApplication } from "../loan-server/application.js";
import { loadLoanServerConfig } from "../loan-server/config.js";
import { loadLoanStaffConfig } from "../loan-staff/config.js";
import { loadLoanAiProviderConfig } from "../loan-ai-provider/config.js";
import { loadLoanWhatsappCloudConfig } from "../loan-whatsapp-cloud/config.js";
import { loadLoanResponseModelConfig } from "../loan-response/model.js";
import { loadLoanDocumentExtractionConfig } from "../loan-documents/extraction-config.js";
import { isAbsolute } from "node:path";

try {
  const config = loadLoanServerConfig();
  const staff = loadLoanStaffConfig();
  const cloudRuntime = process.env["LOAN_WHATSAPP_CLOUD_ENABLED"] === "true";
  const response = cloudRuntime ? loadLoanResponseModelConfig() : undefined;
  const extraction = cloudRuntime
    ? loadLoanDocumentExtractionConfig()
    : undefined;
  const directory = cloudRuntime
    ? process.env["LOAN_DOCUMENT_STORAGE_DIR"]
    : undefined;
  if (
    directory &&
    (!isAbsolute(directory) ||
      /(?:^|\/)(?:public|static)(?:\/|$)/u.test(directory))
  )
    throw new Error(
      "Cloud files require an absolute private storage directory",
    );
  if (
    cloudRuntime &&
    (!staff || !config.automationPrincipalId || !response || !directory)
  )
    throw new Error(
      "Cloud messaging requires staff, automation identity, response model and private files",
    );
  const application = await createLoanApplication(config, undefined, {
    ...(staff
      ? {
          staff,
          aiProvider: loadLoanAiProviderConfig(),
          whatsappCloud: loadLoanWhatsappCloudConfig(),
        }
      : {}),
    ...(response ? { response } : {}),
    ...(extraction ? { extraction } : {}),
    ...(directory ? { documents: { storageDirectory: directory } } : {}),
  });
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => process.exit(1), 35_000);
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
