import type { KernelApplication } from "../composition/index.js";
import {
  createApplication,
  createWorker,
  type WorkerApplication,
} from "../composition/index.js";
import {
  loadRuntimeConfigForMode,
  type KernelConfig,
} from "../config/index.js";

interface ShutdownLogger {
  error(bindings: object, message: string): void;
  fatal(bindings: object, message: string): void;
}

export async function startApi(
  config: KernelConfig = loadRuntimeConfigForMode("api"),
): Promise<KernelApplication> {
  requireProcessMode(config, "api");
  const application = await createApplication(config);

  try {
    await application.http.listen({ host: config.host, port: config.port });
  } catch (error) {
    await application.close();
    throw error;
  }
  application.http.log.info(
    { event_name: "kernel.started", port: config.port },
    "Durbash kernel started",
  );

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    application.http.log.info(
      { event_name: "kernel.stopping", signal },
      "Durbash kernel stopping",
    );
    application.beginDrain();
    await application.close();
  };

  registerShutdownHandlers(
    shutdown,
    application.http.log,
    config.runtime.shutdownTimeoutMs,
  );

  return application;
}

export async function startWorker(
  config: KernelConfig = loadRuntimeConfigForMode("worker"),
): Promise<WorkerApplication> {
  requireProcessMode(config, "worker");
  const worker = await createWorker(config);
  let stopping = false;
  const shutdown = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    worker.beginDrain();
    await worker.close();
  };
  registerShutdownHandlers(
    async () => shutdown(),
    worker.logger,
    config.runtime.shutdownTimeoutMs,
  );
  return worker;
}

export async function startAll(
  config: KernelConfig = loadRuntimeConfigForMode("all"),
): Promise<{
  readonly api: KernelApplication;
  readonly worker: WorkerApplication;
}> {
  requireProcessMode(config, "all");
  const api = await createApplication(config);
  let worker: WorkerApplication | undefined;
  try {
    worker = await createWorker(config);
    await api.http.listen({ host: config.host, port: config.port });
  } catch (error) {
    await Promise.allSettled([worker?.close(), api.close()]);
    throw error;
  }
  api.http.log.info(
    { event_name: "kernel.started", port: config.port, worker: true },
    "Durbash kernel and worker started",
  );

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    api.http.log.info(
      { event_name: "kernel.stopping", signal },
      "Durbash kernel stopping",
    );
    api.beginDrain();
    worker.beginDrain();
    await Promise.all([worker.close(), api.close()]);
  };
  registerShutdownHandlers(
    shutdown,
    api.http.log,
    config.runtime.shutdownTimeoutMs,
  );
  return { api, worker };
}

function requireProcessMode(
  config: KernelConfig,
  expected: KernelConfig["processMode"],
): void {
  if (config.processMode !== expected) {
    throw new Error(
      `The ${expected} entrypoint cannot start with process mode ${config.processMode}`,
    );
  }
}

function registerShutdownHandlers(
  shutdown: (signal: string) => Promise<void>,
  logger: ShutdownLogger,
  shutdownDeadlineMs: number,
): void {
  const handle = (signal: "SIGINT" | "SIGTERM"): void => {
    const deadline = setTimeout(() => {
      logger.fatal(
        { event_name: "kernel.shutdown_deadline_exceeded", signal },
        "Shutdown deadline exceeded",
      );
      process.exit(1);
    }, shutdownDeadlineMs);
    deadline.unref();

    void shutdown(signal).then(
      () => clearTimeout(deadline),
      (error: unknown) => {
        process.exitCode = 1;
        logger.error(
          { event_name: "kernel.shutdown_failed", signal, err: error },
          "Shutdown failed",
        );
        // Keep the deadline armed: a failed close can leave open handles and
        // must not make shutdown hang indefinitely.
      },
    );
  };

  process.once("SIGTERM", () => handle("SIGTERM"));
  process.once("SIGINT", () => handle("SIGINT"));
}
