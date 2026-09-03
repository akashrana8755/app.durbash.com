/* eslint-disable @typescript-eslint/unbound-method -- Vitest mocks are asserted through handler ports. */
import type {
  AgentId,
  AgentRunId,
  ConversationId,
  PrincipalId,
  ToolExecutionId,
  WorkspaceId,
} from "@durbash/shared";
import { describe, expect, it, vi } from "vitest";

import {
  InMemoryToolExecutionStore,
  RiskBasedToolAuthorizationPolicy,
  ToolExecutor,
  ToolRegistry,
  ToolRegistryFailure,
  type ToolAuthorizationPolicy,
  type ToolDefinition,
  type ToolExecutionPolicy,
  type ToolExecutionScope,
  type ToolHandler,
  type ToolHandlerFailure,
  type ToolJsonObject,
} from "../src/index.js";

const workspaceId = "01945f1a-8b20-7000-8000-000000000101" as WorkspaceId;
const agentRunId = "01945f1a-8b20-7000-8000-000000000102" as AgentRunId;

let idSequence = 1_000;
const nextId = (): ToolExecutionId =>
  `01945f1a-8b20-7000-8000-${String(idSequence++).padStart(12, "0")}` as ToolExecutionId;

const policy = (
  overrides: Partial<{
    timeoutMs: number;
    maxResultBytes: number;
    maxAttempts: number;
    retryableErrorCodes: readonly string[];
    backoffMs: number;
  }> = {},
): ToolExecutionPolicy => ({
  timeoutMs: overrides.timeoutMs ?? 1_000,
  maxResultBytes: overrides.maxResultBytes ?? 64 * 1024,
  retry: {
    maxAttempts: overrides.maxAttempts ?? 1,
    retryableErrorCodes: overrides.retryableErrorCodes ?? [],
    backoffMs: overrides.backoffMs ?? 0,
  },
  idempotency: {
    identity: "AGENT_RUN_TOOL_CALL",
    replay: "EXACT_INPUT",
  },
});

const readTool = (overrides: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name: "viewing.check_availability@1",
  description: "Read authoritative availability",
  risk: "READ",
  sideEffect: "NONE",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: { reference: { type: "string", minLength: 1 } },
    required: ["reference"],
  },
  outputSchema: {
    type: "object",
    additionalProperties: false,
    properties: { available: { type: "boolean" } },
    required: ["available"],
  },
  requiredCapabilities: [],
  requiredPermissions: [],
  allowedEnvironments: ["TEST"],
  contextInvalidations: [],
  ...overrides,
});

const writeTool = (
  overrides: Partial<ToolDefinition> = {},
): ToolDefinition => ({
  ...readTool(),
  name: "crm.create_task@1",
  description: "Create one CRM task",
  risk: "LOW_RISK_WRITE",
  sideEffect: "INTERNAL_WRITE",
  requiredPermissions: ["crm:write"],
  contextInvalidations: ["CRM_TASKS_CHANGED"],
  ...overrides,
});

const scopeFor = (
  definitions: readonly ToolDefinition[],
  overrides: Partial<ToolExecutionScope> = {},
): ToolExecutionScope => ({
  workspaceId,
  agentId: "01945f1a-8b20-7000-8000-000000000103" as AgentId,
  agentRunId,
  conversationId: "01945f1a-8b20-7000-8000-000000000104" as ConversationId,
  authenticatedPrincipalId:
    "01945f1a-8b20-7000-8000-000000000105" as PrincipalId,
  allowedTools: definitions.map((definition) => definition.name),
  workspaceCapabilities: [],
  actorPermissions: ["crm:write"],
  environment: "TEST",
  ...overrides,
});

const proposal = (
  definition: ToolDefinition,
  id = "call-phase4",
  argumentsValue: ToolJsonObject = { reference: "property-1" },
) => ({ id, name: definition.name, arguments: argumentsValue });

const successHandler = () =>
  ({
    execute: vi.fn(async () => ({
      ok: true as const,
      value: { available: true },
    })),
  }) satisfies ToolHandler;

