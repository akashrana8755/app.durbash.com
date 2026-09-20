import { performance } from "node:perf_hooks";

import type { Logger } from "pino";

import type { ResolveActor } from "@durbash/iam";
import {
  isApplicationFailure,
  principalId,
  requestId,
  traceId,
  type ActorContext,
  type Clock,
  type EventId,
  type IdGenerator,
  type JobId,
  type PrincipalId,
  type TenantUnitOfWork,
  type VerifiedIdentity,
  type WorkspaceId,
} from "@durbash/shared";
import type {
  ClaimedJob,
  ClaimedOutboxEvent,
  JobHandler,
  OutboxHandler,
} from "@durbash/infra";
import type { PostgresWorkQueue } from "@durbash/infra/postgres";

import type { KernelConfig } from "../config/index.js";

const workerPrincipalId = principalId("00000000-0000-7000-8000-000000000900");

export interface WorkerTickResult {
  readonly jobsClaimed: number;
  readonly jobsCompleted: number;
  readonly outboxClaimed: number;
  readonly outboxCompleted: number;
}

interface WorkerTickSelection {
  readonly jobs: boolean;
  readonly outbox: boolean;
}

export interface ExactWorkTarget {
  readonly workspaceId: WorkspaceId;
  readonly jobId: JobId;
  readonly eventId: EventId;
  readonly queueName?: string;
}

export type WorkerQueue = Pick<
  PostgresWorkQueue,
  | "claimJobs"
  | "claimJobById"
  | "claimOutbox"
  | "claimOutboxById"
  | "completeJob"
  | "failJob"
  | "completeOutbox"
  | "failOutbox"
>;

type WorkerActorResolver = Pick<ResolveActor, "execute">;

interface WorkerErrorClassification {
  readonly code: string;
  readonly retryable: boolean | null;
}

export class Phase0Worker {
  private readonly outboxHandlers: ReadonlyMap<string, OutboxHandler>;
  private readonly jobHandlers: ReadonlyMap<string, JobHandler>;
  private readonly queueNames: readonly string[];
  private readonly jobPrincipalByQueue: ReadonlyMap<string, PrincipalId>;

  constructor(
    private readonly config: KernelConfig,
    private readonly workerId: string,
    private readonly queue: WorkerQueue,
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly resolveActor: WorkerActorResolver,
    handlers: readonly OutboxHandler[],
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly logger: Logger,
    jobHandlers: readonly JobHandler[] = [],
    jobPrincipalByQueue: ReadonlyMap<string, PrincipalId> = new Map(),
  ) {
    const entries = handlers.map(
      (handler) =>
        [`${handler.eventType}@${handler.eventVersion}`, handler] as const,
    );
    if (new Set(entries.map(([key]) => key)).size !== entries.length) {
      throw new Error("Outbox handler type/version pairs must be unique");
    }
    this.outboxHandlers = new Map(entries);
    const jobEntries = jobHandlers.map(
      (handler) =>
        [
          `${handler.queueName}:${handler.jobType}@${handler.payloadVersion}`,
          handler,
        ] as const,
    );
    if (new Set(jobEntries.map(([key]) => key)).size !== jobEntries.length) {
      throw new Error("Job handler queue/type/version tuples must be unique");
    }
    this.jobHandlers = new Map(jobEntries);
    this.jobPrincipalByQueue = new Map(jobPrincipalByQueue);
    for (const queueName of this.jobPrincipalByQueue.keys()) {
      const scopedHandlers = jobHandlers.filter(
        (handler) => handler.queueName === queueName,
      );
      if (
        scopedHandlers.length !== 1 ||
        scopedHandlers[0]?.jobType !== "conversation.sms.deliver" ||
        scopedHandlers[0].payloadVersion !== 1
      ) {
        throw new Error(
          "A queue-specific worker principal requires one guarded SMS delivery handler",
        );
      }
    }
    // Handlers are registered producer-before-consumer. Polling those queues in
    // reverse order preserves a tick boundary for downstream work without
    // leasing it early: work emitted by an upstream handler is first eligible
    // on the next tick.
    const handlerQueueNames = [
      ...new Set(jobHandlers.map((handler) => handler.queueName)),
    ].filter((queueName) => queueName !== "foundation");
    this.queueNames = [...handlerQueueNames.reverse(), "foundation"];
  }

