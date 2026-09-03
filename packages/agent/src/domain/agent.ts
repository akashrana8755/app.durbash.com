import type { AgentId, WorkspaceId } from "@durbash/shared";

export type AgentStatus = "DRAFT" | "ACTIVE" | "SUSPENDED";

export interface Agent {
  readonly workspaceId: WorkspaceId;
  readonly agentId: AgentId;
  readonly displayName: string;
  readonly status: AgentStatus;
  readonly currentConfigVersion: number;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}
