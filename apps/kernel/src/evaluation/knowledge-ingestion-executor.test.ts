import path from "node:path";

import { loadScenarios, type Scenario } from "@durbash/evaluation";
import { beforeAll, describe, expect, it } from "vitest";

import { repositoryRoot } from "../database/paths.js";
import { loadTestConfig } from "../testing/test-environment.js";
import {
  createKernelKnowledgeIngestionPhase10V1Executor,
  KERNEL_KNOWLEDGE_INGESTION_PHASE10_ADAPTER,
} from "./knowledge-ingestion-executor.js";

describe("Phase 10 durable Knowledge ingestion evaluation", () => {
  let scenario: Scenario;

  beforeAll(async () => {
    const scenarios = (
      await loadScenarios(
        path.join(repositoryRoot, "evaluation", "scenarios", "kernel"),
      )
    ).filter(
      (candidate) =>
        candidate.environment.adapter ===
        KERNEL_KNOWLEDGE_INGESTION_PHASE10_ADAPTER,
    );
    expect(scenarios).toHaveLength(1);
    const loaded = scenarios[0];
    if (loaded === undefined) throw new Error("Phase 10 scenario is missing");
    scenario = loaded;
  });

  it("loads one versioned real-path scenario with repeated deterministic runs", () => {
    expect(scenario).toMatchObject({
      scenario_id: "kernel.knowledge-durable-ingestion-retrieval",
      scenario_version: 1,
      environment: {
        adapter: KERNEL_KNOWLEDGE_INGESTION_PHASE10_ADAPTER,
        repetitions: 2,
      },
      dimensions: ["rag", "runtime", "security"],
    });
  });

  it("rejects caller-controlled action input before opening the database", async () => {
    const malformed = structuredClone(scenario);
    malformed.steps[0]!.input = { workspaceId: "caller-controlled" };

    const observation = await createKernelKnowledgeIngestionPhase10V1Executor(
      loadTestConfig(),
      undefined as never,
    )(malformed, undefined as never);

    expect(observation.state).toEqual({});
    expect(observation.calls).toEqual([]);
    expect(observation.traces).toEqual([]);
    expect(observation.errors).toEqual([
      {
        name: "Error",
        code: "KNOWLEDGE_INGESTION_EVALUATION_VALIDATION_FAILED",
        message: "Kernel Phase 10 ingestion evaluation failed",
      },
    ]);
  });
});