  async pollOnce(): Promise<WorkerTickResult> {
    return this.pollSelected(
      { jobs: this.config.worker.enabled, outbox: this.config.outbox.enabled },
      undefined,
    );
  }

  private async pollSelected(
    selection: WorkerTickSelection,
    signal: AbortSignal | undefined,
  ): Promise<WorkerTickResult> {
    const startedAt = performance.now();
    try {
      const result = await this.executeTick(selection, signal);
      const logLevel =
        result.jobsClaimed + result.outboxClaimed === 0 ? "debug" : "info";
      this.logger[logLevel](
        {
          event_name: "worker.tick_completed",
          duration_ms: elapsedMilliseconds(startedAt),
          jobs_claimed: result.jobsClaimed,
          jobs_completed: result.jobsCompleted,
          outbox_claimed: result.outboxClaimed,
          outbox_completed: result.outboxCompleted,
        },
        "worker tick completed",
      );
      return result;
    } catch (error) {
      const classification = classifyWorkerError(error);
      this.logger.error(
        {
          event_name: "worker.tick_failed",
          duration_ms: elapsedMilliseconds(startedAt),
          error_code: classification.code,
          error_retryable: classification.retryable,
        },
        "worker tick failed",
      );
      throw error;
    }
  }

  private async executeTick(
    selection: WorkerTickSelection,
    signal: AbortSignal | undefined,
  ): Promise<WorkerTickResult> {
    let jobsClaimed = 0;
    let jobsCompleted = 0;
    if (selection.jobs && !signal?.aborted) {
      for (const queueName of this.queueNames) {
        if (signal?.aborted) break;
        let queueClaims = 0;
        while (queueClaims < this.config.worker.batchSize && !signal?.aborted) {
          // Claim immediately before execution. A batch claim can leave later
          // records holding leases while an earlier slow handler is running.
          const [job] = await this.queue.claimJobs({
            workerId: this.workerId,
            queueName,
            batchSize: 1,
            leaseMs: this.config.worker.leaseMs,
          });
          if (job === undefined) break;
          queueClaims += 1;
          jobsClaimed += 1;
          // Stop this queue after a failure so an immediately retryable item is
          // not reclaimed repeatedly by the same worker tick.
          if (!(await this.handleJob(job, signal))) break;
          jobsCompleted += 1;
        }
      }
    }

    let outboxClaimed = 0;
    let outboxCompleted = 0;
    if (selection.outbox && !signal?.aborted) {
      for (
        let processed = 0;
        processed < this.config.worker.batchSize && !signal?.aborted;
        processed += 1
      ) {
        // Outbox dispatch uses the same bounded, just-in-time claim discipline
        // as jobs so every lease starts immediately before its handler.
        const [event] = await this.queue.claimOutbox({
          workerId: this.workerId,
          batchSize: 1,
          leaseMs: this.config.outbox.leaseMs,
        });
        if (event === undefined) break;
        outboxClaimed += 1;
        // Stop after a failed transition. This avoids immediately reclaiming a
        // record when the database clock is ahead of the process clock.
        if (!(await this.handleOutbox(event))) break;
        outboxCompleted += 1;
      }
    }

    return {
      jobsClaimed,
      jobsCompleted,
      outboxClaimed,
      outboxCompleted,
    };
  }

