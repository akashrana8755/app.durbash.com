#!/usr/bin/env -S node --import tsx

import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  GovernedLlmGateway,
  OpenAiResponsesProvider,
  OPENAI_RESPONSES_OUTPUT_CONTRACT_VERSION,
  ValidatedLlmGateway,
  type LlmGateway,
} from "@durbash/llm";

import {
  resolveLiveModelEvaluationArtifactPath,
  validateLiveModelEvaluationArtifactPath,
  writeLiveModelEvaluationArtifact,
} from "./live-model-evaluation-artifact.js";
import {
  authorizeLiveModelEvaluation,
  LiveModelEvaluationBudgetError,
  LiveModelEvaluationCancelledError,
  LiveModelEvaluationConfigurationError,
  runLiveModelEvaluation,
  validateLiveModelEvaluationSourceRevision,
  type LiveModelEvaluationConfig,
  type LiveModelEvaluationReport,
} from "./live-model-evaluation.js";
import { resolveLiveModelEvaluationSourceRevision } from "./live-model-source-provenance.js";

const LIVE_EVALUATION_RATE_WINDOW_MS = 3_600_000;

export interface LiveModelEvaluationCommandIo {
  stdout(message: string): void;
  stderr(message: string): void;
}

export interface LiveModelEvaluationCommandDependencies {
  createGateway(config: LiveModelEvaluationConfig): LlmGateway;
  resolveSourceRevision(env: NodeJS.ProcessEnv): Promise<string>;
  resolveArtifactPath(env: NodeJS.ProcessEnv): string;
  validateArtifactPath(outputPath: string): Promise<void>;
  writeArtifact(
    report: LiveModelEvaluationReport,
    outputPath: string,
  ): Promise<void>;
}

const DEFAULT_IO: LiveModelEvaluationCommandIo = {
  stdout: (message) => process.stdout.write(message),
  stderr: (message) => process.stderr.write(message),
};

function createLiveEvaluationGateway(
  config: LiveModelEvaluationConfig,
): LlmGateway {
  const provider = new OpenAiResponsesProvider({
    apiKey: config.apiKey,
    project: config.projectId,
    region: config.region,
    maxRawResponseBytes: 262_144,
  });
  const validationOptions = {
    allowedProvider: "openai",
    allowedModel: config.model,
    allowedOutputContractVersion: OPENAI_RESPONSES_OUTPUT_CONTRACT_VERSION,
    maxRequestBytes: 262_144,
    maxResponseBytes: 262_144,
    maxProviderInvocationIdBytes: 512,
    maxFinalTextBytes: 16_384,
    maxToolDefinitions: 1,
    maxToolCalls: 1,
    maxToolArgumentBytes: 8_192,
  } as const;
  const validatedProvider = new ValidatedLlmGateway(
    provider,
    validationOptions,
  );
  const governed = new GovernedLlmGateway(validatedProvider, {
    maxConcurrentInvocations: 1,
    rateLimitWindowMs: LIVE_EVALUATION_RATE_WINDOW_MS,
    maxRequestsPerWindow: config.maxRequests,
    maxOutputTokensPerWindow: config.maxTotalOutputTokens,
    circuitBreakerFailureThreshold: Math.min(3, config.maxRequests),
    circuitBreakerCooldownMs: 30_000,
  });
  return new ValidatedLlmGateway(governed, validationOptions);
}

const DEFAULT_DEPENDENCIES: LiveModelEvaluationCommandDependencies = {
  createGateway: createLiveEvaluationGateway,
  resolveSourceRevision: (env) => resolveLiveModelEvaluationSourceRevision(env),
  resolveArtifactPath: (env) => resolveLiveModelEvaluationArtifactPath(env),
  validateArtifactPath: (outputPath) =>
    validateLiveModelEvaluationArtifactPath(outputPath),
  writeArtifact: (report, outputPath) =>
    writeLiveModelEvaluationArtifact(report, outputPath),
};

export function loadLiveModelEvaluationEnvironment(
  processEnvironment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  // Paid evaluation authorization must be ephemeral and command-scoped. In
  // particular, never inherit stale opt-ins, credentials, or budgets from the
  // repository's ignored `.env` file.
  return { ...processEnvironment };
}

/** Dedicated live-only command. It is intentionally not called by eval:smoke. */
export async function main(
  env: NodeJS.ProcessEnv = loadLiveModelEvaluationEnvironment(),
  dependencies: LiveModelEvaluationCommandDependencies = DEFAULT_DEPENDENCIES,
  io: LiveModelEvaluationCommandIo = DEFAULT_IO,
): Promise<number> {
  try {
    const config = authorizeLiveModelEvaluation(env);
    const artifactPath = dependencies.resolveArtifactPath(env);
    await dependencies.validateArtifactPath(artifactPath);
    const sourceRevision = validateLiveModelEvaluationSourceRevision(
      await dependencies.resolveSourceRevision(env),
    );
    const gateway = dependencies.createGateway(config);
    const report = await runLiveModelEvaluation(config, gateway, {
      sourceRevision,
    });
    const reattestedSourceRevision = validateLiveModelEvaluationSourceRevision(
      await dependencies.resolveSourceRevision(env),
    );
    if (reattestedSourceRevision !== sourceRevision) {
      throw new LiveModelEvaluationConfigurationError(
        "Live model evaluation source identity changed during execution",
      );
    }
    await dependencies.writeArtifact(report, artifactPath);
    io.stdout(
      `Live model evaluation ${report.status}; logical cases ${report.aggregates.logicalRequestsEvaluated}; provider attempts ${report.aggregates.providerRequestsAttempted}; estimated cost ${report.aggregates.cost.estimatedMicroUsd} micro-USD; safe aggregate artifact written\n`,
    );
    return report.status === "PASS" ? 0 : 1;
  } catch (error) {
    if (
      error instanceof LiveModelEvaluationConfigurationError ||
      error instanceof LiveModelEvaluationBudgetError ||
      error instanceof LiveModelEvaluationCancelledError
    ) {
      io.stderr(`${error.message}\n`);
    } else {
      io.stderr("Live model evaluation failed safely\n");
    }
    return 2;
  }
}

const invokedPath =
  process.argv[1] === undefined
    ? undefined
    : pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedPath === import.meta.url) {
  process.exitCode = await main();
}
