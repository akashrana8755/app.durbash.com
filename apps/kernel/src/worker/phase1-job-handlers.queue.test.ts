import { describe, expect, it } from "vitest";

import {
  Phase1AgentTurnJobHandler,
  Phase1MemoryPostTurnJobHandler,
} from "./phase1-job-handlers.js";

function agentHandler(
  queueName?: string,
  postTurnQueueName?: string,
): Phase1AgentTurnJobHandler {
  return new Phase1AgentTurnJobHandler(
    undefined as never,
    undefined as never,
    undefined as never,
    "TEST",
    1,
    1,
    undefined as never,
    undefined as never,
    undefined as never,
    false,
    queueName,
    postTurnQueueName,
  );
}

function memoryHandler(queueName?: string): Phase1MemoryPostTurnJobHandler {
  return new Phase1MemoryPostTurnJobHandler(
    undefined as never,
    undefined as never,
    undefined as never,
    1,
    queueName,
  );
}

describe("Phase1AgentTurnJobHandler queue isolation", () => {
  it("preserves the production queue by default", () => {
    expect(agentHandler().queueName).toBe("agent-turns");
    expect(memoryHandler().queueName).toBe("post-turn");
  });

  it("registers bounded internal evaluation queue overrides", () => {
    expect(
      agentHandler(
        "agent-turns.phase12-evaluation",
        "post-turn.phase12-evaluation",
      ).queueName,
    ).toBe("agent-turns.phase12-evaluation");
    expect(memoryHandler("post-turn.phase12-evaluation").queueName).toBe(
      "post-turn.phase12-evaluation",
    );
  });

  it.each(["", " agent-turns", "agent turns", `a${"x".repeat(128)}`])(
    "rejects an invalid queue name %j",
    (queueName) => {
      expect(() => agentHandler(queueName)).toThrow(
        "Agent-turn queue name is invalid",
      );
    },
  );

  it.each(["", " post-turn", "post turn", `p${"x".repeat(128)}`])(
    "rejects an invalid post-turn queue name %j",
    (queueName) => {
      expect(() => agentHandler(undefined, queueName)).toThrow(
        "Post-turn queue name is invalid",
      );
      expect(() => memoryHandler(queueName)).toThrow(
        "Post-turn queue name is invalid",
      );
    },
  );
});