  async processExactOnce(target: ExactWorkTarget): Promise<WorkerTickResult> {
    const job = this.config.worker.enabled
      ? await this.queue.claimJobById({
          workerId: this.workerId,
          queueName: target.queueName ?? "foundation",
          workspaceId: target.workspaceId,
          jobId: target.jobId,
          leaseMs: this.config.worker.leaseMs,
        })
      : null;
    const jobsCompleted = job !== null && (await this.handleJob(job)) ? 1 : 0;

    const event = this.config.outbox.enabled
      ? await this.queue.claimOutboxById({
          workerId: this.workerId,
          workspaceId: target.workspaceId,
          eventId: target.eventId,
          leaseMs: this.config.outbox.leaseMs,
        })
      : null;
    const outboxCompleted =
      event !== null && (await this.handleOutbox(event)) ? 1 : 0;

    return {
      jobsClaimed: job === null ? 0 : 1,
      jobsCompleted,
      outboxClaimed: event === null ? 0 : 1,
      outboxCompleted,
    };
  }

  async run(signal: AbortSignal): Promise<void> {
    let nextJobPollAt = performance.now();
    let nextOutboxPollAt = nextJobPollAt;
    while (!signal.aborted) {
      const now = performance.now();
      const jobsDue = this.config.worker.enabled && now >= nextJobPollAt;
      const outboxDue = this.config.outbox.enabled && now >= nextOutboxPollAt;

      if (!jobsDue && !outboxDue) {
        const nextEnabledPollAt = Math.min(
          this.config.worker.enabled ? nextJobPollAt : Number.POSITIVE_INFINITY,
          this.config.outbox.enabled
            ? nextOutboxPollAt
            : Number.POSITIVE_INFINITY,
        );
        const delayMs = Number.isFinite(nextEnabledPollAt)
          ? Math.max(1, Math.ceil(nextEnabledPollAt - now))
          : 1000;
        await abortableDelay(delayMs, signal);
        continue;
      }

      try {
        await this.pollSelected({ jobs: jobsDue, outbox: outboxDue }, signal);
      } catch {
        // pollSelected records a bounded failure classification and duration.
      }
      const completedAt = performance.now();
      if (jobsDue) {
        nextJobPollAt = completedAt + this.config.worker.pollIntervalMs;
      }
      if (outboxDue) {
        nextOutboxPollAt = completedAt + this.config.outbox.pollIntervalMs;
      }
    }
  }

  private async handleJob(
    job: ClaimedJob,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const queuePrincipalId = this.jobPrincipalByQueue.get(job.queueName);
    const identity = this.serviceIdentity(job.workspaceId, queuePrincipalId);
    try {
      let actor: ActorContext;
      try {
        actor = await this.resolveActor.execute(identity);
        requireWorkerPermission(actor, "job:execute");
      } catch (error) {
        if (
          queuePrincipalId === undefined ||
          !isChannelAuthorityTerminalizationFailure(error)
        ) {
          throw error;
        }
        // A revoked channel principal must still reach the channel handler's
        // worker-only database fence so the attempt can be durably suppressed
        // instead of cycling to DEAD_LETTER. This actor grants no authority by
        // itself: the handler can send only when the SECURITY DEFINER fence
        // validates the current principal, membership, permission, binding,
        // address, consent, workspace, and agent state in one transaction.
        actor = channelAuthorityTerminalizationActor(identity);
      }
      const result = await this.executeJobHandler(job, actor, signal);
      const completed = await this.unitOfWork.withActor(actor, (scope) =>
        this.queue.completeJob(scope, job, result),
      );
      this.logFenceResult("job", job.jobId, job.workspaceId, completed);
      return completed;
    } catch (error) {
      await this.failJob(identity, job, classifyWorkerError(error));
      return false;
    }
  }

  private async executeJobHandler(
    job: ClaimedJob,
    actor: ActorContext,
    signal?: AbortSignal,
  ): Promise<Readonly<Record<string, unknown>>> {
    if (job.queueName === "foundation" && job.jobType === "foundation.noop") {
      validateFoundationJob(job);
      return { ok: true, requestHash: job.payload["requestHash"] };
    }
    const handler = this.jobHandlers.get(
      `${job.queueName}:${job.jobType}@${job.payloadVersion}`,
    );
    if (handler === undefined) {
      throw new WorkerFailure("JOB_HANDLER_NOT_FOUND");
    }
    return handler.handle(job, actor, signal);
  }

