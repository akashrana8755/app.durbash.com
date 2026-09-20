import path from "node:path";

import { loadScenarios, type Scenario } from "@durbash/evaluation";
import { beforeAll, describe, expect, it } from "vitest";

import { repositoryRoot } from "../database/paths.js";
import { loadTestConfig } from "../testing/test-environment.js";
import {
  createKernelChannelPhase12V1Executor,
  KERNEL_CHANNEL_PHASE12_ADAPTER,
} from "./channel-executor.js";

describe("Phase 12 controlled Twilio SMS evaluation", () => {
  let scenario: Scenario;

  beforeAll(async () => {
    const scenarios = (
      await loadScenarios(
        path.join(repositoryRoot, "evaluation", "scenarios", "kernel"),
      )
    ).filter(
      (candidate) =>
        candidate.environment.adapter === KERNEL_CHANNEL_PHASE12_ADAPTER,
    );
    expect(scenarios).toHaveLength(1);
    const loaded = scenarios[0];
    if (loaded === undefined) throw new Error("Phase 12 scenario is missing");
    scenario = loaded;
  });

  it("loads one repeated, critical, versioned channel lifecycle scenario", () => {
    expect(scenario).toMatchObject({
      scenario_id: "kernel.channel-twilio-sms-lifecycle",
      scenario_version: 1,
      criticality: "critical",
      environment: {
        adapter: KERNEL_CHANNEL_PHASE12_ADAPTER,
        repetitions: 2,
      },
      dimensions: ["conversation", "agent", "runtime", "security"],
      fixtures: {
        conversation: {
          fixtureVersion: "phase12-twilio-sms-fixtures-v1",
        },
      },
    });
  });

  it("rejects caller-controlled action input before database access", async () => {
    const malformed = structuredClone(scenario);
    malformed.steps[0]!.input = { workspaceId: "caller-controlled" };

    const observation = await createKernelChannelPhase12V1Executor(
      loadTestConfig(),
      undefined as never,
    )(malformed, undefined as never);

    expect(observation.state).toEqual({});
    expect(observation.calls).toEqual([]);
    expect(observation.traces).toEqual([]);
    expect(observation.errors).toEqual([
      {
        name: "Error",
        code: "CHANNEL_EVALUATION_VALIDATION_FAILED",
        message: "Kernel Phase 12 channel evaluation failed",
      },
    ]);
  });
});
