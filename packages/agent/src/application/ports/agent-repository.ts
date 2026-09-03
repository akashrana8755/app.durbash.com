import type { AgentId, TenantScope } from "@durbash/shared";

import type { Agent } from "../../domain/agent.js";

export interface AgentRepository {
  list(scope: TenantScope): Promise<readonly Agent[]>;
  findById(scope: TenantScope, agentId: AgentId): Promise<Agent | null>;
}