  private async handleOutbox(event: ClaimedOutboxEvent): Promise<boolean> {
    const identity = this.serviceIdentity(event.workspaceId);
    try {
      const actor = await this.resolveActor.execute(identity);
      requireWorkerPermission(actor, "outbox:dispatch");
      validateOutboxEnvelope(event);
      const handler = this.outboxHandlers.get(
        `${event.eventType}@${event.eventVersion}`,
      );
      if (handler === undefined) {
        throw new WorkerFailure("OUTBOX_HANDLER_NOT_FOUND");
      }
      const publishReference = await handler.handle(event);
      const completed = await this.unitOfWork.withActor(actor, (scope) =>
        this.queue.completeOutbox(scope, event, {
          consumerName: this.config.outbox.consumerName,
          handlerVersion: this.config.outbox.handlerVersion,
          publishReference,
        }),
      );
      this.logFenceResult(
        "outbox_event",
        event.eventId,
        event.workspaceId,
        completed,
      );
      return completed;
    } catch (error) {
      await this.failOutbox(identity, event, classifyWorkerError(error));
      return false;
    }
  }

  private async failJob(
    identity: VerifiedIdentity,
    job: ClaimedJob,
    error: WorkerErrorClassification,
  ): Promise<void> {
    const retryDelayMs = jobRetryDelay(job.attemptCount, this.config);
    const availableAt = new Date(this.clock.now().getTime() + retryDelayMs);
    try {
      const transitioned = await this.unitOfWork.withIdentity(
        identity,
        (scope) => this.queue.failJob(scope, job, error.code, availableAt),
      );
      this.logFailureTransition(
        "job",
        job.jobId,
        job.workspaceId,
        error,
        retryDelayMs,
        transitioned,
      );
    } catch (failureError) {
      const transitionFailure = classifyWorkerError(failureError);
      this.logger.error(
        {
          event_name: "worker.job_fail_transition_failed",
          workspace_id: job.workspaceId,
          job_id: job.jobId,
          error_code: error.code,
          error_retryable: error.retryable,
          transition_error_code: transitionFailure.code,
          transition_error_retryable: transitionFailure.retryable,
        },
        "job failure transition failed",
      );
    }
  }

  private async failOutbox(
    identity: VerifiedIdentity,
    event: ClaimedOutboxEvent,
    error: WorkerErrorClassification,
  ): Promise<void> {
    const retryDelayMs = retryDelay(event.attemptCount, this.config);
    const availableAt = new Date(this.clock.now().getTime() + retryDelayMs);
    try {
      const transitioned = await this.unitOfWork.withIdentity(
        identity,
        (scope) => this.queue.failOutbox(scope, event, error.code, availableAt),
      );
      this.logFailureTransition(
        "outbox_event",
        event.eventId,
        event.workspaceId,
        error,
        retryDelayMs,
        transitioned,
      );
    } catch (failureError) {
      const transitionFailure = classifyWorkerError(failureError);
      this.logger.error(
        {
          event_name: "worker.outbox_fail_transition_failed",
          workspace_id: event.workspaceId,
          event_id: event.eventId,
          error_code: error.code,
          error_retryable: error.retryable,
          transition_error_code: transitionFailure.code,
          transition_error_retryable: transitionFailure.retryable,
        },
        "outbox failure transition failed",
      );
    }
  }

  private serviceIdentity(
    workspaceId: WorkspaceId,
    queuePrincipalId: PrincipalId = workerPrincipalId,
  ): VerifiedIdentity {
    return Object.freeze({
      requestId: requestId(this.ids.next()),
      traceId: traceId(this.ids.next()),
      workspaceId,
      principalId: queuePrincipalId,
      principalType: "SERVICE",
      authenticationMethod: "API_KEY",
    });
  }

  private logFenceResult(
    kind: string,
    id: string,
    workspaceId: WorkspaceId,
    completed: boolean,
  ): void {
    this.logger[completed ? "info" : "warn"](
      {
        event_name: completed
          ? "worker.effect_completed"
          : "worker.stale_lease_rejected",
        effect_kind: kind,
        effect_id: id,
        workspace_id: workspaceId,
      },
      completed ? "worker effect completed" : "stale worker lease rejected",
    );
  }

