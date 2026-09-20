import type { Logger } from "pino";
import { describe, expect, it } from "vitest";

import type {
  ClaimedJob,
  ClaimedOutboxEvent,
  JobHandler,
  OutboxHandler,
} from "@durbash/infra";
import {
  applicationFailure,
  createTenantScope,
  eventId,
  jobId,
  principalId,
  traceId,
  workspaceId,
  type ActorContext,
  type Clock,
  type IdGenerator,
  type PrincipalId,
  type TenantUnitOfWork,
  type VerifiedIdentity,
} from "@durbash/shared";

import { loadConfig, type KernelConfig } from "../config/index.js";
import { Phase0Worker, retryDelay, type WorkerQueue } from "./phase0-worker.js";

const config = loadConfig({
  NODE_ENV: "test",
  DATABASE_URL: "postgres://app:test@localhost:5432/test",
  DEV_JWT_SECRET: "a-test-secret-that-is-at-least-32-bytes",
  OUTBOX_BACKOFF_BASE_MS: "1000",
  OUTBOX_BACKOFF_CAP_MS: "5000",
});

describe("worker retry schedule", () => {
  it("uses deterministic capped exponential delays", () => {
    expect(
      [1, 2, 3, 4, 5].map((attempt) => retryDelay(attempt, config)),
    ).toEqual([1000, 2000, 4000, 5000, 5000]);
  });
});

