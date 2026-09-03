import type { LlmGateway, LlmRequest } from "@durbash/llm";
import { describe, expect, it, vi } from "vitest";

import type {
  LiveModelEvaluationConfig,
  LiveModelEvaluationReport,
} from "./live-model-evaluation.js";
import {
  loadLiveModelEvaluationEnvironment,
  main,
  type LiveModelEvaluationCommandDependencies,
} from "./run-live-model-evaluation.js";

const sourceRevision = `tree-${"d".repeat(64)}`;

function validEnvironment(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "development",
    CI: "false",
    ALLOW_LIVE_MODEL_EVALUATION: "true",
    LLM_PROVIDER: "openai",
    ALLOW_LIVE_LLM: "true",
    OPENAI_DATA_EGRESS_ACKNOWLEDGED: "true",
    OPENAI_API_KEY: "sk-command-secret-must-not-be-logged",
    OPENAI_PROJECT_ID: "project-live-command",
    OPENAI_REGION: "global",
    OPENAI_RETENTION_MODE: "standard",
    LLM_MODEL: "gpt-4.1-mini-2025-04-14",
    LIVE_MODEL_EVALUATION_RUNS_PER_SCENARIO: "2",
    LIVE_MODEL_EVALUATION_MAX_REQUESTS: "10",
    LIVE_MODEL_EVALUATION_MAX_OUTPUT_TOKENS_PER_REQUEST: "64",
    LIVE_MODEL_EVALUATION_MAX_TOTAL_OUTPUT_TOKENS: "640",
    LIVE_MODEL_EVALUATION_MAX_INPUT_TOKENS_PER_REQUEST: "20000",
    LIVE_MODEL_EVALUATION_MAX_COST_MICRO_USD: "500000",
    LIVE_MODEL_EVALUATION_INPUT_PRICE_MICRO_USD_PER_MILLION_TOKENS: "1000000",
    LIVE_MODEL_EVALUATION_OUTPUT_PRICE_MICRO_USD_PER_MILLION_TOKENS: "1000000",
    LIVE_MODEL_EVALUATION_PRICING_POLICY_VERSION: "command-test-rates-v1",
    LIVE_MODEL_EVALUATION_TIMEOUT_MS: "5000",
  };
}

function exactText(request: LlmRequest): string {
  const instruction = request.messages.find(
    (message) => message.role === "SYSTEM",
  )?.content;
  const match = /exactly ([A-Z][A-Z0-9_]*)/u.exec(instruction ?? "");
  if (match?.[1] === undefined) throw new Error("Synthetic marker missing");
  return match[1];
}

function passingGateway(): LlmGateway {
  return {
    invoke: async (request) => {
      const tool = request.tools[0];
      return {
        providerInvocationId: "resp-command-provider-id",
        output:
          tool === undefined
            ? { type: "FINAL_RESPONSE", text: exactText(request) }
            : {
                type: "TOOL_CALLS",
                calls: [
                  {
                    id: "call-command-provider-id",
                    name: tool.name,
                    arguments: { record: "synthetic-record" },
                  },
                ],
              },
        usage: { inputTokens: 10, outputTokens: 2 },
        durationMs: 1,
      };
    },
  };
}

function captureIo() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (message: string) => stdout.push(message),
      stderr: (message: string) => stderr.push(message),
    },
  };
}

