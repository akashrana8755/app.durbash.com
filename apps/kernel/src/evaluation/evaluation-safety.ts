import { parse } from "pg-connection-string";

const authorizationMarker = Symbol("kernel-evaluation-authorization");
const localHosts = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

interface EvaluationDatabaseTopology {
  readonly applicationUrl: string;
  readonly evaluationUrl: string;
  readonly migrationUrl: string;
  readonly workerUrl: string;
}

interface SafeEvaluationTarget {
  readonly endpoint: string;
}

export interface KernelEvaluationAuthorization {
  readonly databaseUrl: string;
  readonly [authorizationMarker]: true;
}

function safeEvaluationTarget(
  databaseUrl: string,
  expectedUser: "durbash_app" | "durbash_migrator" | "durbash_worker",
): SafeEvaluationTarget {
  try {
    const parsedUrl = new URL(databaseUrl);
    const parsed = parse(databaseUrl);
    const port = Number(parsed.port);
    if (
      (parsedUrl.protocol !== "postgres:" &&
        parsedUrl.protocol !== "postgresql:") ||
      [...parsedUrl.searchParams].length !== 0 ||
      parsedUrl.hash !== "" ||
      parsed.database !== "durbash" ||
      parsed.user !== expectedUser ||
      typeof parsed.host !== "string" ||
      !localHosts.has(parsed.host) ||
      parsed.port === null ||
      parsed.port === undefined ||
      parsed.port === "" ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65_535
    ) {
      throw new Error("unsafe target");
    }
    return { endpoint: `${parsed.host.toLowerCase()}:${port}/durbash` };
  } catch {
    throw new Error(
      `Kernel evaluation requires a query-override-free loopback durbash URL for ${expectedUser}`,
    );
  }
}

export function assertSafeEvaluationTarget(databaseUrl: string): void {
  safeEvaluationTarget(databaseUrl, "durbash_migrator");
}

export function assertSafeEvaluationDatabaseTopology(
  topology: EvaluationDatabaseTopology,
): void {
  const targets = [
    safeEvaluationTarget(topology.applicationUrl, "durbash_app"),
    safeEvaluationTarget(topology.evaluationUrl, "durbash_migrator"),
    safeEvaluationTarget(topology.migrationUrl, "durbash_migrator"),
    safeEvaluationTarget(topology.workerUrl, "durbash_worker"),
  ];
  if (new Set(targets.map(({ endpoint }) => endpoint)).size !== 1) {
    throw new Error(
      "Kernel evaluation requires application, worker, migration, and evaluation URLs to target the same loopback durbash database",
    );
  }
}

export function authorizeKernelEvaluation(
  env: NodeJS.ProcessEnv,
): KernelEvaluationAuthorization {
  if (
    env["NODE_ENV"] !== "test" ||
    env["ALLOW_KERNEL_EVALUATION_MUTATIONS"] !== "true"
  ) {
    throw new Error(
      "Kernel evaluation requires NODE_ENV=test and ALLOW_KERNEL_EVALUATION_MUTATIONS=true",
    );
  }
  const databaseUrl = env["EVALUATION_DATABASE_URL"];
  if (databaseUrl === undefined || databaseUrl.trim() === "") {
    throw new Error("Kernel evaluation requires EVALUATION_DATABASE_URL");
  }
  assertSafeEvaluationTarget(databaseUrl);
  return Object.freeze({
    databaseUrl,
    [authorizationMarker]: true as const,
  });
}

export function authorizedEvaluationDatabaseUrl(
  authorization: KernelEvaluationAuthorization,
): string {
  if (authorization[authorizationMarker] !== true) {
    throw new Error("Kernel evaluation authorization is invalid");
  }
  assertSafeEvaluationTarget(authorization.databaseUrl);
  return authorization.databaseUrl;
}