  private logFailureTransition(
    kind: string,
    id: string,
    workspaceId: WorkspaceId,
    error: WorkerErrorClassification,
    retryDelayMs: number,
    transitioned: boolean,
  ): void {
    this.logger.warn(
      {
        event_name: transitioned
          ? "worker.effect_failure_recorded"
          : "worker.failure_transition_lease_lost",
        effect_kind: kind,
        effect_id: id,
        workspace_id: workspaceId,
        error_code: error.code,
        error_retryable: error.retryable,
        retry_delay_ms: retryDelayMs,
        transition_applied: transitioned,
      },
      transitioned
        ? "worker effect failure recorded"
        : "worker failure transition rejected after lease loss",
    );
  }
}

class WorkerFailure extends Error {
  constructor(
    readonly code: string,
    readonly retryable = false,
  ) {
    super(code);
  }
}

function classifyWorkerError(error: unknown): WorkerErrorClassification {
  if (error instanceof WorkerFailure) {
    return { code: error.code, retryable: error.retryable };
  }
  if (isApplicationFailure(error)) {
    return { code: error.code, retryable: error.retryable };
  }
  return { code: "WORKER_HANDLER_FAILED", retryable: null };
}

function requireWorkerPermission(
  actor: ActorContext,
  permission: "job:execute" | "outbox:dispatch",
): void {
  if (!actor.grantedPermissions.includes(permission)) {
    throw new WorkerFailure("WORKER_PERMISSION_DENIED");
  }
}

function validateFoundationJob(job: ClaimedJob): void {
  if (job.jobType !== "foundation.noop") {
    throw new WorkerFailure("JOB_HANDLER_NOT_FOUND");
  }
  const keys = Object.keys(job.payload);
  if (
    job.payloadVersion !== 1 ||
    keys.length !== 1 ||
    keys[0] !== "requestHash" ||
    typeof job.payload["requestHash"] !== "string" ||
    !/^[0-9a-f]{64}$/.test(job.payload["requestHash"])
  ) {
    throw new WorkerFailure("JOB_PAYLOAD_INVALID");
  }
}

function validateOutboxEnvelope(event: ClaimedOutboxEvent): void {
  if (
    event.eventType.trim() === "" ||
    event.eventVersion < 1 ||
    event.aggregateType.trim() === "" ||
    event.aggregateId.trim() === "" ||
    event.aggregateVersion < 1 ||
    !Number.isFinite(Date.parse(event.occurredAt)) ||
    event.correlationId.trim() === "" ||
    (event.causationId !== undefined && event.causationId.trim() === "")
  ) {
    throw new WorkerFailure("OUTBOX_ENVELOPE_INVALID");
  }
}

function channelAuthorityTerminalizationActor(
  identity: VerifiedIdentity,
): ActorContext {
  return Object.freeze({
    ...identity,
    membershipRole: "SERVICE",
    grantedPermissions: Object.freeze(["job:execute"]),
    permissionsVersion: 0,
  });
}

function isChannelAuthorityTerminalizationFailure(error: unknown): boolean {
  return (
    (error instanceof WorkerFailure &&
      error.code === "WORKER_PERMISSION_DENIED") ||
    (isApplicationFailure(error) && error.code === "AUTHENTICATION_REQUIRED")
  );
}

export function retryDelay(attempt: number, config: KernelConfig): number {
  return Math.min(
    config.outbox.backoffBaseMs * 2 ** Math.max(0, attempt - 1),
    config.outbox.backoffCapMs,
  );
}

export function jobRetryDelay(attempt: number, config: KernelConfig): number {
  return Math.min(
    config.worker.backoffBaseMs * 2 ** Math.max(0, attempt - 1),
    config.worker.backoffCapMs,
  );
}

function abortableDelay(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function elapsedMilliseconds(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}