describe("worker claim discipline", () => {
  it("uses a queue-scoped principal only for its registered channel queue", async () => {
    const channelQueue = "channel-delivery.twilio-sms.partition";
    const channelPrincipal = principalId(testUuid(901));
    const resolvedIdentities: VerifiedIdentity[] = [];
    const queue = queueWith({
      async claimJobById(input) {
        const base =
          input.queueName === channelQueue
            ? makeJob(501, channelQueue, "conversation.sms.deliver")
            : makeJob(502);
        return { ...base, jobId: input.jobId };
      },
    });
    const channelHandler: JobHandler = {
      queueName: channelQueue,
      jobType: "conversation.sms.deliver",
      payloadVersion: 1,
      async handle() {
        return { ok: true };
      },
    };
    const { logger } = recordingLogger();
    const worker = makeWorker(
      loadWorkerConfig({ OUTBOX_DISPATCHER_ENABLED: "false" }),
      queue,
      logger,
      [],
      [channelHandler],
      new Map([[channelQueue, channelPrincipal]]),
      resolvedIdentities,
    );

    await worker.processExactOnce({
      workspaceId: testWorkspaceId,
      jobId: jobId(testUuid(501)),
      eventId: eventId(testUuid(601)),
      queueName: channelQueue,
    });
    await worker.processExactOnce({
      workspaceId: testWorkspaceId,
      jobId: jobId(testUuid(502)),
      eventId: eventId(testUuid(602)),
      queueName: "foundation",
    });

    expect(resolvedIdentities.map((identity) => identity.principalId)).toEqual([
      channelPrincipal,
      principalId("00000000-0000-7000-8000-000000000900"),
    ]);
  });

  it("lets only a guarded channel handler terminalize revoked authority", async () => {
    const channelQueue = "channel-delivery.twilio-sms.partition";
    const channelPrincipal = principalId(testUuid(901));
    let handledActor: ActorContext | undefined;
    let completed = false;
    const queue = queueWith({
      async claimJobById(input) {
        return {
          ...makeJob(503, channelQueue, "conversation.sms.deliver"),
          jobId: input.jobId,
        };
      },
      async completeJob() {
        completed = true;
        return true;
      },
    });
    const channelHandler: JobHandler = {
      queueName: channelQueue,
      jobType: "conversation.sms.deliver",
      payloadVersion: 1,
      async handle(_job, actor) {
        handledActor = actor;
        return { deliveryStatus: "SUPPRESSED" };
      },
    };
    const { logger } = recordingLogger();
    const authenticationFailure = applicationFailure({
      code: "AUTHENTICATION_REQUIRED",
      category: "AUTHENTICATION",
      retryable: false,
      safeMessage: "Authentication is no longer active",
    });
    const worker = makeWorker(
      loadWorkerConfig({ OUTBOX_DISPATCHER_ENABLED: "false" }),
      queue,
      logger,
      [],
      [channelHandler],
      new Map([[channelQueue, channelPrincipal]]),
      [],
      authenticationFailure,
    );

    await worker.processExactOnce({
      workspaceId: testWorkspaceId,
      jobId: jobId(testUuid(503)),
      eventId: eventId(testUuid(603)),
      queueName: channelQueue,
    });

    expect(completed).toBe(true);
    expect(handledActor).toMatchObject({
      principalId: channelPrincipal,
      membershipRole: "SERVICE",
      grantedPermissions: ["job:execute"],
      permissionsVersion: 0,
    });
  });

  it("records empty ticks at debug level to avoid idle info-log volume", async () => {
    const { logger, entries } = recordingLogger();
    const worker = makeWorker(loadWorkerConfig(), queueWith(), logger);

    await expect(worker.pollOnce()).resolves.toEqual({
      jobsClaimed: 0,
      jobsCompleted: 0,
      outboxClaimed: 0,
      outboxCompleted: 0,
    });
    expect(entries.at(-1)).toMatchObject({
      level: "debug",
      bindings: { event_name: "worker.tick_completed" },
    });
  });

  it("claims jobs and outbox events one at a time immediately before execution", async () => {
    const actions: string[] = [];
    const jobs = [makeJob(101), makeJob(102), makeJob(103)];
    const events = [makeEvent(201), makeEvent(202), makeEvent(203)];
    const jobClaimSizes: number[] = [];
    const outboxClaimSizes: number[] = [];
    const queue = queueWith({
      async claimJobs(input) {
        actions.push(`claim-job:${input.queueName}`);
        jobClaimSizes.push(input.batchSize);
        const next =
          input.queueName === "foundation" ? jobs.shift() : undefined;
        return next === undefined ? [] : [next];
      },
      async completeJob(_scope, job) {
        actions.push(`complete-job:${job.jobId}`);
        return true;
      },
      async claimOutbox(input) {
        actions.push("claim-outbox");
        outboxClaimSizes.push(input.batchSize);
        const next = events.shift();
        return next === undefined ? [] : [next];
      },
      async completeOutbox(_scope, event) {
        actions.push(`complete-outbox:${event.eventId}`);
        return true;
      },
    });
    const handler: OutboxHandler = {
      eventType: "test.event",
      eventVersion: 1,
      async handle(event) {
        actions.push(`handle-outbox:${event.eventId}`);
        return `published:${event.eventId}`;
      },
    };
    const { logger, entries } = recordingLogger();
    const worker = makeWorker(
      loadWorkerConfig({
        JOB_BATCH_SIZE: "2",
        OUTBOX_DISPATCHER_ENABLED: "true",
      }),
      queue,
      logger,
      [handler],
    );

    await expect(worker.pollOnce()).resolves.toEqual({
      jobsClaimed: 2,
      jobsCompleted: 2,
      outboxClaimed: 2,
      outboxCompleted: 2,
    });

    expect(jobClaimSizes).toEqual([1, 1]);
    expect(outboxClaimSizes).toEqual([1, 1]);
    expect(jobs).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(actions).toEqual([
      "claim-job:foundation",
      `complete-job:${makeJob(101).jobId}`,
      "claim-job:foundation",
      `complete-job:${makeJob(102).jobId}`,
      "claim-outbox",
      `handle-outbox:${makeEvent(201).eventId}`,
      `complete-outbox:${makeEvent(201).eventId}`,
      "claim-outbox",
      `handle-outbox:${makeEvent(202).eventId}`,
      `complete-outbox:${makeEvent(202).eventId}`,
    ]);
    expect(entries.at(-1)).toMatchObject({
      level: "info",
      bindings: {
        event_name: "worker.tick_completed",
        jobs_claimed: 2,
        jobs_completed: 2,
        outbox_claimed: 2,
        outbox_completed: 2,
      },
    });
    expect(entries.at(-1)?.bindings["duration_ms"]).toEqual(expect.any(Number));
  });

  it("polls consumer queues before producers so new downstream work waits for the next tick", async () => {
    const pending = new Map<string, ClaimedJob[]>([
      ["upstream", [makeJob(301, "upstream", "test.upstream")]],
      ["downstream", []],
    ]);
    const handled: string[] = [];
    const queue = queueWith({
      async claimJobs(input) {
        const next = pending.get(input.queueName)?.shift();
        return next === undefined ? [] : [next];
      },
    });
    const upstream: JobHandler = {
      queueName: "upstream",
      jobType: "test.upstream",
      payloadVersion: 1,
      async handle() {
        handled.push("upstream");
        pending
          .get("downstream")
          ?.push(makeJob(302, "downstream", "test.downstream"));
        return { ok: true };
      },
    };
    const downstream: JobHandler = {
      queueName: "downstream",
      jobType: "test.downstream",
      payloadVersion: 1,
      async handle() {
        handled.push("downstream");
        return { ok: true };
      },
    };
    const { logger } = recordingLogger();
    const worker = makeWorker(
      loadWorkerConfig({
        JOB_BATCH_SIZE: "1",
        OUTBOX_DISPATCHER_ENABLED: "false",
      }),
      queue,
      logger,
      [],
      [upstream, downstream],
    );

    await expect(worker.pollOnce()).resolves.toMatchObject({
      jobsClaimed: 1,
      jobsCompleted: 1,
    });
    expect(handled).toEqual(["upstream"]);

    await expect(worker.pollOnce()).resolves.toMatchObject({
      jobsClaimed: 1,
      jobsCompleted: 1,
    });
    expect(handled).toEqual(["upstream", "downstream"]);
  });

  it("stops claiming new durable work after drain begins", async () => {
    const jobs = [
      makeJob(351, "drain-test", "test.drain"),
      makeJob(352, "drain-test", "test.drain"),
    ];
    let claims = 0;
    let receivedSignal: AbortSignal | undefined;
    let releaseHandler!: () => void;
    let markHandlerEntered!: () => void;
    const handlerEntered = new Promise<void>((resolve) => {
      markHandlerEntered = resolve;
    });
    const handlerReleased = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    const queue = queueWith({
      async claimJobs(input) {
        if (input.queueName !== "drain-test") return [];
        claims += 1;
        const next = jobs.shift();
        return next === undefined ? [] : [next];
      },
    });
    const handler: JobHandler = {
      queueName: "drain-test",
      jobType: "test.drain",
      payloadVersion: 1,
      async handle(_job, _actor, signal) {
        receivedSignal = signal;
        markHandlerEntered();
        await handlerReleased;
        return { ok: true };
      },
    };
    const { logger } = recordingLogger();
    const worker = makeWorker(
      loadWorkerConfig({
        JOB_BATCH_SIZE: "3",
        JOB_POLL_INTERVAL_MS: "1000",
        OUTBOX_DISPATCHER_ENABLED: "false",
      }),
      queue,
      logger,
      [],
      [handler],
    );
    const abortController = new AbortController();
    const running = worker.run(abortController.signal);

    await handlerEntered;
    expect(receivedSignal).toBe(abortController.signal);
    expect(receivedSignal?.aborted).toBe(false);
    abortController.abort();
    expect(receivedSignal?.aborted).toBe(true);
    releaseHandler();
    await running;

    expect(claims).toBe(1);
    expect(jobs).toHaveLength(1);
  });

  it("logs retryability and a rejected failure transition instead of hiding lease loss", async () => {
    const failedJob = makeJob(401, "failures", "test.failure");
    let claimed = false;
    let recordedErrorCode: string | undefined;
    let recordedAvailableAt: Date | undefined;
    const queue = queueWith({
      async claimJobs(input) {
        if (input.queueName !== "failures" || claimed) return [];
        claimed = true;
        return [failedJob];
      },
      async failJob(_scope, _job, errorCode, availableAt) {
        recordedErrorCode = errorCode;
        recordedAvailableAt = availableAt;
        return false;
      },
    });
    const failingHandler: JobHandler = {
      queueName: "failures",
      jobType: "test.failure",
      payloadVersion: 1,
      async handle() {
        throw applicationFailure({
          code: "NON_RETRYABLE_TEST_FAILURE",
          category: "VALIDATION",
          retryable: false,
          safeMessage: "The test work is invalid",
        });
      },
    };
    const { logger, entries } = recordingLogger();
    const worker = makeWorker(
      loadWorkerConfig({
        JOB_BATCH_SIZE: "1",
        JOB_BACKOFF_BASE_MS: "1250",
        OUTBOX_DISPATCHER_ENABLED: "false",
      }),
      queue,
      logger,
      [],
      [failingHandler],
    );

    await expect(worker.pollOnce()).resolves.toMatchObject({
      jobsClaimed: 1,
      jobsCompleted: 0,
    });

    expect(recordedErrorCode).toBe("NON_RETRYABLE_TEST_FAILURE");
    expect(recordedAvailableAt?.toISOString()).toBe("2026-01-01T00:00:01.250Z");
    const transitionLog = entries.find(
      (entry) =>
        entry.bindings["event_name"] === "worker.failure_transition_lease_lost",
    );
    expect(transitionLog).toMatchObject({
      level: "warn",
      bindings: {
        effect_kind: "job",
        error_code: "NON_RETRYABLE_TEST_FAILURE",
        error_retryable: false,
        retry_delay_ms: 1250,
        transition_applied: false,
      },
    });
  });
});

