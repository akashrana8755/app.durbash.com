import type { LlmToolCall } from "@durbash/llm";
import type {
  ToolExecutor,
  ToolRegistry,
  ToolExecutionScope,
} from "@durbash/tools";

import type { AgentToolRuntimePort } from "./ports.js";
import type { AgentRunRecord } from "./types.js";

export interface AgentToolScopeFactory {
  create(run: AgentRunRecord): ToolExecutionScope;
}

export class AgentToolScopeMismatch extends Error {
  constructor() {
    super("Tool execution scope does not match the AgentRun");
    this.name = "AgentToolScopeMismatch";
  }
}

function verifiedScope(
  factory: AgentToolScopeFactory,
  run: AgentRunRecord,
): ToolExecutionScope {
  const scope = factory.create(run);
  if (
    scope.workspaceId !== run.workspaceId ||
    scope.agentId !== run.agentId ||
    scope.agentRunId !== run.id ||
    scope.conversationId !== run.conversationId
  ) {
    throw new AgentToolScopeMismatch();
  }
  return scope;
}

/** Connects the generic Agent Runtime to the closed Tool Runtime registry. */
export class RegistryBackedAgentToolRuntime implements AgentToolRuntimePort {
  constructor(
    private readonly registry: ToolRegistry,
    private readonly executor: ToolExecutor,
    private readonly scopeFactory: AgentToolScopeFactory,
  ) {}

  listVisible(run: AgentRunRecord) {
    return this.registry.listVisible(verifiedScope(this.scopeFactory, run));
  }

  execute(run: AgentRunRecord, call: LlmToolCall) {
    return this.executor.execute(verifiedScope(this.scopeFactory, run), {
      id: call.id,
      name: call.name,
      arguments: call.arguments,
    });
  }
}
