import type { WorkspaceId } from "@durbash/shared";

export type WorkspaceStatus = "ACTIVE" | "SUSPENDED" | "DELETING";

export interface Workspace {
  readonly workspaceId: WorkspaceId;
  readonly slug: string;
  readonly status: WorkspaceStatus;
  readonly capabilitiesVersion: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}