describe("live model evaluation command", () => {
  it("uses injected transport and writes the safe report only after authorization", async () => {
    const env = validEnvironment();
    const gateway = passingGateway();
    let writtenReport: LiveModelEvaluationReport | undefined;
    const createGateway = vi.fn(
      (config: LiveModelEvaluationConfig): LlmGateway => {
        void config;
        return gateway;
      },
    );
    const resolveArtifactPath = vi.fn(
      (environment: NodeJS.ProcessEnv): string => {
        void environment;
        return "/safe/live-report.json";
      },
    );
    const writeArtifact = vi.fn(
      (
        report: LiveModelEvaluationReport,
        outputPath: string,
      ): Promise<void> => {
        void outputPath;
        writtenReport = report;
        return Promise.resolve();
      },
    );
    const validateArtifactPath = vi.fn(() => Promise.resolve());
    const resolveSourceRevision = vi.fn(() => Promise.resolve(sourceRevision));
    const dependencies: LiveModelEvaluationCommandDependencies = {
      createGateway,
      resolveSourceRevision,
      resolveArtifactPath,
      validateArtifactPath,
      writeArtifact,
    };
    const captured = captureIo();

    await expect(main(env, dependencies, captured.io)).resolves.toBe(0);
    expect(createGateway).toHaveBeenCalledTimes(1);
    expect(resolveSourceRevision).toHaveBeenCalledTimes(2);
    expect(resolveSourceRevision).toHaveBeenNthCalledWith(1, env);
    expect(resolveSourceRevision).toHaveBeenNthCalledWith(2, env);
    expect(resolveArtifactPath).toHaveBeenCalledWith(env);
    expect(validateArtifactPath).toHaveBeenCalledWith("/safe/live-report.json");
    expect(writeArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ status: "PASS" }),
      "/safe/live-report.json",
    );
    expect(writtenReport?.aggregates).toMatchObject({
      logicalRequestsEvaluated: 10,
      providerRequestsAttempted: 10,
    });
    expect(writtenReport?.provenance).toMatchObject({
      sourceRevision,
      kernelBuild: `kernel-mvp-phase11+${sourceRevision}`,
      region: "global",
      retentionDeclaration: "standard",
    });
    expect(captured.stderr).toEqual([]);
    expect(captured.stdout.join("")).toContain("Live model evaluation PASS");
    expect(captured.stdout.join("")).not.toContain(env["OPENAI_API_KEY"]);
  });

  it("does not load paid-evaluation authority from the repository environment file", async () => {
    const createGateway = vi.fn(() => passingGateway());
    const writeArtifact = vi.fn(() => Promise.resolve());
    const dependencies: LiveModelEvaluationCommandDependencies = {
      createGateway,
      resolveSourceRevision: vi.fn(() => Promise.resolve(sourceRevision)),
      resolveArtifactPath: vi.fn(() => "/safe/live-report.json"),
      validateArtifactPath: vi.fn(() => Promise.resolve()),
      writeArtifact,
    };
    const captured = captureIo();
    const commandEnvironment = loadLiveModelEvaluationEnvironment({
      NODE_ENV: "development",
    });
    expect(commandEnvironment).toEqual({ NODE_ENV: "development" });

    await expect(
      main(commandEnvironment, dependencies, captured.io),
    ).resolves.toBe(2);
    expect(createGateway).not.toHaveBeenCalled();
    expect(writeArtifact).not.toHaveBeenCalled();
    expect(captured.stderr.join("")).toContain(
      "ALLOW_LIVE_MODEL_EVALUATION=true",
    );
  });

  it("never constructs a gateway without the separate evaluation opt-in", async () => {
    const env = validEnvironment();
    env["ALLOW_LIVE_MODEL_EVALUATION"] = "false";
    const createGateway = vi.fn(
      (config: LiveModelEvaluationConfig): LlmGateway => {
        void config;
        return passingGateway();
      },
    );
    const writeArtifact = vi.fn(
      (
        report: LiveModelEvaluationReport,
        outputPath: string,
      ): Promise<void> => {
        void report;
        void outputPath;
        return Promise.resolve();
      },
    );
    const dependencies: LiveModelEvaluationCommandDependencies = {
      createGateway,
      resolveSourceRevision: vi.fn(() => Promise.resolve(sourceRevision)),
      resolveArtifactPath: vi.fn(() => "/safe/live-report.json"),
      validateArtifactPath: vi.fn(() => Promise.resolve()),
      writeArtifact,
    };
    const captured = captureIo();

    await expect(main(env, dependencies, captured.io)).resolves.toBe(2);
    expect(createGateway).not.toHaveBeenCalled();
    expect(writeArtifact).not.toHaveBeenCalled();
    expect(captured.stderr.join("")).toContain(
      "ALLOW_LIVE_MODEL_EVALUATION=true",
    );
  });

  it("does not echo unexpected provider or credential detail", async () => {
    const sensitiveDetail =
      "sk-provider-secret embedded in unexpected transport error";
    const dependencies: LiveModelEvaluationCommandDependencies = {
      createGateway: () => {
        throw new Error(sensitiveDetail);
      },
      resolveSourceRevision: () => Promise.resolve(sourceRevision),
      resolveArtifactPath: () => "/safe/live-report.json",
      validateArtifactPath: () => Promise.resolve(),
      writeArtifact: () => Promise.resolve(),
    };
    const captured = captureIo();

    await expect(
      main(validEnvironment(), dependencies, captured.io),
    ).resolves.toBe(2);
    expect(captured.stdout).toEqual([]);
    expect(captured.stderr.join("")).toBe(
      "Live model evaluation failed safely\n",
    );
    expect(captured.stderr.join("")).not.toContain(sensitiveDetail);
  });

  it("validates the artifact destination before constructing a paid gateway", async () => {
    const createGateway = vi.fn(() => passingGateway());
    const dependencies: LiveModelEvaluationCommandDependencies = {
      createGateway,
      resolveSourceRevision: vi.fn(() => Promise.resolve(sourceRevision)),
      resolveArtifactPath: () => "/unsafe/package.json",
      validateArtifactPath: () =>
        Promise.reject(new Error("unsafe artifact destination")),
      writeArtifact: () => Promise.resolve(),
    };
    const captured = captureIo();

    await expect(
      main(validEnvironment(), dependencies, captured.io),
    ).resolves.toBe(2);
    expect(createGateway).not.toHaveBeenCalled();
    expect(captured.stderr).toEqual(["Live model evaluation failed safely\n"]);
  });

  it("rejects unresolved or dirty source identity before constructing a paid gateway", async () => {
    const createGateway = vi.fn(() => passingGateway());
    const writeArtifact = vi.fn(() => Promise.resolve());
    const dependencies: LiveModelEvaluationCommandDependencies = {
      createGateway,
      resolveSourceRevision: () => Promise.resolve(`${"a".repeat(40)}-dirty`),
      resolveArtifactPath: () => "/safe/live-report.json",
      validateArtifactPath: () => Promise.resolve(),
      writeArtifact,
    };
    const captured = captureIo();

    await expect(
      main(validEnvironment(), dependencies, captured.io),
    ).resolves.toBe(2);
    expect(createGateway).not.toHaveBeenCalled();
    expect(writeArtifact).not.toHaveBeenCalled();
    expect(captured.stderr.join(" ")).toContain(
      "content-addressed source revision",
    );
  });

  it("writes nothing when source identity changes during paid evaluation", async () => {
    const changedSourceRevision = `tree-${"e".repeat(64)}`;
    const resolveSourceRevision = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce(sourceRevision)
      .mockResolvedValueOnce(changedSourceRevision);
    const writeArtifact = vi.fn(() => Promise.resolve());
    const dependencies: LiveModelEvaluationCommandDependencies = {
      createGateway: () => passingGateway(),
      resolveSourceRevision,
      resolveArtifactPath: () => "/safe/live-report.json",
      validateArtifactPath: () => Promise.resolve(),
      writeArtifact,
    };
    const captured = captureIo();

    await expect(
      main(validEnvironment(), dependencies, captured.io),
    ).resolves.toBe(2);
    expect(resolveSourceRevision).toHaveBeenCalledTimes(2);
    expect(writeArtifact).not.toHaveBeenCalled();
    expect(captured.stdout).toEqual([]);
    expect(captured.stderr.join("")).toContain(
      "source identity changed during execution",
    );
  });
});
