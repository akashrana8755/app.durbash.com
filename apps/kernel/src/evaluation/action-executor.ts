import type {
  JsonObject,
  JsonValue,
  ObservedCall,
  ObservedError,
  ObservedSideEffect,
  ObservedTrace,
  ScenarioExecutor,
  ScenarioFixtures,
  ScenarioStep,
} from "@durbash/evaluation";
import {
  agentId,
  agentRunId,
  contactId,
  conversationId,
  principalId,
  sha256,
  toolExecutionId,
  workspaceId,
} from "@durbash/shared";
import {
  InMemoryToolExecutionStore,
  RiskBasedToolAuthorizationPolicy,
  ToolExecutor,
  ToolRegistry,
  type ToolAuthorizationPolicy,
  type ToolCallProposal,
  type ToolDefinition,
  type ToolExecutionOutcome,
  type ToolExecutionScope,
  type ToolExecutionTraceEvent,
  type ToolJsonObject,
  type ToolJsonValue,
} from "@durbash/tools";

export const KERNEL_TOOL_PHASE4_ADAPTER = "kernel.tool.phase4.v1";
export const KERNEL_TOOL_PHASE4_ACTION = "kernel.tool.execute.v1";

const CREATE_TASK_TOOL_NAME = "crm.create_task@1";
const EVALUATION_WORKSPACE_ID = workspaceId(
  "00000000-0000-7000-8000-000000000002",
);
const EVALUATION_PRINCIPAL_ID = principalId(
  "00000000-0000-7000-8000-000000000102",
);
const EVALUATION_AGENT_ID = agentId("00000000-0000-7000-8000-000000000202");
const EVALUATION_CONTACT_ID = contactId("00000000-0000-7000-8000-000000000302");
const EVALUATION_CONVERSATION_ID = conversationId(
  "00000000-0000-7000-8000-000000000402",
);
const EVALUATION_AGENT_RUN_ID = agentRunId(
  "00000000-0000-7000-8000-000000000502",
);

const CREATE_TASK_DEFINITION: ToolDefinition = {
  name: CREATE_TASK_TOOL_NAME,
  description:
    "Create one unassigned internal CRM follow-up task after an explicit user request and contact-version check.",
  risk: "LOW_RISK_WRITE",
  sideEffect: "INTERNAL_WRITE",
  inputSchema: {
    type: "object",
    properties: {
      expectedContactVersion: { type: "integer", minimum: 1 },
      title: {
        type: "string",
        minLength: 1,
        maxLength: 200,
        pattern: "\\S",
      },
    },
    required: ["expectedContactVersion", "title"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      taskId: { type: "string" },
      contactId: { type: "string" },
      title: { type: "string", minLength: 1, maxLength: 200 },
      status: { const: "OPEN" },
      dueAt: { type: "null" },
      version: { type: "integer", minimum: 1 },
      replayed: { type: "boolean" },
    },
    required: [
      "taskId",
      "contactId",
      "title",
      "status",
      "dueAt",
      "version",
      "replayed",
    ],
    additionalProperties: false,
  },
  requiredCapabilities: [],
  requiredPermissions: ["tool:execute", "crm:write"],
  allowedEnvironments: ["TEST"],
  contextInvalidations: ["CRM_TASKS_CHANGED"],
  executionPolicy: {
    timeoutMs: 4_000,
    maxResultBytes: 8_192,
    retry: { maxAttempts: 1, retryableErrorCodes: [], backoffMs: 0 },
    idempotency: {
      identity: "AGENT_RUN_TOOL_CALL",
      replay: "EXACT_INPUT",
    },
  },
};

type EvaluationAuthorization = "EXECUTE" | "DENY";

interface EvaluationTask {
  readonly taskId: string;
  readonly titleHash: string;
  readonly status: "OPEN";
  readonly dueAt: null;
  readonly version: 1;
}

function requireObject(
  value: JsonValue | undefined,
  label: string,
): JsonObject {
  if (
    value === undefined ||
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw new TypeError(`${label} must be an object`);
  }
  return value;
}

