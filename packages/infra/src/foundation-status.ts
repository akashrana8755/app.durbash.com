import type { TenantScope, WorkspaceId } from "@durbash/shared";

export interface FoundationStatus {
  readonly workspaceId: WorkspaceId;
  readonly databaseRole: string;
  readonly queuedJobs: number;
  readonly runningJobs: number;
  readonly deadLetterJobs: number;
  readonly pendingOutboxEvents: number;
  readonly processingOutboxEvents: number;
  readonly deadLetterOutboxEvents: number;
  readonly oldestQueuedJobAt: string | null;
  readonly oldestPendingOutboxEventAt: string | null;
  readonly migrationVersion: number | null;
}

export interface FoundationStatusRepository {
  read(scope: TenantScope): Promise<FoundationStatus>;
}
