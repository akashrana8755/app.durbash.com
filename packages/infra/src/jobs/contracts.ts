import type { ActorContext, JobId, WorkspaceId } from "@durbash/shared";

export type JobStatus =
  "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "DEAD_LETTER" | "CANCELLED";

export interface ClaimedJob {
  readonly workspaceId: WorkspaceId;
  readonly jobId: JobId;
  readonly queueName: string;
  readonly jobType: string;
  readonly partitionKey: string;
  readonly payloadVersion: number;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly attemptCount: number;
  readonly leaseOwner: string;
  readonly leaseVersion: number;
  readonly leaseUntil: Date;
}

export interface JobHandler {
  readonly queueName: string;
  readonly jobType: string;
  readonly payloadVersion: number;
  handle(
    job: ClaimedJob,
    actor: ActorContext,
    signal?: AbortSignal,
  ): Promise<Readonly<Record<string, unknown>>>;
}