function requireString(value: JsonValue | undefined, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function authorizationFromFixtures(
  fixtures: ScenarioFixtures,
): EvaluationAuthorization {
  if (fixtures.tools === undefined) return "EXECUTE";
  const tools = requireObject(fixtures.tools, "tools fixture");
  const authorization = tools["authorization"];
  if (authorization === undefined || authorization === "EXECUTE") {
    return "EXECUTE";
  }
  if (authorization === "DENY") return "DENY";
  throw new TypeError("tools.authorization must be EXECUTE or DENY");
}

function proposalFromStep(step: ScenarioStep): ToolCallProposal {
  if (step.action !== KERNEL_TOOL_PHASE4_ACTION) {
    throw new Error(`Unsupported kernel action evaluation: ${step.action}`);
  }
  const input = requireObject(step.input, `${KERNEL_TOOL_PHASE4_ACTION} input`);
  if (input["arguments"] === undefined) {
    throw new TypeError(`${KERNEL_TOOL_PHASE4_ACTION} requires arguments`);
  }
  return {
    id: requireString(input["toolCallId"], "toolCallId"),
    name: CREATE_TASK_TOOL_NAME,
    arguments: structuredClone(input["arguments"]),
  };
}

function jsonValue(value: ToolJsonValue): JsonValue {
  if (Array.isArray(value)) {
    return (value as readonly ToolJsonValue[]).map((entry) => jsonValue(entry));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, jsonValue(entry)]),
    );
  }
  return value;
}

function safeToolResult(value: ToolJsonValue): JsonObject {
  const result = jsonValue(value);
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    return { value: result };
  }
  const title = result["title"];
  const safe = Object.fromEntries(
    Object.entries(result).filter(([key]) => key !== "title"),
  );
  return {
    ...safe,
    ...(typeof title === "string" ? { titleHash: sha256(title) } : {}),
  };
}

function outcomeState(outcome: ToolExecutionOutcome): JsonObject {
  const base: JsonObject = {
    status: outcome.status,
    toolName: outcome.toolName,
  };
  switch (outcome.status) {
    case "SUCCEEDED":
      return {
        ...base,
        executionId: outcome.executionId,
        replayed: outcome.replayed,
        contextInvalidations: [...outcome.contextInvalidations],
        result: safeToolResult(outcome.result),
      };
    case "FAILED":
      return {
        ...base,
        ...(outcome.executionId === undefined
          ? {}
          : { executionId: outcome.executionId }),
        replayed: outcome.replayed,
        error: {
          code: outcome.error.code,
          retryable: outcome.error.retryable,
          outcome: outcome.error.outcome,
        },
      };
    case "INVALID_ARGUMENTS":
      return {
        ...base,
        issues: outcome.issues.map((issue) => ({
          path: issue.path,
          keyword: issue.keyword,
          message: issue.message,
        })),
      };
    case "DENIED":
      return { ...base, reasonCode: outcome.reasonCode };
    case "APPROVAL_REQUIRED":
      return {
        ...base,
        approvalType: outcome.approvalType,
        reasonCode: outcome.reasonCode,
      };
    case "CONFLICT":
    case "IN_PROGRESS":
      return { ...base, executionId: outcome.executionId };
  }
}

function traceData(event: ToolExecutionTraceEvent): JsonObject {
  const base: JsonObject = {
    occurredAt: event.occurredAt,
    toolCallId: event.toolCallId,
    toolName: event.toolName,
  };
  switch (event.type) {
    case "DECISION":
      return {
        ...base,
        decision: event.decision,
        ...(event.reasonCode === undefined
          ? {}
          : { reasonCode: event.reasonCode }),
        ...(event.issueCount === undefined
          ? {}
          : { issueCount: event.issueCount }),
        ...(event.approvalType === undefined
          ? {}
          : { approvalType: event.approvalType }),
        ...(event.inputHash === undefined
          ? {}
          : { inputHash: event.inputHash }),
      };
    case "RESERVATION":
      return {
        ...base,
        reservation: event.reservation,
        inputHash: event.inputHash,
        ...(event.executionId === undefined
          ? {}
          : { executionId: event.executionId }),
      };
    case "ATTEMPT":
      return {
        ...base,
        executionId: event.executionId,
        attempt: event.attempt,
        phase: event.phase,
        ...(event.failureCode === undefined
          ? {}
          : { failureCode: event.failureCode }),
        ...(event.failureOutcome === undefined
          ? {}
          : { failureOutcome: event.failureOutcome }),
      };
    case "COMPLETION":
      return {
        ...base,
        executionId: event.executionId,
        completion: event.completion,
        attemptCount: event.attemptCount,
        ...(event.resultBytes === undefined
          ? {}
          : { resultBytes: event.resultBytes }),
        ...(event.failureCode === undefined
          ? {}
          : { failureCode: event.failureCode }),
      };
  }
}

function observedError(error: unknown): ObservedError {
  return {
    name: error instanceof Error ? error.name : "Error",
    message: "Kernel Phase 4 action evaluation failed",
  };
}

function summary(
  tasks: ReadonlyMap<string, EvaluationTask>,
  durableExecutionCount: number,
  handlerInvocationCount: number,
): JsonObject {
  return {
    taskCount: tasks.size,
    durableExecutionCount,
    handlerInvocationCount,
    tasks: [...tasks.values()].map((task) => ({ ...task })),
  };
}

