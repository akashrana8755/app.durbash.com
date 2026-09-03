import {
  applicationFailure,
  type ActorContext,
  type AgentId,
  type TenantUnitOfWork,
} from "@durbash/shared";

import type { Agent } from "../domain/agent.js";
import type { AgentRepository } from "./ports/agent-repository.js";

export class GetAgent {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly agents: AgentRepository,
  ) {}

  async execute(actor: ActorContext, agentId: AgentId): Promise<Agent> {
    const agent = await this.unitOfWork.withActor(actor, (scope) =>
      this.agents.findById(scope, agentId),
    );
    if (agent === null) {
      throw applicationFailure({
        code: "RESOURCE_NOT_FOUND",
        category: "NOT_FOUND",
        retryable: false,
        safeMessage: "The requested resource was not found",
      });
    }
    return agent;
  }
}
