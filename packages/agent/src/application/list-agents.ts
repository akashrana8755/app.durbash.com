import type { ActorContext, TenantUnitOfWork } from "@durbash/shared";

import type { Agent } from "../domain/agent.js";
import type { AgentRepository } from "./ports/agent-repository.js";

export class ListAgents {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly agents: AgentRepository,
  ) {}

  execute(actor: ActorContext): Promise<readonly Agent[]> {
    return this.unitOfWork.withActor(actor, (scope) => this.agents.list(scope));
  }
}
