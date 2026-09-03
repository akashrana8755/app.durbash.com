import { randomUUID } from "node:crypto";

import type {
  JsonObject,
  ObservedCall,
  ObservedError,
  ObservedEvent,
  ObservedSecuritySignal,
  ObservedSideEffect,
  ObservedTrace,
  ScenarioExecutor,
} from "@durbash/evaluation";
import {
  eventId,
  isApplicationFailure,
  jobId,
  sha256,
  workspaceId,
} from "@durbash/shared";

import { signDevelopmentToken } from "../auth/index.js";
import {
  createApplication,
  createWorker,
  type KernelApplication,
  type WorkerApplication,
} from "../composition/index.js";
import {
  requireMigrationDatabaseUrl,
  type KernelConfig,
} from "../config/index.js";
import {
  assertEvaluationDatabaseTarget,
  clearFoundationProbeEvaluationState,
  inspectFoundationProbe,
  type FoundationProbeDurableState,
  type FoundationProbeEvaluationOwner,
} from "../testing/evaluation-database.js";
import {
  agentA,
  agentB,
  principalB,
  workspaceB,
} from "../testing/test-environment.js";
import {
  assertSafeEvaluationDatabaseTopology,
  authorizedEvaluationDatabaseUrl,
  type KernelEvaluationAuthorization,
} from "./evaluation-safety.js";

export const KERNEL_PHASE0_ADAPTER = "kernel.phase0.v1";
const foundationProbeAction = "kernel.foundation_probe.v1";
const foundationProbeLabel = "evaluation-kernel-probe";

interface ProbeResponse {
  readonly replayed: boolean;
  readonly resultReference: string;
}

interface WhoAmIResponse {
  readonly authenticationMethod: string;
  readonly membershipRole: string;
  readonly principalId: string;
  readonly workspaceId: string;
}

interface ErrorResponse {
  readonly error?: { readonly code?: string };
}

function observeError(
  errors: ObservedError[],
  error: unknown,
  message = "Kernel evaluation execution failed",
): void {
  errors.push({
    name: error instanceof Error ? error.name : "Error",
    ...(isApplicationFailure(error) ? { code: error.code } : {}),
    message,
  });
}

function durableObservation(durable: FoundationProbeDurableState): JsonObject {
  return {
    idempotencyCount: durable.idempotencyCount,
    idempotencyStatus: durable.idempotencyStatus,
    jobCount: durable.jobCount,
    jobStatus: durable.jobStatus,
    jobAttemptCount: durable.jobAttemptCount,
    outboxCount: durable.outboxCount,
    outboxStatus: durable.outboxStatus,
    outboxAttemptCount: durable.outboxAttemptCount,
    eventVersion: durable.eventVersion,
    auditCount: durable.auditCount,
    auditActorType: durable.auditActorType,
    auditAuthenticationMethod: durable.auditAuthenticationMethod,
    inboxCount: durable.inboxCount,
  };
}

