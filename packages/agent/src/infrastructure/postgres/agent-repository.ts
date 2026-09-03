import { sql } from "kysely";

import {
  agentId,
  workspaceId,
  type AgentId,
  type TenantScope,
} from "@durbash/shared";
import { tenantDatabase } from "@durbash/infra/postgres";

import type { AgentRepository } from "../../application/ports/agent-repository.js";
import type { Agent, AgentStatus } from "../../domain/agent.js";

interface AgentRow {
  workspace_id: string;
  agent_id: string;
  display_name: string;
  status: AgentStatus;
  current_config_version: string | number;
  version: string | number;
  created_at: Date;
  updated_at: Date;
}

function mapAgent(row: AgentRow): Agent {
  return {
    workspaceId: workspaceId(row.workspace_id),
    agentId: agentId(row.agent_id),
    displayName: row.display_name,
    status: row.status,
    currentConfigVersion: Number(row.current_config_version),
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class PostgresAgentRepository implements AgentRepository {
  async list(scope: TenantScope): Promise<readonly Agent[]> {
    const result = await sql<AgentRow>`
      SELECT workspace_id,
             agent_id,
             display_name,
             status,
             current_config_version,
             version,
             created_at,
             updated_at
      FROM agent.agents
      WHERE workspace_id = ${scope.workspaceId}::uuid
      ORDER BY created_at, agent_id
    `.execute(tenantDatabase(scope));
    return result.rows.map(mapAgent);
  }

  async findById(
    scope: TenantScope,
    requestedAgentId: AgentId,
  ): Promise<Agent | null> {
    const result = await sql<AgentRow>`
      SELECT workspace_id,
             agent_id,
             display_name,
             status,
             current_config_version,
             version,
             created_at,
             updated_at
      FROM agent.agents
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND agent_id = ${requestedAgentId}::uuid
      LIMIT 1
    `.execute(tenantDatabase(scope));
    const row = result.rows[0];
    return row === undefined ? null : mapAgent(row);
  }
}
