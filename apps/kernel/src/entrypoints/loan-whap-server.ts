import { createLoanApplication } from "../loan-server/application.js";
import { loadLocalLoanWhatsappServerConfig } from "../loan-whatsapp/local-server-config.js";
import { loadLoanStaffConfig } from "../loan-staff/config.js";
import { loadLoanAiProviderConfig } from "../loan-ai-provider/config.js";
import { loadLoanWhatsappCloudConfig } from "../loan-whatsapp-cloud/config.js";
import { loadLoanWorkerConfig } from "../loan-server/worker-config.js";
import { loadLoanObservabilityConfig } from "../loan-observability/config.js";

try {
  const config = loadLocalLoanWhatsappServerConfig();
  const staff = loadLoanStaffConfig();
  const application = await createLoanApplication(
    config.server,
    config.whatsapp,
    {
      observability: loadLoanObservabilityConfig(),
      workers: loadLoanWorkerConfig(),
      ...(staff
        ? {
            staff,
            aiProvider: loadLoanAiProviderConfig(),
            whatsappCloud: loadLoanWhatsappCloudConfig(),
          }
        : {}),
      ...(config.response === undefined ? {} : { response: config.response }),
      ...(config.extraction === undefined
        ? {}
        : { extraction: config.extraction }),
      ...(config.documents === undefined
        ? {}
        : { documents: config.documents }),
    },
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
      },
    );
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  try {
    await application.http.listen({
      host: config.server.host,
      port: config.server.port,
    });
  } catch {
    await application.close();
    throw new Error("Local listener failed");
  }
} catch {
  process.stderr.write(
    "Local Whap loan server startup failed; check protected local configuration and schema readiness.\n",
  );
  process.exitCode = 1;
}