const testWorkspaceId = workspaceId("00000000-0000-7000-8000-000000000001");
const fixedNow = new Date("2026-01-01T00:00:00.000Z");

function loadWorkerConfig(overrides: NodeJS.ProcessEnv = {}): KernelConfig {
  return loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://app:test@localhost:5432/test",
    DEV_JWT_SECRET: "a-test-secret-that-is-at-least-32-bytes",
    ...overrides,
  });
}

function makeJob(
  suffix: number,
  queueName = "foundation",
  jobType = "foundation.noop",
): ClaimedJob {
  return {
    workspaceId: testWorkspaceId,
    jobId: jobId(testUuid(suffix)),
    queueName,
    jobType,
    partitionKey: `partition-${suffix}`,
    payloadVersion: 1,
    payload:
      jobType === "foundation.noop"
        ? { requestHash: "a".repeat(64) }
        : { test: true },
    attemptCount: 1,
    leaseOwner: "test-worker",
    leaseVersion: 1,
    leaseUntil: new Date("2026-01-01T00:00:30.000Z"),
  };
}

function makeEvent(suffix: number): ClaimedOutboxEvent {
  return {
    workspaceId: testWorkspaceId,
    eventId: eventId(testUuid(suffix)),
    eventType: "test.event",
    eventVersion: 1,
    aggregateType: "test",
    aggregateId: `aggregate-${suffix}`,
    aggregateVersion: 1,
    occurredAt: fixedNow.toISOString(),
    traceId: traceId(testUuid(suffix + 1000)),
    correlationId: `correlation-${suffix}`,
    payload: Object.freeze({ test: true }),
    attemptCount: 1,
    leaseOwner: "test-worker",
    leaseVersion: 1,
    leaseUntil: new Date("2026-01-01T00:00:30.000Z"),
  };
}