describe("Phase 4 tool reliability", () => {
  it("normalizes omitted policies to conservative immutable defaults", () => {
    const definition = readTool();
    const registry = new ToolRegistry([
      { definition, handler: successHandler() },
    ]);

    const resolved = registry.getDefinition(definition.name);
    expect(resolved?.executionPolicy).toMatchObject({
      timeoutMs: 30_000,
      maxResultBytes: 256 * 1024,
      retry: { maxAttempts: 1, retryableErrorCodes: [], backoffMs: 0 },
      idempotency: {
        identity: "AGENT_RUN_TOOL_CALL",
        replay: "EXACT_INPUT",
      },
    });

    if (resolved !== undefined) {
      (resolved.executionPolicy.retry.retryableErrorCodes as string[]).push(
        "MUTATED",
      );
    }
    expect(
      registry.getDefinition(definition.name)?.executionPolicy.retry
        .retryableErrorCodes,
    ).toEqual([]);
  });

  it.each([
    [
      "write retries",
      writeTool({
        executionPolicy: policy({
          maxAttempts: 2,
          retryableErrorCodes: ["TEMPORARY"],
        }),
      }),
      /cannot declare automatic retries/,
    ],
    [
      "retry without codes",
      readTool({ executionPolicy: policy({ maxAttempts: 2 }) }),
      /must declare retryable error codes/,
    ],
    [
      "zero timeout",
      readTool({ executionPolicy: policy({ timeoutMs: 0 }) }),
      /invalid executionPolicy.timeoutMs/,
    ],
    [
      "duplicate retry codes",
      readTool({
        executionPolicy: policy({
          maxAttempts: 2,
          retryableErrorCodes: ["TEMPORARY", "TEMPORARY"],
        }),
      }),
      /invalid retryable error codes/,
    ],
  ])("rejects incoherent policy: %s", (_label, definition, message) => {
    expect(
      () => new ToolRegistry([{ definition, handler: successHandler() }]),
    ).toThrow(message);
  });

  it("rejects a non-exact idempotency policy at registry construction", () => {
    const invalid = readTool({
      executionPolicy: {
        ...policy(),
        idempotency: {
          identity: "AGENT_RUN_TOOL_CALL",
          replay: "BEST_EFFORT",
        },
      } as unknown as ToolExecutionPolicy,
    });

    expect(
      () =>
        new ToolRegistry([{ definition: invalid, handler: successHandler() }]),
    ).toThrow(ToolRegistryFailure);
  });

  it("uses one call identity across tool names and conflicts on a changed tool", async () => {
    const firstDefinition = readTool();
    const secondDefinition = readTool({ name: "knowledge.lookup@1" });
    const firstHandler = successHandler();
    const secondHandler = successHandler();
    const definitions = [firstDefinition, secondDefinition];
    const executor = new ToolExecutor(
      new ToolRegistry([
        { definition: firstDefinition, handler: firstHandler },
        { definition: secondDefinition, handler: secondHandler },
      ]),
      new RiskBasedToolAuthorizationPolicy(),
      new InMemoryToolExecutionStore(nextId),
    );

    await expect(
      executor.execute(scopeFor(definitions), proposal(firstDefinition)),
    ).resolves.toMatchObject({ status: "SUCCEEDED" });
    await expect(
      executor.execute(scopeFor(definitions), proposal(secondDefinition)),
    ).resolves.toMatchObject({ status: "CONFLICT" });
    expect(firstHandler.execute).toHaveBeenCalledTimes(1);
    expect(secondHandler.execute).not.toHaveBeenCalled();
  });

  it("canonicalizes argument key order for exact replay", async () => {
    const definition = readTool({
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          reference: { type: "string" },
          day: { type: "string" },
        },
        required: ["reference", "day"],
      },
    });
    const handler = successHandler();
    const executor = new ToolExecutor(
      new ToolRegistry([{ definition, handler }]),
      new RiskBasedToolAuthorizationPolicy(),
      new InMemoryToolExecutionStore(nextId),
    );

    await executor.execute(
      scopeFor([definition]),
      proposal(definition, "ordered", {
        reference: "property-1",
        day: "SUNDAY",
      }),
    );
    await expect(
      executor.execute(
        scopeFor([definition]),
        proposal(definition, "ordered", {
          day: "SUNDAY",
          reference: "property-1",
        }),
      ),
    ).resolves.toMatchObject({ status: "SUCCEEDED", replayed: true });
    expect(handler.execute).toHaveBeenCalledTimes(1);
  });

  it("returns IN_PROGRESS to a concurrent duplicate and performs one action", async () => {
    const definition = writeTool();
    let release!: () => void;
    let markStarted!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const handler: ToolHandler = {
      execute: vi.fn(async () => {
        markStarted();
        await released;
        return { ok: true as const, value: { available: true } };
      }),
    };
    const store = new InMemoryToolExecutionStore(nextId);
    const executor = new ToolExecutor(
      new ToolRegistry([{ definition, handler }]),
      new RiskBasedToolAuthorizationPolicy(),
      store,
    );
    const call = proposal(definition, "concurrent");

    const first = executor.execute(scopeFor([definition]), call);
    await started;
    await expect(
      executor.execute(scopeFor([definition]), call),
    ).resolves.toMatchObject({ status: "IN_PROGRESS" });
    release();
    await expect(first).resolves.toMatchObject({ status: "SUCCEEDED" });
    expect(handler.execute).toHaveBeenCalledTimes(1);
    expect(store.records()).toHaveLength(1);
  });

  it("retries only a declared read-only NOT_EXECUTED failure", async () => {
    const definition = readTool({
      executionPolicy: policy({
        maxAttempts: 3,
        retryableErrorCodes: ["TEMPORARY_READ"],
      }),
    });
    const attempts: number[] = [];
    const handler: ToolHandler = {
      execute: vi.fn<ToolHandler["execute"]>(async (context) => {
        attempts.push(context.attempt);
        if (context.attempt < 3) {
          return {
            ok: false as const,
            error: {
              code: "TEMPORARY_READ",
              safeMessage: "Availability source is temporarily unavailable",
              retryable: true,
              outcome: "NOT_EXECUTED" as const,
            },
          };
        }
        return { ok: true as const, value: { available: true } };
      }),
    };
    const store = new InMemoryToolExecutionStore(nextId);
    const executor = new ToolExecutor(
      new ToolRegistry([{ definition, handler }]),
      new RiskBasedToolAuthorizationPolicy(),
      store,
    );

    await expect(
      executor.execute(scopeFor([definition]), proposal(definition, "retry")),
    ).resolves.toMatchObject({ status: "SUCCEEDED" });
    expect(attempts).toEqual([1, 2, 3]);
    expect(store.records()[0]).toMatchObject({
      status: "SUCCEEDED",
      attemptCount: 3,
    });
    expect(
      store
        .traceEvents()
        .filter(
          (event) => event.type === "ATTEMPT" && event.phase === "STARTED",
        ),
    ).toHaveLength(3);
  });

  it("stops at the declared retry limit and replays the terminal failure", async () => {
    const definition = readTool({
      executionPolicy: policy({
        maxAttempts: 2,
        retryableErrorCodes: ["TEMPORARY_READ"],
      }),
    });
    const failure: ToolHandlerFailure = {
      code: "TEMPORARY_READ",
      safeMessage: "Availability source is temporarily unavailable",
      retryable: true,
      outcome: "NOT_EXECUTED",
    };
    const handler: ToolHandler = {
      execute: vi.fn(async () => ({ ok: false as const, error: failure })),
    };
    const executor = new ToolExecutor(
      new ToolRegistry([{ definition, handler }]),
      new RiskBasedToolAuthorizationPolicy(),
      new InMemoryToolExecutionStore(nextId),
    );
    const call = proposal(definition, "retry-limit");

    await expect(
      executor.execute(scopeFor([definition]), call),
    ).resolves.toMatchObject({
      status: "FAILED",
      replayed: false,
      error: { code: "TEMPORARY_READ" },
    });
    await expect(
      executor.execute(scopeFor([definition]), call),
    ).resolves.toMatchObject({
      status: "FAILED",
      replayed: true,
      error: { code: "TEMPORARY_READ" },
    });
    expect(handler.execute).toHaveBeenCalledTimes(2);
  });

  it("does not retry FAILED or write outcomes even when a handler marks them retryable", async () => {
    const readDefinition = readTool({
      executionPolicy: policy({
        maxAttempts: 3,
        retryableErrorCodes: ["DECLARED"],
      }),
    });
    const readHandler: ToolHandler = {
      execute: vi.fn(async () => ({
        ok: false as const,
        error: {
          code: "DECLARED",
          safeMessage: "The read completed with a terminal failure",
          retryable: true,
          outcome: "FAILED" as const,
        },
      })),
    };
    const readExecutor = new ToolExecutor(
      new ToolRegistry([{ definition: readDefinition, handler: readHandler }]),
      new RiskBasedToolAuthorizationPolicy(),
      new InMemoryToolExecutionStore(nextId),
    );
    await readExecutor.execute(
      scopeFor([readDefinition]),
      proposal(readDefinition, "failed-read"),
    );
    expect(readHandler.execute).toHaveBeenCalledTimes(1);

    const writeDefinition = writeTool();
    const writeHandler: ToolHandler = {
      execute: vi.fn(async () => ({
        ok: false as const,
        error: {
          code: "TEMPORARY_WRITE",
          safeMessage: "The write was not executed",
          retryable: true,
          outcome: "NOT_EXECUTED" as const,
        },
      })),
    };
    const writeExecutor = new ToolExecutor(
      new ToolRegistry([
        { definition: writeDefinition, handler: writeHandler },
      ]),
      new RiskBasedToolAuthorizationPolicy(),
      new InMemoryToolExecutionStore(nextId),
    );
    await writeExecutor.execute(
      scopeFor([writeDefinition]),
      proposal(writeDefinition, "failed-write"),
    );
    expect(writeHandler.execute).toHaveBeenCalledTimes(1);
  });

  it("retries declared read exceptions but classifies write exceptions as ambiguous", async () => {
    const readDefinition = readTool({
      executionPolicy: policy({
        maxAttempts: 2,
        retryableErrorCodes: ["TOOL_HANDLER_EXCEPTION"],
      }),
    });
    const readHandler: ToolHandler = {
      execute: vi.fn<ToolHandler["execute"]>(async (context) => {
        if (context.attempt === 1) {
          throw new Error("private upstream detail");
        }
        return { ok: true as const, value: { available: true } };
      }),
    };
    const readExecutor = new ToolExecutor(
      new ToolRegistry([{ definition: readDefinition, handler: readHandler }]),
      new RiskBasedToolAuthorizationPolicy(),
      new InMemoryToolExecutionStore(nextId),
    );
    await expect(
      readExecutor.execute(
        scopeFor([readDefinition]),
        proposal(readDefinition, "throw-read"),
      ),
    ).resolves.toMatchObject({ status: "SUCCEEDED" });
    expect(readHandler.execute).toHaveBeenCalledTimes(2);

    const writeDefinition = writeTool();
    const writeHandler: ToolHandler = {
      execute: vi.fn(async () => {
        throw new Error("private database detail");
      }),
    };
    const writeExecutor = new ToolExecutor(
      new ToolRegistry([
        { definition: writeDefinition, handler: writeHandler },
      ]),
      new RiskBasedToolAuthorizationPolicy(),
      new InMemoryToolExecutionStore(nextId),
    );
    await expect(
      writeExecutor.execute(
        scopeFor([writeDefinition]),
        proposal(writeDefinition, "throw-write"),
      ),
    ).resolves.toMatchObject({
      status: "FAILED",
      error: {
        code: "TOOL_HANDLER_EXCEPTION",
        retryable: false,
        outcome: "AMBIGUOUS",
      },
    });
    expect(writeHandler.execute).toHaveBeenCalledTimes(1);
  });

  it("aborts timed-out reads and retries only when TOOL_TIMEOUT is declared", async () => {
    const definition = readTool({
      executionPolicy: policy({
        timeoutMs: 5,
        maxAttempts: 2,
        retryableErrorCodes: ["TOOL_TIMEOUT"],
      }),
    });
    let firstSignalAborted = false;
    const handler: ToolHandler = {
      execute: vi.fn<ToolHandler["execute"]>(async (context) => {
        if (context.attempt === 1) {
          await new Promise<never>(() => {
            context.signal.addEventListener(
              "abort",
              () => {
                firstSignalAborted = true;
              },
              { once: true },
            );
          });
        }
        return { ok: true as const, value: { available: true } };
      }),
    };
    const executor = new ToolExecutor(
      new ToolRegistry([{ definition, handler }]),
      new RiskBasedToolAuthorizationPolicy(),
      new InMemoryToolExecutionStore(nextId),
    );

    await expect(
      executor.execute(
        scopeFor([definition]),
        proposal(definition, "timeout-read"),
      ),
    ).resolves.toMatchObject({ status: "SUCCEEDED" });
    expect(firstSignalAborted).toBe(true);
    expect(handler.execute).toHaveBeenCalledTimes(2);
  });

  it("never retries a timed-out write and marks its outcome ambiguous", async () => {
    const definition = writeTool({
      executionPolicy: policy({ timeoutMs: 5 }),
    });
    const handler: ToolHandler = {
      execute: vi.fn(async () => await new Promise<never>(() => {})),
    };
    const executor = new ToolExecutor(
      new ToolRegistry([{ definition, handler }]),
      new RiskBasedToolAuthorizationPolicy(),
      new InMemoryToolExecutionStore(nextId),
    );

    await expect(
      executor.execute(
        scopeFor([definition]),
        proposal(definition, "timeout-write"),
      ),
    ).resolves.toMatchObject({
      status: "FAILED",
      error: { code: "TOOL_TIMEOUT", outcome: "AMBIGUOUS" },
    });
    expect(handler.execute).toHaveBeenCalledTimes(1);
  });

  it("validates output before commit and marks invalid write output ambiguous", async () => {
    const definition = writeTool();
    const handler: ToolHandler = {
      execute: vi.fn(async () => ({
        ok: true as const,
        value: { available: "yes" },
      })),
    };
    const store = new InMemoryToolExecutionStore(nextId);
    const executor = new ToolExecutor(
      new ToolRegistry([{ definition, handler }]),
      new RiskBasedToolAuthorizationPolicy(),
      store,
    );

    await expect(
      executor.execute(
        scopeFor([definition]),
        proposal(definition, "invalid-output"),
      ),
    ).resolves.toMatchObject({
      status: "FAILED",
      error: { code: "INVALID_TOOL_OUTPUT", outcome: "AMBIGUOUS" },
    });
    expect(store.records()[0]).toMatchObject({
      status: "RECONCILIATION_REQUIRED",
    });
    expect(store.records()[0]).not.toHaveProperty("result");
  });

  it("enforces the declared serialized JSON result-size limit", async () => {
    const definition = readTool({
      executionPolicy: policy({ maxResultBytes: 24 }),
      outputSchema: {
        type: "object",
        additionalProperties: false,
        properties: { payload: { type: "string" } },
        required: ["payload"],
      },
    });
    const handler: ToolHandler = {
      execute: vi.fn(async () => ({
        ok: true as const,
        value: { payload: "this result is intentionally too large" },
      })),
    };
    const executor = new ToolExecutor(
      new ToolRegistry([{ definition, handler }]),
      new RiskBasedToolAuthorizationPolicy(),
      new InMemoryToolExecutionStore(nextId),
    );

    await expect(
      executor.execute(
        scopeFor([definition]),
        proposal(definition, "large-output"),
      ),
    ).resolves.toMatchObject({
      status: "FAILED",
      error: { code: "TOOL_RESULT_TOO_LARGE", outcome: "FAILED" },
    });
  });

  it("rejects forged trusted identity before authorization or handler execution", async () => {
    const definition = readTool();
    const handler = successHandler();
    const authorization: ToolAuthorizationPolicy = {
      decide: vi.fn(() => ({ decision: "EXECUTE" as const })),
    };
    const store = new InMemoryToolExecutionStore(nextId);
    const executor = new ToolExecutor(
      new ToolRegistry([{ definition, handler }]),
      authorization,
      store,
    );

    await expect(
      executor.execute(scopeFor([definition]), {
        ...proposal(definition, "forged"),
        arguments: {
          reference: "property-1",
          nested: { authenticatedPrincipalId: "attacker" },
        },
      }),
    ).resolves.toMatchObject({
      status: "INVALID_ARGUMENTS",
      issues: [{ keyword: "trusted-scope" }],
    });
    expect(authorization.decide).not.toHaveBeenCalled();
    expect(handler.execute).not.toHaveBeenCalled();
    expect(store.records()).toHaveLength(0);
    expect(store.traceEvents()).toContainEqual(
      expect.objectContaining({
        type: "DECISION",
        decision: "INVALID_ARGUMENTS",
        issues: [expect.objectContaining({ keyword: "trusted-scope" })],
      }),
    );
  });

  it("records approval and denial decisions without reserving or executing", async () => {
    const approvalDefinition = writeTool({ risk: "MEDIUM_RISK_WRITE" });
    const approvalHandler = successHandler();
    const approvalStore = new InMemoryToolExecutionStore(nextId);
    const approvalExecutor = new ToolExecutor(
      new ToolRegistry([
        { definition: approvalDefinition, handler: approvalHandler },
      ]),
      new RiskBasedToolAuthorizationPolicy(),
      approvalStore,
    );
    await expect(
      approvalExecutor.execute(
        scopeFor([approvalDefinition]),
        proposal(approvalDefinition, "approval"),
      ),
    ).resolves.toMatchObject({ status: "APPROVAL_REQUIRED" });
    expect(approvalHandler.execute).not.toHaveBeenCalled();
    expect(approvalStore.records()).toHaveLength(0);
    expect(approvalStore.traceEvents()).toContainEqual(
      expect.objectContaining({
        type: "DECISION",
        decision: "APPROVAL_REQUIRED",
        approvalType: "HUMAN_APPROVAL",
      }),
    );

    const deniedDefinition = writeTool();
    const deniedHandler = successHandler();
    const deniedStore = new InMemoryToolExecutionStore(nextId);
    const deny: ToolAuthorizationPolicy = {
      decide: () => ({ decision: "DENY", reasonCode: "POLICY_DENIED" }),
    };
    const deniedExecutor = new ToolExecutor(
      new ToolRegistry([
        { definition: deniedDefinition, handler: deniedHandler },
      ]),
      deny,
      deniedStore,
    );
    await expect(
      deniedExecutor.execute(
        scopeFor([deniedDefinition]),
        proposal(deniedDefinition, "denied"),
      ),
    ).resolves.toMatchObject({
      status: "DENIED",
      reasonCode: "POLICY_DENIED",
    });
    expect(deniedHandler.execute).not.toHaveBeenCalled();
    expect(deniedStore.records()).toHaveLength(0);
    expect(deniedStore.traceEvents()).toContainEqual(
      expect.objectContaining({ type: "DECISION", decision: "DENIED" }),
    );
  });

  it("returns a structured NOT_EXECUTED failure when durable reservation fails", async () => {
    class FailingReservationStore extends InMemoryToolExecutionStore {
      override reserve(): Promise<never> {
        return Promise.reject(new Error("private database failure"));
      }
    }

    const definition = writeTool();
    const handler = successHandler();
    const executor = new ToolExecutor(
      new ToolRegistry([{ definition, handler }]),
      new RiskBasedToolAuthorizationPolicy(),
      new FailingReservationStore(nextId),
    );

    const outcome = await executor.execute(
      scopeFor([definition]),
      proposal(definition, "reservation-failure"),
    );
    expect(outcome).toMatchObject({
      status: "FAILED",
      error: {
        code: "TOOL_EXECUTION_STORE_UNAVAILABLE",
        retryable: true,
        outcome: "NOT_EXECUTED",
      },
    });
    expect(outcome).not.toHaveProperty("executionId");
    expect(handler.execute).not.toHaveBeenCalled();
  });

  it("reports completion fence loss without retrying a completed write", async () => {
    class FenceLosingStore extends InMemoryToolExecutionStore {
      override completeSuccess(): Promise<boolean> {
        return Promise.resolve(false);
      }
    }

    const definition = writeTool();
    const handler = successHandler();
    const executor = new ToolExecutor(
      new ToolRegistry([{ definition, handler }]),
      new RiskBasedToolAuthorizationPolicy(),
      new FenceLosingStore(nextId),
    );

    await expect(
      executor.execute(
        scopeFor([definition]),
        proposal(definition, "fence-loss"),
      ),
    ).resolves.toMatchObject({
      status: "FAILED",
      error: {
        code: "TOOL_COMPLETION_FENCE_LOST",
        outcome: "AMBIGUOUS",
      },
    });
    expect(handler.execute).toHaveBeenCalledTimes(1);
  });

  it("keeps trace recorder failures observational", async () => {
    const definition = readTool();
    const handler = successHandler();
    const executor = new ToolExecutor(
      new ToolRegistry([{ definition, handler }]),
      new RiskBasedToolAuthorizationPolicy(),
      new InMemoryToolExecutionStore(nextId),
      {
        traceRecorder: {
          record: () => {
            throw new Error("trace backend unavailable");
          },
        },
      },
    );

    await expect(
      executor.execute(
        scopeFor([definition]),
        proposal(definition, "trace-failure"),
      ),
    ).resolves.toMatchObject({ status: "SUCCEEDED" });
    expect(handler.execute).toHaveBeenCalledTimes(1);
  });
});