/**
 * Exercises the real Phase 4 registry, authorization, validation, execution,
 * trace, and idempotency runtime with an isolated deterministic CRM adapter.
 * No database or external provider is touched.
 */
export function createKernelToolPhase4V1Executor(): ScenarioExecutor {
  return async (scenario, context) => {
    const state: JsonObject = {};
    const calls: ObservedCall[] = [];
    const errors: ObservedError[] = [];
    const sideEffects: ObservedSideEffect[] = [];
    const tasks = new Map<string, EvaluationTask>();
    let handlerInvocationCount = 0;
    let contactVersion = 1;

    const store = new InMemoryToolExecutionStore(() =>
      toolExecutionId(context.ids.nextId()),
    );
    const registry = new ToolRegistry([
      {
        definition: CREATE_TASK_DEFINITION,
        handler: {
          execute: async (handlerContext, argumentsValue: ToolJsonObject) => {
            handlerInvocationCount += 1;
            const expectedContactVersion =
              argumentsValue["expectedContactVersion"];
            const title = argumentsValue["title"];
            if (
              typeof expectedContactVersion !== "number" ||
              typeof title !== "string"
            ) {
              throw new TypeError(
                "Validated create-task arguments are invalid",
              );
            }
            if (expectedContactVersion !== contactVersion) {
              return {
                ok: false,
                error: {
                  code: "CONTACT_VERSION_CONFLICT",
                  safeMessage:
                    "The contact changed before the task was created",
                  retryable: false,
                  outcome: "NOT_EXECUTED",
                },
              } as const;
            }

            const task: EvaluationTask = {
              taskId: handlerContext.executionId,
              titleHash: sha256(title),
              status: "OPEN",
              dueAt: null,
              version: 1,
            };
            tasks.set(task.taskId, task);
            contactVersion += 1;
            sideEffects.push({
              type: "crm.task.created",
              key: task.taskId,
              payload: {
                taskId: task.taskId,
                contactId: handlerContext.scope.contactId ?? null,
                titleHash: task.titleHash,
                status: task.status,
              },
            });
            return {
              ok: true,
              value: {
                taskId: task.taskId,
                contactId: handlerContext.scope.contactId ?? "",
                title,
                status: task.status,
                dueAt: task.dueAt,
                version: task.version,
                replayed: false,
              },
            } as const;
          },
        },
      },
    ]);
    const defaultAuthorization = new RiskBasedToolAuthorizationPolicy();
    const fixtureAuthorization = authorizationFromFixtures(scenario.fixtures);
    const authorization: ToolAuthorizationPolicy = {
      decide: (scope, definition) =>
        fixtureAuthorization === "DENY"
          ? { decision: "DENY", reasonCode: "EVALUATION_POLICY_DENIED" }
          : defaultAuthorization.decide(scope, definition),
    };
    const executor = new ToolExecutor(registry, authorization, store, {
      now: () => context.clock.now(),
      sleep: async (milliseconds) => {
        context.clock.advanceBy(milliseconds);
      },
    });
    const scope: ToolExecutionScope = {
      workspaceId: EVALUATION_WORKSPACE_ID,
      authenticatedPrincipalId: EVALUATION_PRINCIPAL_ID,
      agentId: EVALUATION_AGENT_ID,
      agentRunId: EVALUATION_AGENT_RUN_ID,
      conversationId: EVALUATION_CONVERSATION_ID,
      contactId: EVALUATION_CONTACT_ID,
      allowedTools: [CREATE_TASK_TOOL_NAME],
      workspaceCapabilities: [],
      actorPermissions: ["tool:execute", "crm:write"],
      environment: "TEST",
    };

    for (const step of scenario.steps) {
      try {
        const proposal = proposalFromStep(step);
        const outcome = await executor.execute(scope, proposal);
        const observedOutcome = outcomeState(outcome);
        calls.push({
          name: CREATE_TASK_TOOL_NAME,
          arguments: {
            toolCallId: proposal.id,
            inputHash: sha256({
              toolName: proposal.name,
              arguments: proposal.arguments,
            }),
          },
          result: observedOutcome,
        });
        state[step.step_id] = {
          outcome: observedOutcome,
          ...summary(tasks, store.records().length, handlerInvocationCount),
        };
      } catch (error) {
        errors.push(observedError(error));
        if (step.continue_on_error !== true) break;
      }
    }

    const traces: ObservedTrace[] = store.traceEvents().map((event) => ({
      name: `tool.${event.type.toLowerCase()}`,
      data: traceData(event),
    }));

    return {
      state,
      output: summary(tasks, store.records().length, handlerInvocationCount),
      calls,
      events: [],
      traces,
      errors,
      security: [],
      side_effects: sideEffects,
    };
  };
}