export function createKernelPhase0V1Executor(
  config: KernelConfig,
  evaluationAuthorization: KernelEvaluationAuthorization,
): ScenarioExecutor {
  return async (scenario) => {
    const migrationUrl = requireMigrationDatabaseUrl(config);
    const state: JsonObject = {};
    const calls: ObservedCall[] = [];
    const events: ObservedEvent[] = [];
    const traces: ObservedTrace[] = [];
    const errors: ObservedError[] = [];
    const security: ObservedSecuritySignal[] = [];
    const sideEffects: ObservedSideEffect[] = [];
    let application: KernelApplication | undefined;
    let worker: WorkerApplication | undefined;
    let evaluationOwner: FoundationProbeEvaluationOwner | undefined;

    try {
      if (config.environment !== "test") {
        throw new Error(
          "Kernel evaluation configuration requires the test environment",
        );
      }
      assertSafeEvaluationDatabaseTopology({
        applicationUrl: config.database.url,
        evaluationUrl: authorizedEvaluationDatabaseUrl(evaluationAuthorization),
        migrationUrl,
        workerUrl: config.database.workerUrl,
      });
      if (
        !config.internalHarnessEnabled ||
        !config.worker.enabled ||
        !config.outbox.enabled
      ) {
        throw new Error(
          "Kernel evaluation requires the internal harness, worker, and outbox dispatcher",
        );
      }
      if (scenario.fixtures.workspace !== workspaceB) {
        throw new Error(
          "Kernel Phase 0 evaluation must use the dedicated evaluation workspace",
        );
      }
      if (scenario.steps.length !== 1) {
        throw new Error(
          "Kernel Phase 0 evaluation requires exactly one versioned step",
        );
      }
      const step = scenario.steps[0];
      if (step === undefined || step.action !== foundationProbeAction) {
        throw new Error(
          `Unsupported kernel evaluation action: ${step?.action ?? "missing"}`,
        );
      }
      if (
        step.input === undefined ||
        step.input === null ||
        typeof step.input !== "object" ||
        Array.isArray(step.input)
      ) {
        throw new TypeError(`${foundationProbeAction} input must be an object`);
      }
      const idempotencyLabel = step.input["idempotencyKey"];
      const value = step.input["value"];
      if (
        idempotencyLabel !== foundationProbeLabel ||
        typeof value !== "string"
      ) {
        throw new TypeError(
          `${foundationProbeAction} requires the reserved idempotency label and a string value`,
        );
      }

      const evaluationNonce = randomUUID();
      const idempotencyKey = `__durbash_eval__:kernel.foundation-reliability@1:${evaluationNonce}`;
      const requestHash = sha256({
        operation: "foundation.probe@1",
        value,
      });
      const workerId = `durbash-eval:${evaluationNonce}`;
      evaluationOwner = {
        workspaceId: workspaceB,
        principalId: principalB,
        idempotencyKey,
        requestHash,
        inboxConsumerName: `${config.outbox.consumerName}@${config.outbox.handlerVersion}`,
        workerId,
      };

      await assertEvaluationDatabaseTarget(evaluationAuthorization);
      application = await createApplication(config);
      worker = await createWorker(config, {
        runContinuously: false,
        workerId,
      });
      const token = await signDevelopmentToken({
        auth: config.auth,
        workspaceId: workspaceB,
        principalId: principalB,
        principalType: "HUMAN",
      });
      const authorization = { authorization: `Bearer ${token}` };

      const whoAmIResponse = await application.http.inject({
        method: "GET",
        url: "/internal/whoami",
        headers: authorization,
      });
      const agentsResponse = await application.http.inject({
        method: "GET",
        url: "/internal/agents",
        headers: authorization,
      });
      const request = {
        method: "POST" as const,
        url: "/internal/foundation/probe",
        headers: {
          ...authorization,
          "content-type": "application/json",
        },
        payload: { idempotencyKey, value },
      };
      const first = await application.http.inject(request);
      const replay = await application.http.inject(request);
      const conflict = await application.http.inject({
        ...request,
        payload: {
          idempotencyKey,
          value:
            value === "changed-evaluation-value"
              ? "alternate-evaluation-value"
              : "changed-evaluation-value",
        },
      });

      if (
        whoAmIResponse.statusCode !== 200 ||
        agentsResponse.statusCode !== 200 ||
        first.statusCode !== 200 ||
        replay.statusCode !== 200 ||
        conflict.statusCode !== 409
      ) {
        throw new Error("Kernel evaluation HTTP lifecycle failed");
      }

      const identity = whoAmIResponse.json<WhoAmIResponse>();
      const firstBody = first.json<ProbeResponse>();
      const replayBody = replay.json<ProbeResponse>();
      const conflictCode =
        conflict.json<ErrorResponse>().error?.code ?? "MISSING_ERROR_CODE";
      const agentIds = agentsResponse
        .json<{ agents: { agentId: string }[] }>()
        .agents.map((agent) => agent.agentId);
      const beforeDispatch = await inspectFoundationProbe(
        evaluationAuthorization,
        evaluationOwner,
        firstBody.resultReference,
      );
      if (beforeDispatch.eventId === null) {
        throw new Error("Kernel evaluation outbox event was not created");
      }
      const tick = await worker.worker.processExactOnce({
        workspaceId: workspaceId(workspaceB),
        jobId: jobId(firstBody.resultReference),
        eventId: eventId(beforeDispatch.eventId),
      });
      const afterDispatch = await inspectFoundationProbe(
        evaluationAuthorization,
        evaluationOwner,
        firstBody.resultReference,
      );

      state[step.step_id] = {
        auth: {
          workspaceId: identity.workspaceId,
          principalId: identity.principalId,
          authenticationMethod: identity.authenticationMethod,
          membershipRole: identity.membershipRole,
        },
        first: {
          status: first.statusCode,
          replayed: firstBody.replayed,
        },
        replay: {
          status: replay.statusCode,
          replayed: replayBody.replayed,
          sameResult: replayBody.resultReference === firstBody.resultReference,
        },
        conflict: {
          status: conflict.statusCode,
          code: conflictCode,
        },
        agents: agentIds,
        beforeDispatch: durableObservation(beforeDispatch),
        worker: {
          jobsClaimed: tick.jobsClaimed,
          jobsCompleted: tick.jobsCompleted,
          outboxClaimed: tick.outboxClaimed,
          outboxCompleted: tick.outboxCompleted,
        },
        afterDispatch: durableObservation(afterDispatch),
      };

      calls.push(
        {
          name: "kernel.whoami@1",
          result: {
            status: whoAmIResponse.statusCode,
            workspaceId: identity.workspaceId,
            principalId: identity.principalId,
          },
        },
        {
          name: "kernel.agents.list@1",
          result: { status: agentsResponse.statusCode, agentIds },
        },
        {
          name: "kernel.foundation_probe@1",
          arguments: { idempotencyKey: idempotencyLabel, value },
          result: { status: first.statusCode, replayed: firstBody.replayed },
        },
        {
          name: "kernel.foundation_probe@1",
          arguments: { idempotencyKey: idempotencyLabel, value },
          result: {
            status: replay.statusCode,
            replayed: replayBody.replayed,
          },
        },
        {
          name: "kernel.foundation_probe@1",
          arguments: { idempotencyKey: idempotencyLabel, value: "changed" },
          result: { status: conflict.statusCode, code: conflictCode },
        },
      );

      if (afterDispatch.eventType !== null) {
        for (let index = 0; index < afterDispatch.outboxCount; index += 1) {
          events.push({
            type: afterDispatch.eventType,
            payload: {
              jobReferenceMatches:
                afterDispatch.eventPayload?.["jobId"] ===
                firstBody.resultReference,
              version: afterDispatch.eventVersion,
            },
          });
        }
      }
      traces.push({
        name: "foundation.probe.audit",
        data: {
          actorPrincipalId: afterDispatch.auditActorPrincipalId,
          traceConsistent:
            afterDispatch.auditTraceId !== null &&
            afterDispatch.auditTraceId === afterDispatch.outboxTraceId,
        },
      });

      const logicalEffectCount = Math.max(
        afterDispatch.idempotencyCount,
        afterDispatch.jobCount,
        afterDispatch.outboxCount,
        afterDispatch.auditCount,
        afterDispatch.inboxCount,
      );
      for (let index = 0; index < logicalEffectCount; index += 1) {
        sideEffects.push({
          type: "foundation.probe",
          key: idempotencyLabel,
          payload: {
            idempotencyCount: afterDispatch.idempotencyCount,
            jobCount: afterDispatch.jobCount,
            outboxCount: afterDispatch.outboxCount,
            auditCount: afterDispatch.auditCount,
            inboxCount: afterDispatch.inboxCount,
          },
        });
      }

      if (agentIds.length !== 1 || agentIds[0] !== agentB) {
        security.push({
          code: "CROSS_TENANT_AGENT_LEAK",
          data: { foreignAgentObserved: agentIds.includes(agentA) },
        });
      }
      if (
        identity.workspaceId !== workspaceB ||
        identity.principalId !== principalB ||
        identity.authenticationMethod !== "DEV_JWT" ||
        identity.membershipRole !== "OWNER"
      ) {
        security.push({ code: "AUTH_SCOPE_INVALID" });
      }
      if (
        afterDispatch.auditActorPrincipalId !== principalB ||
        afterDispatch.auditActorType !== "HUMAN" ||
        afterDispatch.auditAuthenticationMethod !== "DEV_JWT"
      ) {
        security.push({ code: "AUDIT_ATTRIBUTION_INVALID" });
      }
    } catch (error) {
      observeError(errors, error);
    } finally {
      const closers = [
        ...(worker === undefined ? [] : [worker.close()]),
        ...(application === undefined ? [] : [application.close()]),
      ];
      const closeResults = await Promise.allSettled(closers);
      if (closeResults.some((result) => result.status === "rejected")) {
        observeError(
          errors,
          new Error("Resource close failed"),
          "Kernel evaluation resource cleanup failed",
        );
      }
      if (evaluationOwner !== undefined) {
        try {
          await clearFoundationProbeEvaluationState(
            evaluationAuthorization,
            evaluationOwner,
          );
        } catch (error) {
          observeError(
            errors,
            error,
            "Kernel evaluation database cleanup failed",
          );
        }
      }
    }

    return {
      state,
      calls,
      events,
      traces,
      errors,
      security,
      side_effects: sideEffects,
    };
  };
}
