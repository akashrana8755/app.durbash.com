import type { KernelConfig } from "../config/index.js";
import { loadConfig } from "../config/index.js";

export const workspaceA = "00000000-0000-7000-8000-000000000001";
export const workspaceB = "00000000-0000-7000-8000-000000000002";
export const principalA = "00000000-0000-7000-8000-000000000101";
export const principalB = "00000000-0000-7000-8000-000000000102";
export const agentA = "00000000-0000-7000-8000-000000000201";
export const agentB = "00000000-0000-7000-8000-000000000202";

export function loadTestConfig(
  overrides: NodeJS.ProcessEnv = {},
): KernelConfig {
  return loadConfig({
    NODE_ENV: "test",
    DATABASE_URL:
      process.env["TEST_DATABASE_URL"] ??
      "postgres://durbash_app:durbash_app_dev@localhost:5432/durbash",
    WORKER_DATABASE_URL:
      process.env["TEST_WORKER_DATABASE_URL"] ??
      "postgres://durbash_worker:durbash_worker_dev@localhost:5432/durbash",
    MIGRATION_DATABASE_URL:
      process.env["TEST_MIGRATION_DATABASE_URL"] ??
      "postgres://durbash_migrator:durbash_migrator_dev@localhost:5432/durbash",
    DEV_JWT_SECRET: "test-only-secret-that-is-at-least-thirty-two-bytes",
    DEV_JWT_ISSUER: "durbash-test",
    DEV_JWT_AUDIENCE: "durbash-kernel-test",
    INTERNAL_HARNESS_ENABLED: "true",
    KERNEL_WORKER_ENABLED: "true",
    OUTBOX_DISPATCHER_ENABLED: "true",
    LOG_LEVEL: "fatal",
    LOG_PRETTY: "false",
    ...overrides,
  });
}