function testUuid(suffix: number): string {
  return `00000000-0000-7000-8000-${suffix.toString().padStart(12, "0")}`;
}

function queueWith(overrides: Partial<WorkerQueue> = {}): WorkerQueue {
  return {
    async claimJobs() {
      return [];
    },
    async claimJobById() {
      return null;
    },
    async claimOutbox() {
      return [];
    },
    async claimOutboxById() {
      return null;
    },
    async completeJob() {
      return true;
    },
    async failJob() {
      return true;
    },
    async completeOutbox() {
      return true;
    },
    async failOutbox() {
      return true;
    },
    ...overrides,
  };
}

function makeWorker(
  workerConfig: KernelConfig,
  queue: WorkerQueue,
  logger: Logger,
  outboxHandlers: readonly OutboxHandler[] = [],
  jobHandlers: readonly JobHandler[] = [],
  jobPrincipalByQueue: ReadonlyMap<string, PrincipalId> = new Map(),
  resolvedIdentities: VerifiedIdentity[] = [],
  resolveActorFailure?: Error,
): Phase0Worker {
  const unitOfWork: TenantUnitOfWork = {
    async withIdentity<T>(
      identity: VerifiedIdentity,
      work: Parameters<TenantUnitOfWork["withIdentity"]>[1],
    ): Promise<T> {
      return work(createTenantScope(identity)) as Promise<T>;
    },
    async withActor<T>(
      actor: ActorContext,
      work: Parameters<TenantUnitOfWork["withActor"]>[1],
    ): Promise<T> {
      return work(createTenantScope(actor)) as Promise<T>;
    },
  };
  const resolveActor = {
    async execute(identity: VerifiedIdentity): Promise<ActorContext> {
      resolvedIdentities.push(identity);
      if (resolveActorFailure !== undefined) throw resolveActorFailure;
      return Object.freeze({
        ...identity,
        membershipRole: "SERVICE" as const,
        grantedPermissions: Object.freeze(["job:execute", "outbox:dispatch"]),
        permissionsVersion: 1,
      });
    },
  };
  const clock: Clock = { now: () => fixedNow };
  const ids: IdGenerator = { next: () => testUuid(999) };
  return new Phase0Worker(
    workerConfig,
    "test-worker",
    queue,
    unitOfWork,
    resolveActor,
    outboxHandlers,
    clock,
    ids,
    logger,
    jobHandlers,
    jobPrincipalByQueue,
  );
}

interface RecordedLog {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly bindings: Readonly<Record<string, unknown>>;
  readonly message: string;
}

function recordingLogger(): {
  readonly logger: Logger;
  readonly entries: RecordedLog[];
} {
  const entries: RecordedLog[] = [];
  const write =
    (level: RecordedLog["level"]) =>
    (bindings: Readonly<Record<string, unknown>>, message: string): void => {
      entries.push({ level, bindings, message });
    };
  return {
    logger: {
      debug: write("debug"),
      info: write("info"),
      warn: write("warn"),
      error: write("error"),
    } as unknown as Logger,
    entries,
  };
}
