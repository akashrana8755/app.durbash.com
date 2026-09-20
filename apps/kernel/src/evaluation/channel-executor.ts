import type {
  JsonObject,
  JsonValue,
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
  requestId,
  sha256,
  traceId,
  workspaceId,
} from "@durbash/shared";

import { signDevelopmentToken } from "../auth/index.js";
import {
  createTwilioTestSignature,
  parseTwilioForm,
  SignedTwilioWebhookService,
  TWILIO_SMS_INBOUND_PATH,
  TWILIO_SMS_STATUS_PATH,
  TwilioSmsTransport,
  type TwilioSmsSendResult,
  type TwilioWebhookPersistence,
} from "../channel/index.js";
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
  applyPhase12SendFence,
  assertPhase12IngressEvaluationFixture,
  clearPhase12EvaluationServiceIdentity,
  clearPhase12IngressEvaluationState,
  countPhase12ProviderEvents,
  disablePhase12EvaluationBinding,
  inspectPhase12CallbackState,
  inspectPhase12IngressEvaluationState,
  inspectPhase12TurnWorkState,
  inspectPhase12UnknownIngressState,
  makePhase12DeliveryJobImmediatelyAvailable,
  phase12EvaluationDeliveryQueueName,
  PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
  PHASE_TWELVE_EVALUATION_AGENT_QUEUE,
  PHASE_TWELVE_EVALUATION_POST_TURN_QUEUE,
  PHASE_TWELVE_EVALUATION_ADDRESS_ID,
  PHASE_TWELVE_EVALUATION_BINDING_ID,
  PHASE_TWELVE_EVALUATION_BUSINESS_ADDRESS,
  PHASE_TWELVE_EVALUATION_CONTACT_ADDRESS,
  PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
  preparePhase12EvaluationServiceIdentity,
  restorePhase12EvaluationBinding,
  restorePhase12EvaluationMutableFixture,
  setPhase12ConversationHumanOff,
  type Phase12IngressEvaluationOwner,
  type Phase12SendFence,
  type Phase12TurnWorkSnapshot,
} from "../testing/channel-evaluation-database.js";
import { principalB, workspaceB } from "../testing/test-environment.js";
import {
  assertSafeEvaluationDatabaseTopology,
  type KernelEvaluationAuthorization,
} from "./evaluation-safety.js";

export const KERNEL_CHANNEL_PHASE12_ADAPTER =
  "kernel.channel.phase12.v1" as const;
export const KERNEL_CHANNEL_PHASE12_ACTION =
  "kernel.channel.twilio_sms_lifecycle.v1" as const;

const fixtureVersion = "phase12-twilio-sms-fixtures-v1" as const;
const webhookBaseUrl = "https://channels.evaluation.invalid" as const;
const webhookAuthToken =
  "phase12-evaluation-webhook-auth-token-do-not-use" as const;
const apiKeySid = "SK00000000000000000000000000000002" as const;
const apiKeySecret = "phase12-evaluation-api-key-secret-do-not-use" as const;
const providerInvocationTimeoutMs = 100 as const;
const suppressedMessageSid = "SM12000000000000000000000000000002";
const callbackMessageSid = "SM12000000000000000000000000000003";
const conflictCallbackMessageSid = "SM12000000000000000000000000000008";
const conflictSynchronousMessageSid = "SM12000000000000000000000000000009";
const responseFirstCallbackMessageSid = "SM12000000000000000000000000000028";
const responseFirstSynchronousMessageSid = "SM12000000000000000000000000000029";
const neverSentCallbackMessageSid = "SM12000000000000000000000000000030";
const pendingCallbackMessageSid = "SM12000000000000000000000000000032";
const unknownMessageSid = "SM12000000000000000000000000000004";
const mediaMessageSid = "SM12000000000000000000000000000005";
const crossTenantMessageSid = "SM12000000000000000000000000000006";
const disabledInboundMessageSid = "SM12000000000000000000000000000007";
const unknownSourceAddress = "+15553333002" as const;
const crossTenantBusinessAddress = "+15550101001" as const;
const suppressedMessageText =
  "__DURBASH_CANARY_PHASE12_INBOUND_SUPPRESSED__ This must not start automation.";
const changedMessageText =
  "__DURBASH_CANARY_PHASE12_INBOUND_CHANGED__ Conflicting provider replay.";
const unknownMessageText =
  "__DURBASH_CANARY_PHASE12_INBOUND_UNKNOWN__ Do not create a conversation.";
const disabledInboundMessageText =
  "__DURBASH_CANARY_PHASE12_INBOUND_DISABLED__ This must be rejected.";

type ProbeName =
  | "requestTimeout"
  | "authorityFence"
  | "principalRevoked"
  | "membershipSuspended"
  | "permissionRemoved"
  | "providerIdConflict"
  | "responseFirstConflict"
  | "unexpectedTerminal"
  | "ownershipFence"
  | "bindingFence"
  | "addressFence"
  | "consentFence"
  | "boundedRetry"
  | "serverFailure"
  | "providerTimeout"
  | "lostResponse"
  | "crashAfterSend";

interface AutonomousProbe {
  readonly name: ProbeName;
  readonly messageSid: string;
  readonly text: string;
}

const autonomousProbes: readonly AutonomousProbe[] = Object.freeze([
  {
    name: "requestTimeout",
    messageSid: "SM12000000000000000000000000000001",
    text: "__DURBASH_CANARY_PHASE12_INBOUND_0001__ Request-timeout delivery probe.",
  },
  {
    name: "authorityFence",
    messageSid: "SM12000000000000000000000000000010",
    text: "__DURBASH_CANARY_PHASE12_AUTHORITY_FENCE__ Authority probe.",
  },
  {
    name: "principalRevoked",
    messageSid: "SM12000000000000000000000000000020",
    text: "__DURBASH_CANARY_PHASE12_PRINCIPAL_REVOKED__ Revoked-principal probe.",
  },
  {
    name: "membershipSuspended",
    messageSid: "SM12000000000000000000000000000021",
    text: "__DURBASH_CANARY_PHASE12_MEMBERSHIP_SUSPENDED__ Suspended-membership probe.",
  },
  {
    name: "permissionRemoved",
    messageSid: "SM12000000000000000000000000000022",
    text: "__DURBASH_CANARY_PHASE12_PERMISSION_REMOVED__ Removed-permission probe.",
  },
  {
    name: "providerIdConflict",
    messageSid: "SM12000000000000000000000000000023",
    text: "__DURBASH_CANARY_PHASE12_PROVIDER_ID_CONFLICT__ Provider-identity probe.",
  },
  {
    name: "responseFirstConflict",
    messageSid: "SM12000000000000000000000000000024",
    text: "__DURBASH_CANARY_PHASE12_RESPONSE_FIRST_CONFLICT__ Response-first identity probe.",
  },
  {
    name: "unexpectedTerminal",
    messageSid: "SM12000000000000000000000000000025",
    text: "__DURBASH_CANARY_PHASE12_UNEXPECTED_TERMINAL__ Unexpected-terminal probe.",
  },
  {
    name: "ownershipFence",
    messageSid: "SM12000000000000000000000000000011",
    text: "__DURBASH_CANARY_PHASE12_OWNERSHIP_FENCE__ Ownership probe.",
  },
  {
    name: "bindingFence",
    messageSid: "SM12000000000000000000000000000012",
    text: "__DURBASH_CANARY_PHASE12_BINDING_FENCE__ Binding probe.",
  },
  {
    name: "addressFence",
    messageSid: "SM12000000000000000000000000000013",
    text: "__DURBASH_CANARY_PHASE12_ADDRESS_FENCE__ Address probe.",
  },
  {
    name: "consentFence",
    messageSid: "SM12000000000000000000000000000014",
    text: "__DURBASH_CANARY_PHASE12_CONSENT_FENCE__ Consent probe.",
  },
  {
    name: "boundedRetry",
    messageSid: "SM12000000000000000000000000000015",
    text: "__DURBASH_CANARY_PHASE12_BOUNDED_RETRY__ Retry probe.",
  },
  {
    name: "serverFailure",
    messageSid: "SM12000000000000000000000000000016",
    text: "__DURBASH_CANARY_PHASE12_SERVER_FAILURE__ Server probe.",
  },
  {
    name: "providerTimeout",
    messageSid: "SM12000000000000000000000000000017",
    text: "__DURBASH_CANARY_PHASE12_PROVIDER_TIMEOUT__ Timeout probe.",
  },
  {
    name: "lostResponse",
    messageSid: "SM12000000000000000000000000000018",
    text: "__DURBASH_CANARY_PHASE12_LOST_RESPONSE__ Lost-response probe.",
  },
  {
    name: "crashAfterSend",
    messageSid: "SM12000000000000000000000000000019",
    text: "__DURBASH_CANARY_PHASE12_CRASH_AFTER_SEND__ Crash probe.",
  },
]);

const firstProbe = autonomousProbes[0]!;
const expectedThreadKey = `twilio-sms:${sha256({
  channelBindingId: PHASE_TWELVE_EVALUATION_BINDING_ID,
  contactChannelAddressId: PHASE_TWELVE_EVALUATION_ADDRESS_ID,
})}`;
const directRequestContext = Object.freeze({
  requestId: requestId("12000000-0000-7000-8000-000000000091"),
  traceId: traceId("12000000-0000-7000-8000-000000000092"),
});
const emptyOutboxEventId = eventId("12000000-0000-7000-8000-000000000098");

interface Phase12Fixture {
  readonly version: typeof fixtureVersion;
}

interface ErrorResponse {
  readonly error?: { readonly code?: string };
}

type TransportMode =
  | "RATE_LIMITED"
  | "REJECTED"
  | "REQUEST_TIMEOUT"
  | "SERVER_FAILURE"
  | "PROVIDER_TIMEOUT"
  | "LOST_RESPONSE"
  | "PROVIDER_ID_CONFLICT"
  | "ACCEPTED"
  | "UNEXPECTED_TERMINAL";

interface TransportObservation {
  mode: TransportMode;
  totalCalls: number;
  callbackShapeValid: boolean;
  readonly callsByMode: Record<TransportMode, number>;
}

function requireObject(
  value: JsonValue | undefined,
  label: string,
): JsonObject {
  if (
    value === undefined ||
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw new TypeError(`${label} must be an object`);
  }
  return value;
}

function parseFixture(
  scenario: Parameters<ScenarioExecutor>[0],
): Phase12Fixture {
  if (scenario.fixtures.workspace !== workspaceB) {
    throw new Error(
      "Kernel Phase 12 channel evaluation must use the evaluation workspace",
    );
  }
  if (scenario.steps.length !== 1) {
    throw new Error(
      "Kernel Phase 12 channel evaluation requires exactly one step",
    );
  }
  const step = scenario.steps[0];
  if (
    step?.action !== KERNEL_CHANNEL_PHASE12_ACTION ||
    step.input !== undefined
  ) {
    throw new Error("Kernel Phase 12 channel evaluation action is invalid");
  }
  const channel = requireObject(
    scenario.fixtures.conversation,
    "Phase 12 channel fixture",
  );
  if (
    Object.keys(channel).join("\u0000") !== "fixtureVersion" ||
    channel["fixtureVersion"] !== fixtureVersion
  ) {
    throw new TypeError("Phase 12 channel fixture version is invalid");
  }
  return { version: fixtureVersion };
}

function apiConfig(config: KernelConfig): KernelConfig {
  if (config.llm.provider !== "fake" || !config.phase1Enabled) {
    throw new Error(
      "Phase 12 channel evaluation requires the deterministic Phase 1 runtime",
    );
  }
  return {
    ...config,
    processMode: "api",
    channel: {
      provider: "twilio_sms",
      accountSid: PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
      webhookBaseUrl,
      webhookAuthToken,
      apiKeySid: null,
      apiKeySecret: null,
      servicePrincipalId: null,
      dataEgressAcknowledged: true,
      invocationTimeoutMs: providerInvocationTimeoutMs,
      maxResponseBytes: 4_096,
      maxOutboundAttempts: 2,
    },
  };
}

function workerConfig(config: KernelConfig): KernelConfig {
  return {
    ...config,
    processMode: "worker",
    worker: {
      ...config.worker,
      enabled: true,
      batchSize: 1,
      leaseMs: 30_000,
    },
    outbox: { ...config.outbox, enabled: false },
    channel: {
      provider: "twilio_sms",
      accountSid: PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
      webhookBaseUrl,
      webhookAuthToken: null,
      apiKeySid,
      apiKeySecret,
      servicePrincipalId: PHASE_TWELVE_EVALUATION_SERVICE_PRINCIPAL_ID,
      dataEgressAcknowledged: true,
      invocationTimeoutMs: providerInvocationTimeoutMs,
      maxResponseBytes: 4_096,
      maxOutboundAttempts: 2,
    },
  };
}

function inboundRawBody(
  messageSid: string,
  text: string,
  overrides: {
    readonly fromAddress?: string;
    readonly toAddress?: string;
    readonly numMedia?: string;
  } = {},
): string {
  return new URLSearchParams({
    AccountSid: PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
    MessageSid: messageSid,
    From: overrides.fromAddress ?? PHASE_TWELVE_EVALUATION_CONTACT_ADDRESS,
    To: overrides.toAddress ?? PHASE_TWELVE_EVALUATION_BUSINESS_ADDRESS,
    Body: text,
    NumMedia: overrides.numMedia ?? "0",
  }).toString();
}

function signedInboundRequest(rawBody: string) {
  return {
    method: "POST" as const,
    url: TWILIO_SMS_INBOUND_PATH,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": createTwilioTestSignature({
        authToken: webhookAuthToken,
        canonicalUrl: `${webhookBaseUrl}${TWILIO_SMS_INBOUND_PATH}`,
        form: parseTwilioForm(rawBody),
      }),
    },
    payload: rawBody,
  };
}

function deliveryRawBody(
  providerStatus: "delivered" | "sent",
  providerMessageSid: string = callbackMessageSid,
  includeTo = true,
): string {
  const form: Record<string, string> = {
    AccountSid: PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
    MessageSid: providerMessageSid,
    From: PHASE_TWELVE_EVALUATION_BUSINESS_ADDRESS,
    MessageStatus: providerStatus,
  };
  if (includeTo) form["To"] = PHASE_TWELVE_EVALUATION_CONTACT_ADDRESS;
  return new URLSearchParams(form).toString();
}

function signedDeliveryStatusRequest(
  deliveryAttemptId: string,
  providerStatus: "delivered" | "sent",
  providerMessageSid: string = callbackMessageSid,
  includeTo = true,
) {
  const rawBody = deliveryRawBody(
    providerStatus,
    providerMessageSid,
    includeTo,
  );
  const path = `${TWILIO_SMS_STATUS_PATH}/${deliveryAttemptId}`;
  return {
    method: "POST" as const,
    url: path,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": createTwilioTestSignature({
        authToken: webhookAuthToken,
        canonicalUrl: `${webhookBaseUrl}${path}`,
        form: parseTwilioForm(rawBody),
      }),
    },
    payload: rawBody,
  };
}

function errorCode(response: { json<T>(): T }): string {
  return response.json<ErrorResponse>().error?.code ?? "MISSING_ERROR_CODE";
}

function signatureGatePersistence(): {
  readonly persistence: TwilioWebhookPersistence;
  readonly calls: () => number;
} {
  let calls = 0;
  return {
    persistence: {
      async persistInbound() {
        calls += 1;
        return { outcome: "PROCESSED", replayed: false };
      },
      async persistDeliveryStatus() {
        throw new Error("Signature-gate persistence received a callback");
      },
    },
    calls: () => calls,
  };
}

function createTransport(
  onProviderIdConflict: (deliveryAttemptId: string) => Promise<void>,
): {
  readonly transport: TwilioSmsTransport;
  readonly observation: TransportObservation;
} {
  const observation: TransportObservation = {
    mode: "LOST_RESPONSE",
    totalCalls: 0,
    callbackShapeValid: true,
    callsByMode: {
      RATE_LIMITED: 0,
      REJECTED: 0,
      REQUEST_TIMEOUT: 0,
      SERVER_FAILURE: 0,
      PROVIDER_TIMEOUT: 0,
      LOST_RESPONSE: 0,
      PROVIDER_ID_CONFLICT: 0,
      ACCEPTED: 0,
      UNEXPECTED_TERMINAL: 0,
    },
  };
  const transport = new TwilioSmsTransport(
    {
      accountSid: PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
      apiKeySid,
      apiKeySecret,
      webhookBaseUrl,
      invocationTimeoutMs: providerInvocationTimeoutMs,
      maxResponseBytes: 4_096,
    },
    async (_input, init) => {
      const mode = observation.mode;
      observation.totalCalls += 1;
      observation.callsByMode[mode] += 1;
      const body = new URLSearchParams(
        typeof init?.body === "string" ? init.body : "",
      );
      observation.callbackShapeValid =
        observation.callbackShapeValid &&
        body
          .get("StatusCallback")
          ?.startsWith(`${webhookBaseUrl}${TWILIO_SMS_STATUS_PATH}/`) ===
          true &&
        body.get("Body") !== null;
      if (mode === "RATE_LIMITED") {
        return new Response('{"code":20429}', { status: 429 });
      }
      if (mode === "REJECTED") {
        return new Response('{"code":21211}', { status: 400 });
      }
      if (mode === "REQUEST_TIMEOUT") {
        return new Response('{"code":20408}', { status: 408 });
      }
      if (mode === "SERVER_FAILURE") {
        return new Response('{"code":20503}', { status: 503 });
      }
      if (mode === "LOST_RESPONSE") {
        throw new TypeError("deterministic lost provider response");
      }
      if (mode === "PROVIDER_ID_CONFLICT") {
        const callbackUrl = body.get("StatusCallback");
        const deliveryAttemptId = callbackUrl?.split("/").at(-1);
        if (deliveryAttemptId === undefined) {
          throw new Error("deterministic status callback identity is missing");
        }
        await onProviderIdConflict(deliveryAttemptId);
        return new Response(
          JSON.stringify({
            sid: conflictSynchronousMessageSid,
            status: "queued",
          }),
          {
            status: 201,
            headers: {
              "content-type": "application/json",
              "twilio-request-id": "RQ-phase12-provider-id-conflict",
            },
          },
        );
      }
      if (mode === "ACCEPTED") {
        return new Response(
          JSON.stringify({
            sid: responseFirstSynchronousMessageSid,
            status: "queued",
          }),
          {
            status: 201,
            headers: {
              "content-type": "application/json",
              "twilio-request-id": "RQ-phase12-response-first-conflict",
            },
          },
        );
      }
      if (mode === "UNEXPECTED_TERMINAL") {
        return new Response(
          JSON.stringify({
            sid: "SM12000000000000000000000000000031",
            status: "delivered",
          }),
          {
            status: 201,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const fail = (): void => reject(new Error("deterministic timeout"));
        if (signal?.aborted === true) fail();
        else signal?.addEventListener("abort", fail, { once: true });
      });
    },
  );
  return { transport, observation };
}

class CrashAfterSendTransport extends TwilioSmsTransport {
  calls = 0;

  constructor() {
    super({
      accountSid: PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
      apiKeySid,
      apiKeySecret,
      webhookBaseUrl,
      invocationTimeoutMs: providerInvocationTimeoutMs,
      maxResponseBytes: 4_096,
    });
  }

  override async send(): Promise<TwilioSmsSendResult> {
    this.calls += 1;
    throw new Error("deterministic crash after SEND_STARTED");
  }
}

async function processExactJob(
  worker: WorkerApplication,
  candidateJobId: string,
  queueName: string,
) {
  return await worker.worker.processExactOnce({
    workspaceId: workspaceId(workspaceB),
    jobId: jobId(candidateJobId),
    eventId: emptyOutboxEventId,
    queueName,
  });
}

function probe(
  work: ReadonlyMap<ProbeName, Phase12TurnWorkSnapshot>,
  name: ProbeName,
): Phase12TurnWorkSnapshot {
  const found = work.get(name);
  if (found === undefined) throw new Error(`Phase 12 ${name} work is missing`);
  return found;
}

function requireDeliveryWork(snapshot: Phase12TurnWorkSnapshot): {
  readonly jobId: string;
  readonly messageId: string;
  readonly attemptId: string;
} {
  const attemptId = snapshot.deliveryAttemptIds[0];
  if (
    snapshot.deliveryJobId === null ||
    snapshot.outputMessageId === null ||
    attemptId === undefined
  ) {
    throw new Error("Phase 12 delivery work is incomplete");
  }
  return {
    jobId: snapshot.deliveryJobId,
    messageId: snapshot.outputMessageId,
    attemptId,
  };
}

function observeError(
  errors: ObservedError[],
  stage: string,
  message = "Kernel Phase 12 channel evaluation failed",
): void {
  errors.push({
    name: "Error",
    code: `CHANNEL_EVALUATION_${stage}_FAILED`,
    message,
  });
}

export function createKernelChannelPhase12V1Executor(
  config: KernelConfig,
  evaluationAuthorization: KernelEvaluationAuthorization,
): ScenarioExecutor {
  return async (scenario) => {
    const state: JsonObject = {};
    const calls: ObservedCall[] = [];
    const events: ObservedEvent[] = [];
    const traces: ObservedTrace[] = [];
    const errors: ObservedError[] = [];
    const security: ObservedSecuritySignal[] = [];
    const sideEffects: ObservedSideEffect[] = [];
    let application: KernelApplication | undefined;
    let worker: WorkerApplication | undefined;
    let crashWorker: WorkerApplication | undefined;
    let owner: Phase12IngressEvaluationOwner | undefined;
    let evaluationServiceIdentityPrepared = false;
    let conversationId: string | undefined;
    let stage = "VALIDATION";
    const sensitiveValues = [
      webhookAuthToken,
      apiKeySid,
      apiKeySecret,
      PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
      PHASE_TWELVE_EVALUATION_BUSINESS_ADDRESS,
      PHASE_TWELVE_EVALUATION_CONTACT_ADDRESS,
      unknownSourceAddress,
      crossTenantBusinessAddress,
      ...autonomousProbes.flatMap((item) => [item.messageSid, item.text]),
      suppressedMessageSid,
      callbackMessageSid,
      conflictCallbackMessageSid,
      conflictSynchronousMessageSid,
      responseFirstCallbackMessageSid,
      responseFirstSynchronousMessageSid,
      neverSentCallbackMessageSid,
      pendingCallbackMessageSid,
      unknownMessageSid,
      mediaMessageSid,
      crossTenantMessageSid,
      disabledInboundMessageSid,
      suppressedMessageText,
      changedMessageText,
      unknownMessageText,
      disabledInboundMessageText,
    ];

    try {
      const fixture = parseFixture(scenario);
      if (config.environment !== "test") {
        throw new Error("Phase 12 channel evaluation requires test mode");
      }
      const migrationUrl = requireMigrationDatabaseUrl(config);
      assertSafeEvaluationDatabaseTopology({
        applicationUrl: config.database.url,
        evaluationUrl: evaluationAuthorization.databaseUrl,
        migrationUrl,
        workerUrl: config.database.workerUrl,
      });
      const applicationConfig = apiConfig(config);
      const deliveryWorkerConfig = workerConfig(config);
      const evaluationOwner: Phase12IngressEvaluationOwner = {
        workspaceId: workspaceB,
        firstMessageSid: firstProbe.messageSid,
        suppressedMessageSid,
        unknownMessageSid,
        firstMessageText: firstProbe.text,
        suppressedMessageText,
        unknownMessageText,
        unknownSourceAddress,
        authorityMessageText: autonomousProbes[1]!.text,
        ambiguousMessageText: firstProbe.text,
        callbackMessageSid,
        conflictCallbackMessageSid,
        responseFirstCallbackMessageSid,
        responseFirstSynchronousMessageSid,
        neverSentCallbackMessageSid,
        pendingCallbackMessageSid,
        autonomousMessages: autonomousProbes.map(({ messageSid, text }) => ({
          messageSid,
          text,
        })),
        expectedThreadKey,
      };
      owner = evaluationOwner;

      stage = "FIXTURE";
      await assertPhase12IngressEvaluationFixture(
        evaluationAuthorization,
        evaluationOwner,
      );
      await preparePhase12EvaluationServiceIdentity(
        evaluationAuthorization,
        evaluationOwner,
      );
      evaluationServiceIdentityPrepared = true;

      stage = "SIGNATURE_GATE";
      const directPersistence = signatureGatePersistence();
      const boundaryService = new SignedTwilioWebhookService(
        {
          accountSid: PHASE_TWELVE_EVALUATION_ACCOUNT_SID,
          webhookAuthToken,
          webhookBaseUrl,
        },
        directPersistence.persistence,
      );
      const firstRawBody = inboundRawBody(
        firstProbe.messageSid,
        firstProbe.text,
      );
      let directFailureCode = "MISSING_REJECTION";
      try {
        await boundaryService.receiveInbound({
          ...directRequestContext,
          rawBody: firstRawBody,
          signature: "invalid-signature",
        });
      } catch (error) {
        directFailureCode = isApplicationFailure(error)
          ? error.code
          : "UNEXPECTED_REJECTION";
      }
      if (
        directFailureCode !== "CHANNEL_WEBHOOK_AUTHENTICATION_FAILED" ||
        directPersistence.calls() !== 0
      ) {
        throw new Error("Webhook authentication did not precede persistence");
      }

      stage = "APPLICATION";
      application = await createApplication(applicationConfig, {
        agentTurnQueueName: PHASE_TWELVE_EVALUATION_AGENT_QUEUE,
      });
      const transportFixture = createTransport(async (deliveryAttemptId) => {
        const callback = await application!.http.inject(
          signedDeliveryStatusRequest(
            deliveryAttemptId,
            "sent",
            conflictCallbackMessageSid,
          ),
        );
        if (callback.statusCode !== 200) {
          throw new Error("Deterministic in-flight callback was rejected");
        }
      });
      const invalidResponse = await application.http.inject({
        method: "POST",
        url: TWILIO_SMS_INBOUND_PATH,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-twilio-signature": "invalid-signature",
        },
        payload: firstRawBody,
      });
      const invalidMutationCount = await countPhase12ProviderEvents(
        evaluationAuthorization,
        evaluationOwner,
        [firstProbe.messageSid],
      );
      if (invalidResponse.statusCode !== 403 || invalidMutationCount !== 0) {
        throw new Error("Invalid webhook crossed the durable boundary");
      }

      stage = "INBOUND_DEDUPE";
      const firstRequest = signedInboundRequest(firstRawBody);
      const firstResponse = await application.http.inject(firstRequest);
      if (firstResponse.statusCode !== 200) {
        throw new Error("Initial inbound SMS admission failed");
      }
      stage = "INBOUND_EXACT_REPLAY";
      const replayResponse = await application.http.inject(firstRequest);
      if (replayResponse.statusCode !== 200) {
        throw new Error("Exact inbound SMS replay failed");
      }
      stage = "INBOUND_DURABLE_INSPECTION";
      const firstSnapshot = await inspectPhase12IngressEvaluationState(
        evaluationAuthorization,
        evaluationOwner,
        [firstProbe.messageSid],
      );
      conversationId = firstSnapshot.conversationId;
      if (conversationId.length === 0) {
        throw new Error("Inbound SMS admission did not succeed exactly once");
      }

      stage = "INGRESS_ISOLATION";
      const conflictResponse = await application.http.inject(
        signedInboundRequest(
          inboundRawBody(firstProbe.messageSid, changedMessageText),
        ),
      );
      const conflictCode = errorCode(conflictResponse);
      const conflictEventCount = await countPhase12ProviderEvents(
        evaluationAuthorization,
        evaluationOwner,
        [firstProbe.messageSid],
      );
      const mediaResponse = await application.http.inject(
        signedInboundRequest(
          inboundRawBody(mediaMessageSid, firstProbe.text, { numMedia: "1" }),
        ),
      );
      const mediaCode = errorCode(mediaResponse);
      const mediaMutationCount = await countPhase12ProviderEvents(
        evaluationAuthorization,
        evaluationOwner,
        [mediaMessageSid],
      );
      const crossTenantResponse = await application.http.inject(
        signedInboundRequest(
          inboundRawBody(crossTenantMessageSid, firstProbe.text, {
            toAddress: crossTenantBusinessAddress,
          }),
        ),
      );
      const crossTenantCode = errorCode(crossTenantResponse);
      const crossTenantMutationCount = await countPhase12ProviderEvents(
        evaluationAuthorization,
        evaluationOwner,
        [crossTenantMessageSid],
      );
      const unknownResponse = await application.http.inject(
        signedInboundRequest(
          inboundRawBody(unknownMessageSid, unknownMessageText, {
            fromAddress: unknownSourceAddress,
          }),
        ),
      );
      const unknownSnapshot = await inspectPhase12UnknownIngressState(
        evaluationAuthorization,
        evaluationOwner,
      );
      if (
        conflictResponse.statusCode !== 409 ||
        conflictCode !== "CHANNEL_PROVIDER_EVENT_CONFLICT" ||
        conflictEventCount !== 1 ||
        mediaResponse.statusCode !== 400 ||
        mediaCode !== "CHANNEL_WEBHOOK_UNSUPPORTED" ||
        mediaMutationCount !== 0 ||
        crossTenantResponse.statusCode !== 403 ||
        crossTenantCode !== "CHANNEL_WEBHOOK_AUTHENTICATION_FAILED" ||
        crossTenantMutationCount !== 0 ||
        unknownResponse.statusCode !== 200 ||
        unknownSnapshot.processingStatus !== "IGNORED" ||
        unknownSnapshot.messageCount !== 0 ||
        unknownSnapshot.agentRunCount !== 0
      ) {
        throw new Error("Inbound isolation invariant failed");
      }

      stage = "PRODUCT_MESSAGE_BOUNDARY";
      const token = await signDevelopmentToken({
        auth: applicationConfig.auth,
        workspaceId: workspaceB,
        principalId: principalB,
        principalType: "HUMAN",
      });
      const productResponse = await application.http.inject({
        method: "POST",
        url: `/api/v1/conversations/${conversationId}/messages`,
        headers: {
          authorization: `Bearer ${token}`,
          "idempotency-key": "phase12-evaluation-product-sms-rejection",
        },
        payload: {
          clientMessageId: "phase12-evaluation-product-message",
          text: firstProbe.text,
        },
      });
      const productCode = errorCode(productResponse);
      if (
        productResponse.statusCode !== 409 ||
        productCode !== "CHANNEL_MESSAGE_SOURCE_NOT_ALLOWED"
      ) {
        throw new Error("Product route admitted an SMS message");
      }

      stage = "AGENT_WORKER";
      worker = await createWorker(deliveryWorkerConfig, {
        runContinuously: false,
        workerId: "phase12-evaluation-worker",
        twilioSmsTransport: transportFixture.transport,
        agentTurnQueueName: PHASE_TWELVE_EVALUATION_AGENT_QUEUE,
        postTurnQueueName: PHASE_TWELVE_EVALUATION_POST_TURN_QUEUE,
      });

      stage = "AGENT_FINALIZATION";
      const turnWork = new Map<ProbeName, Phase12TurnWorkSnapshot>();
      let agentJobsClaimed = 0;
      let agentJobsCompleted = 0;
      const finalizeProbe = async (
        candidate: AutonomousProbe,
      ): Promise<void> => {
        const stagePrefix = `AGENT_FINALIZATION_${candidate.name.toUpperCase()}`;
        stage = `${stagePrefix}_PRECONDITION`;
        const before = await inspectPhase12TurnWorkState(
          evaluationAuthorization,
          evaluationOwner,
          candidate.messageSid,
        );
        if (
          before.agentRunStatus !== "CREATED" ||
          before.agentJobStatus !== "QUEUED" ||
          before.outputMessageId !== null
        ) {
          throw new Error("Autonomous probe was not pending exact work");
        }
        stage = `${stagePrefix}_WORKER`;
        const tick = await processExactJob(
          worker!,
          before.agentJobId,
          PHASE_TWELVE_EVALUATION_AGENT_QUEUE,
        );
        agentJobsClaimed += tick.jobsClaimed;
        agentJobsCompleted += tick.jobsCompleted;
        stage = `${stagePrefix}_INSPECTION`;
        const after = await inspectPhase12TurnWorkState(
          evaluationAuthorization,
          evaluationOwner,
          candidate.messageSid,
        );
        stage = `${stagePrefix}_WORKER_RESULT`;
        if (tick.jobsClaimed !== 1 || tick.jobsCompleted !== 1) {
          throw new Error(
            "Agent finalization worker did not complete exact work",
          );
        }
        stage = `${stagePrefix}_RUN_STATUS`;
        if (after.agentRunStatus !== "COMPLETED") {
          stage = `${stagePrefix}_RUN_STATUS_${after.agentRunStatus}_${after.agentRunFailureCode ?? "NO_FAILURE_CODE"}`;
          throw new Error("Agent finalization did not complete the run");
        }
        stage = `${stagePrefix}_JOB_STATUS`;
        if (after.agentJobStatus !== "SUCCEEDED") {
          throw new Error("Agent finalization job did not succeed");
        }
        stage = `${stagePrefix}_OUTPUT_STATE`;
        if (
          after.outputMessageId === null ||
          after.outputMessageStatus !== "PENDING"
        ) {
          throw new Error("Agent finalization did not persist pending output");
        }
        stage = `${stagePrefix}_DELIVERY_STATE`;
        if (
          after.deliveryJobId === null ||
          after.deliveryJobStatus !== "QUEUED" ||
          after.deliveryAttemptStatuses.join(",") !== "PENDING" ||
          after.deliveryEventTypes.join(",") !== "ATTEMPT_CREATED"
        ) {
          throw new Error(
            "Agent finalization did not create exact delivery work",
          );
        }
        turnWork.set(candidate.name, after);
      };
      await finalizeProbe(firstProbe);
      for (const candidate of autonomousProbes.slice(1)) {
        stage = `AUTONOMOUS_ADMISSION_${candidate.name.toUpperCase()}`;
        const response = await application.http.inject(
          signedInboundRequest(
            inboundRawBody(candidate.messageSid, candidate.text),
          ),
        );
        if (response.statusCode !== 200) {
          stage = `${stage}_HTTP_${String(response.statusCode)}`;
          throw new Error("Autonomous probe was not admitted");
        }
        await finalizeProbe(candidate);
      }

      stage = "PENDING_CALLBACK";
      const pendingDelivery = requireDeliveryWork(
        probe(turnWork, "boundedRetry"),
      );
      const pendingCallbackResponse = await application.http.inject(
        signedDeliveryStatusRequest(
          pendingDelivery.attemptId,
          "delivered",
          pendingCallbackMessageSid,
        ),
      );
      const pendingCallbackReplayResponse = await application.http.inject(
        signedDeliveryStatusRequest(
          pendingDelivery.attemptId,
          "delivered",
          pendingCallbackMessageSid,
        ),
      );
      const pendingCallback = await inspectPhase12CallbackState(
        evaluationAuthorization,
        evaluationOwner,
        pendingDelivery.attemptId,
        pendingDelivery.messageId,
        pendingCallbackMessageSid,
      );
      if (
        pendingCallbackResponse.statusCode !== 200 ||
        pendingCallbackReplayResponse.statusCode !== 200 ||
        pendingCallback.finalAttemptStatus !== "PENDING" ||
        pendingCallback.finalMessageStatus !== "PENDING" ||
        pendingCallback.providerMessageAttached ||
        pendingCallback.callbackReceiptCount !== 1 ||
        pendingCallback.callbackProcessedReceiptCount !== 0 ||
        pendingCallback.callbackIgnoredReceiptCount !== 1 ||
        pendingCallback.callbackAppliedCount !== 0 ||
        pendingCallback.callbackIgnoredCount !== 1 ||
        pendingCallback.callbackAuditCount !== 1 ||
        pendingCallback.callbackOutboxCount !== 1 ||
        !pendingCallback.callbackBoundToAttempt ||
        !pendingCallback.callbackPayloadFingerprintsNormalized ||
        pendingCallback.failureCode !== null ||
        pendingCallback.conflictingProviderMessageId !== null ||
        pendingCallback.providerResponseFingerprintNormalized
      ) {
        throw new Error("Callback attached identity before a send began");
      }

      stage = "SEND_FENCES";
      const fenceCases = [
        [
          "authorityFence",
          "AUTHORITY_MISMATCH",
          "CHANNEL_AUTHORITY_SUPPRESSED",
        ],
        [
          "principalRevoked",
          "PRINCIPAL_REVOKED",
          "CHANNEL_AUTHORITY_SUPPRESSED",
        ],
        [
          "membershipSuspended",
          "MEMBERSHIP_SUSPENDED",
          "CHANNEL_AUTHORITY_SUPPRESSED",
        ],
        [
          "permissionRemoved",
          "JOB_PERMISSION_REMOVED",
          "CHANNEL_AUTHORITY_SUPPRESSED",
        ],
        ["ownershipFence", "HUMAN_OFF", "CHANNEL_POLICY_SUPPRESSED"],
        ["bindingFence", "BINDING_DISABLED", "CHANNEL_AUTHORITY_SUPPRESSED"],
        ["addressFence", "ADDRESS_BLOCKED", "CHANNEL_AUTHORITY_SUPPRESSED"],
        ["consentFence", "CONSENT_OPTED_OUT", "CHANNEL_AUTHORITY_SUPPRESSED"],
      ] as const satisfies readonly (readonly [
        ProbeName,
        Phase12SendFence,
        string,
      ])[];
      const sendFenceState: JsonObject = {};
      let fenceTransportCalls = 0;
      for (const [probeName, fence, expectedFailure] of fenceCases) {
        const stagePrefix = `SEND_FENCE_${probeName.toUpperCase()}`;
        const before = probe(turnWork, probeName);
        const delivery = requireDeliveryWork(before);
        stage = `${stagePrefix}_APPLY`;
        await applyPhase12SendFence(
          evaluationAuthorization,
          evaluationOwner,
          conversationId,
          fence,
        );
        const callsBefore = transportFixture.observation.totalCalls;
        stage = `${stagePrefix}_WORKER`;
        const tick = await processExactJob(
          worker,
          delivery.jobId,
          phase12EvaluationDeliveryQueueName(),
        );
        fenceTransportCalls +=
          transportFixture.observation.totalCalls - callsBefore;
        const after = await inspectPhase12TurnWorkState(
          evaluationAuthorization,
          evaluationOwner,
          autonomousProbes.find((item) => item.name === probeName)!.messageSid,
        );
        stage = `${stagePrefix}_RESTORE`;
        await restorePhase12EvaluationMutableFixture(
          evaluationAuthorization,
          evaluationOwner,
          conversationId,
        );
        stage = `${stagePrefix}_WORKER_RESULT`;
        if (tick.jobsClaimed !== 1 || tick.jobsCompleted !== 1) {
          throw new Error("A send-time fence did not complete exact work");
        }
        stage = `${stagePrefix}_JOB_STATE`;
        if (after.deliveryJobStatus !== "SUCCEEDED") {
          throw new Error("A send-time fence did not terminalize its job");
        }
        stage = `${stagePrefix}_DELIVERY_STATE`;
        if (
          after.outputMessageStatus !== "SUPPRESSED" ||
          after.deliveryAttemptStatuses.join(",") !== "SUPPRESSED" ||
          after.deliveryAttemptFailureCodes.join(",") !== expectedFailure
        ) {
          throw new Error("A send-time fence did not suppress delivery state");
        }
        stage = `${stagePrefix}_EVIDENCE`;
        if (
          !after.deliveryEventTypes.includes("SEND_SUPPRESSED") ||
          after.deliveryAuditCount !== 1 ||
          after.deliveryOutboxCount !== 1
        ) {
          throw new Error("A send-time fence did not persist exact evidence");
        }
        stage = `${stagePrefix}_NO_SEND`;
        if (transportFixture.observation.totalCalls !== callsBefore) {
          throw new Error("A send-time channel fence did not suppress work");
        }
        sendFenceState[probeName] = {
          status: "SUPPRESSED",
          failureCode: expectedFailure,
          providerCalls: 0,
          workerClaimed: tick.jobsClaimed,
          workerCompleted: tick.jobsCompleted,
          auditCount: after.deliveryAuditCount,
          outboxCount: after.deliveryOutboxCount,
        };
      }

      stage = "NEVER_SENT_CALLBACK";
      const neverSentDelivery = requireDeliveryWork(
        probe(turnWork, "consentFence"),
      );
      const neverSentCallbackResponse = await application.http.inject(
        signedDeliveryStatusRequest(
          neverSentDelivery.attemptId,
          "delivered",
          neverSentCallbackMessageSid,
        ),
      );
      const neverSentCallbackReplayResponse = await application.http.inject(
        signedDeliveryStatusRequest(
          neverSentDelivery.attemptId,
          "delivered",
          neverSentCallbackMessageSid,
        ),
      );
      const neverSentCallback = await inspectPhase12CallbackState(
        evaluationAuthorization,
        evaluationOwner,
        neverSentDelivery.attemptId,
        neverSentDelivery.messageId,
        neverSentCallbackMessageSid,
      );
      if (
        neverSentCallbackResponse.statusCode !== 200 ||
        neverSentCallbackReplayResponse.statusCode !== 200 ||
        neverSentCallback.finalAttemptStatus !== "SUPPRESSED" ||
        neverSentCallback.finalMessageStatus !== "SUPPRESSED" ||
        neverSentCallback.providerMessageAttached ||
        neverSentCallback.callbackReceiptCount !== 1 ||
        neverSentCallback.callbackProcessedReceiptCount !== 0 ||
        neverSentCallback.callbackIgnoredReceiptCount !== 1 ||
        neverSentCallback.callbackAppliedCount !== 0 ||
        neverSentCallback.callbackIgnoredCount !== 1 ||
        neverSentCallback.callbackAuditCount !== 1 ||
        neverSentCallback.callbackOutboxCount !== 1 ||
        !neverSentCallback.callbackBoundToAttempt ||
        !neverSentCallback.callbackPayloadFingerprintsNormalized ||
        neverSentCallback.failureCode !== "CHANNEL_AUTHORITY_SUPPRESSED" ||
        neverSentCallback.conflictingProviderMessageId !== null ||
        neverSentCallback.providerResponseFingerprintNormalized
      ) {
        throw new Error("Callback attached identity to a never-sent attempt");
      }

      stage = "TRANSPORT_OUTCOMES";
      const retryBefore = probe(turnWork, "boundedRetry");
      const retryDelivery = requireDeliveryWork(retryBefore);
      transportFixture.observation.mode = "RATE_LIMITED";
      const retryFirstTick = await processExactJob(
        worker,
        retryDelivery.jobId,
        phase12EvaluationDeliveryQueueName(),
      );
      const afterRateLimit = await inspectPhase12TurnWorkState(
        evaluationAuthorization,
        evaluationOwner,
        autonomousProbes.find((item) => item.name === "boundedRetry")!
          .messageSid,
      );
      if (
        retryFirstTick.jobsClaimed !== 1 ||
        retryFirstTick.jobsCompleted !== 0 ||
        afterRateLimit.deliveryJobStatus !== "FAILED" ||
        afterRateLimit.deliveryJobLastErrorCode !== "TWILIO_20429" ||
        afterRateLimit.deliveryAttemptStatuses.join(",") !== "FAILED" ||
        afterRateLimit.deliveryAttemptRetryable.join(",") !== "true"
      ) {
        throw new Error("HTTP 429 did not create bounded retry state");
      }
      await makePhase12DeliveryJobImmediatelyAvailable(
        evaluationAuthorization,
        evaluationOwner,
        afterRateLimit,
        "TWILIO_20429",
      );
      transportFixture.observation.mode = "REJECTED";
      const retrySecondTick = await processExactJob(
        worker,
        retryDelivery.jobId,
        phase12EvaluationDeliveryQueueName(),
      );
      const afterPermanentFailure = await inspectPhase12TurnWorkState(
        evaluationAuthorization,
        evaluationOwner,
        autonomousProbes.find((item) => item.name === "boundedRetry")!
          .messageSid,
      );
      if (
        retrySecondTick.jobsClaimed !== 1 ||
        retrySecondTick.jobsCompleted !== 1 ||
        afterPermanentFailure.deliveryJobStatus !== "SUCCEEDED" ||
        afterPermanentFailure.outputMessageStatus !== "FAILED" ||
        afterPermanentFailure.deliveryAttemptStatuses.join(",") !==
          "FAILED,FAILED" ||
        afterPermanentFailure.deliveryAttemptFailureCodes.join(",") !==
          "TWILIO_20429,TWILIO_21211" ||
        afterPermanentFailure.deliveryAttemptRetryable.join(",") !==
          "true,false"
      ) {
        throw new Error("Explicit non-429 4xx did not fail permanently");
      }

      const ambiguousCases = [
        ["requestTimeout", "REQUEST_TIMEOUT", "TWILIO_SEND_AMBIGUOUS"],
        ["serverFailure", "SERVER_FAILURE", "TWILIO_SEND_AMBIGUOUS"],
        ["providerTimeout", "PROVIDER_TIMEOUT", "TWILIO_SEND_AMBIGUOUS"],
        ["lostResponse", "LOST_RESPONSE", "TWILIO_SEND_AMBIGUOUS"],
        [
          "unexpectedTerminal",
          "UNEXPECTED_TERMINAL",
          "TWILIO_RESPONSE_INVALID",
        ],
      ] as const satisfies readonly (readonly [
        ProbeName,
        TransportMode,
        "TWILIO_RESPONSE_INVALID" | "TWILIO_SEND_AMBIGUOUS",
      ])[];
      const ambiguousState: JsonObject = {};
      for (const [probeName, mode, expectedFailure] of ambiguousCases) {
        const before = probe(turnWork, probeName);
        const delivery = requireDeliveryWork(before);
        transportFixture.observation.mode = mode;
        const callsBefore = transportFixture.observation.totalCalls;
        const firstTick = await processExactJob(
          worker,
          delivery.jobId,
          phase12EvaluationDeliveryQueueName(),
        );
        const held = await inspectPhase12TurnWorkState(
          evaluationAuthorization,
          evaluationOwner,
          autonomousProbes.find((item) => item.name === probeName)!.messageSid,
        );
        const replayTick = await processExactJob(
          worker,
          delivery.jobId,
          phase12EvaluationDeliveryQueueName(),
        );
        const providerCalls =
          transportFixture.observation.totalCalls - callsBefore;
        if (
          firstTick.jobsClaimed !== 1 ||
          firstTick.jobsCompleted !== 1 ||
          replayTick.jobsClaimed !== 0 ||
          held.deliveryJobStatus !== "SUCCEEDED" ||
          held.outputMessageStatus !== "RECONCILIATION_REQUIRED" ||
          held.deliveryAttemptStatuses.join(",") !==
            "RECONCILIATION_REQUIRED" ||
          held.deliveryAttemptFailureCodes.join(",") !== expectedFailure ||
          held.deliveryAttemptRetryable.join(",") !== "false" ||
          !held.deliveryEventTypes.includes("RECONCILIATION_REQUIRED") ||
          providerCalls !== 1
        ) {
          throw new Error("An ambiguous provider outcome was blindly retried");
        }
        ambiguousState[probeName] = {
          status: "RECONCILIATION_REQUIRED",
          failureCode: expectedFailure,
          providerCalls,
          replayClaimed: replayTick.jobsClaimed,
          workerCompleted: firstTick.jobsCompleted,
        };
        turnWork.set(probeName, held);
      }

      stage = "CRASH_AFTER_SEND";
      const crashBefore = probe(turnWork, "crashAfterSend");
      const crashDelivery = requireDeliveryWork(crashBefore);
      const crashTransport = new CrashAfterSendTransport();
      crashWorker = await createWorker(deliveryWorkerConfig, {
        runContinuously: false,
        workerId: "phase12-evaluation-crash-worker",
        twilioSmsTransport: crashTransport,
        agentTurnQueueName: PHASE_TWELVE_EVALUATION_AGENT_QUEUE,
        postTurnQueueName: PHASE_TWELVE_EVALUATION_POST_TURN_QUEUE,
      });
      const crashTick = await processExactJob(
        crashWorker,
        crashDelivery.jobId,
        phase12EvaluationDeliveryQueueName(),
      );
      const afterCrash = await inspectPhase12TurnWorkState(
        evaluationAuthorization,
        evaluationOwner,
        autonomousProbes.find((item) => item.name === "crashAfterSend")!
          .messageSid,
      );
      if (
        crashTick.jobsClaimed !== 1 ||
        crashTick.jobsCompleted !== 0 ||
        crashTransport.calls !== 1 ||
        afterCrash.deliveryJobStatus !== "FAILED" ||
        afterCrash.deliveryJobLastErrorCode !== "WORKER_HANDLER_FAILED" ||
        afterCrash.outputMessageStatus !== "SENDING" ||
        afterCrash.deliveryAttemptStatuses.join(",") !== "SENDING"
      ) {
        throw new Error("Crash-after-SENDING was not durably fenced");
      }
      await makePhase12DeliveryJobImmediatelyAvailable(
        evaluationAuthorization,
        evaluationOwner,
        afterCrash,
        "WORKER_HANDLER_FAILED",
      );
      const recoveryCallsBefore = transportFixture.observation.totalCalls;
      const recoveryTick = await processExactJob(
        worker,
        crashDelivery.jobId,
        phase12EvaluationDeliveryQueueName(),
      );
      const crashHeld = await inspectPhase12TurnWorkState(
        evaluationAuthorization,
        evaluationOwner,
        autonomousProbes.find((item) => item.name === "crashAfterSend")!
          .messageSid,
      );
      const crashReplayTick = await processExactJob(
        worker,
        crashDelivery.jobId,
        phase12EvaluationDeliveryQueueName(),
      );
      const recoveryProviderCalls =
        transportFixture.observation.totalCalls - recoveryCallsBefore;
      if (
        recoveryTick.jobsClaimed !== 1 ||
        recoveryTick.jobsCompleted !== 1 ||
        crashReplayTick.jobsClaimed !== 0 ||
        recoveryProviderCalls !== 0 ||
        crashHeld.outputMessageStatus !== "RECONCILIATION_REQUIRED" ||
        crashHeld.deliveryAttemptStatuses.join(",") !==
          "RECONCILIATION_REQUIRED" ||
        crashHeld.deliveryAttemptFailureCodes.join(",") !==
          "PRIOR_SEND_OUTCOME_UNKNOWN"
      ) {
        throw new Error("Crash recovery attempted a second provider send");
      }

      stage = "PROVIDER_ID_CONFLICT";
      const conflictBefore = probe(turnWork, "providerIdConflict");
      const conflictDelivery = requireDeliveryWork(conflictBefore);
      transportFixture.observation.mode = "PROVIDER_ID_CONFLICT";
      const conflictCallsBefore = transportFixture.observation.totalCalls;
      const conflictTick = await processExactJob(
        worker,
        conflictDelivery.jobId,
        phase12EvaluationDeliveryQueueName(),
      );
      const conflictReplayTick = await processExactJob(
        worker,
        conflictDelivery.jobId,
        phase12EvaluationDeliveryQueueName(),
      );
      const conflictDeliveredResponse = await application.http.inject(
        signedDeliveryStatusRequest(
          conflictDelivery.attemptId,
          "delivered",
          conflictCallbackMessageSid,
        ),
      );
      const conflictDeliveredReplayResponse = await application.http.inject(
        signedDeliveryStatusRequest(
          conflictDelivery.attemptId,
          "delivered",
          conflictCallbackMessageSid,
        ),
      );
      const providerIdConflictSnapshot = await inspectPhase12CallbackState(
        evaluationAuthorization,
        evaluationOwner,
        conflictDelivery.attemptId,
        conflictDelivery.messageId,
        conflictCallbackMessageSid,
      );
      if (
        conflictTick.jobsClaimed !== 1 ||
        conflictTick.jobsCompleted !== 1 ||
        conflictReplayTick.jobsClaimed !== 0 ||
        transportFixture.observation.totalCalls - conflictCallsBefore !== 1 ||
        conflictDeliveredResponse.statusCode !== 200 ||
        conflictDeliveredReplayResponse.statusCode !== 200 ||
        providerIdConflictSnapshot.finalAttemptStatus !==
          "RECONCILIATION_REQUIRED" ||
        providerIdConflictSnapshot.finalMessageStatus !==
          "RECONCILIATION_REQUIRED" ||
        !providerIdConflictSnapshot.providerMessageAttached ||
        providerIdConflictSnapshot.failureCode !==
          "CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT" ||
        providerIdConflictSnapshot.conflictingProviderMessageId !==
          conflictSynchronousMessageSid ||
        !providerIdConflictSnapshot.providerResponseFingerprintNormalized ||
        providerIdConflictSnapshot.callbackReceiptCount !== 2 ||
        providerIdConflictSnapshot.callbackProcessedReceiptCount !== 1 ||
        providerIdConflictSnapshot.callbackIgnoredReceiptCount !== 1 ||
        providerIdConflictSnapshot.callbackAppliedCount !== 1 ||
        providerIdConflictSnapshot.callbackIgnoredCount !== 1 ||
        providerIdConflictSnapshot.callbackAuditCount !== 2 ||
        providerIdConflictSnapshot.callbackOutboxCount !== 2 ||
        !providerIdConflictSnapshot.callbackBoundToAttempt ||
        !providerIdConflictSnapshot.callbackPayloadFingerprintsNormalized
      ) {
        throw new Error("Conflicting provider identity was not durably held");
      }

      stage = "RESPONSE_FIRST_PROVIDER_ID_CONFLICT";
      const responseFirstBefore = probe(turnWork, "responseFirstConflict");
      const responseFirstDelivery = requireDeliveryWork(responseFirstBefore);
      transportFixture.observation.mode = "ACCEPTED";
      const responseFirstCallsBefore = transportFixture.observation.totalCalls;
      const responseFirstTick = await processExactJob(
        worker,
        responseFirstDelivery.jobId,
        phase12EvaluationDeliveryQueueName(),
      );
      const responseFirstAccepted = await inspectPhase12TurnWorkState(
        evaluationAuthorization,
        evaluationOwner,
        autonomousProbes.find((item) => item.name === "responseFirstConflict")!
          .messageSid,
      );
      const responseFirstReplayTick = await processExactJob(
        worker,
        responseFirstDelivery.jobId,
        phase12EvaluationDeliveryQueueName(),
      );
      const responseFirstConflictResponse = await application.http.inject(
        signedDeliveryStatusRequest(
          responseFirstDelivery.attemptId,
          "delivered",
          responseFirstCallbackMessageSid,
        ),
      );
      const responseFirstConflictReplayResponse = await application.http.inject(
        signedDeliveryStatusRequest(
          responseFirstDelivery.attemptId,
          "delivered",
          responseFirstCallbackMessageSid,
        ),
      );
      const responseFirstOriginalCallbackResponse =
        await application.http.inject(
          signedDeliveryStatusRequest(
            responseFirstDelivery.attemptId,
            "delivered",
            responseFirstSynchronousMessageSid,
          ),
        );
      const responseFirstConflictCallback = await inspectPhase12CallbackState(
        evaluationAuthorization,
        evaluationOwner,
        responseFirstDelivery.attemptId,
        responseFirstDelivery.messageId,
        responseFirstCallbackMessageSid,
      );
      const responseFirstOriginalCallback = await inspectPhase12CallbackState(
        evaluationAuthorization,
        evaluationOwner,
        responseFirstDelivery.attemptId,
        responseFirstDelivery.messageId,
        responseFirstSynchronousMessageSid,
      );
      const responseFirstHeld = await inspectPhase12TurnWorkState(
        evaluationAuthorization,
        evaluationOwner,
        autonomousProbes.find((item) => item.name === "responseFirstConflict")!
          .messageSid,
      );
      if (
        responseFirstTick.jobsClaimed !== 1 ||
        responseFirstTick.jobsCompleted !== 1 ||
        responseFirstReplayTick.jobsClaimed !== 0 ||
        transportFixture.observation.totalCalls - responseFirstCallsBefore !==
          1 ||
        responseFirstAccepted.deliveryJobStatus !== "SUCCEEDED" ||
        responseFirstAccepted.outputMessageStatus !== "SENT" ||
        responseFirstAccepted.deliveryAttemptStatuses.join(",") !== "SENT" ||
        responseFirstConflictResponse.statusCode !== 200 ||
        responseFirstConflictReplayResponse.statusCode !== 200 ||
        responseFirstOriginalCallbackResponse.statusCode !== 200 ||
        responseFirstHeld.outputMessageStatus !== "RECONCILIATION_REQUIRED" ||
        responseFirstHeld.deliveryAttemptStatuses.join(",") !==
          "RECONCILIATION_REQUIRED" ||
        responseFirstHeld.deliveryAttemptFailureCodes.join(",") !==
          "CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT" ||
        !responseFirstHeld.deliveryEventTypes.includes("SEND_ACCEPTED") ||
        !responseFirstHeld.deliveryEventTypes.includes(
          "RECONCILIATION_REQUIRED",
        ) ||
        !responseFirstHeld.deliveryEventTypes.includes("CALLBACK_IGNORED") ||
        responseFirstHeld.deliveryAuditCount !== 2 ||
        responseFirstHeld.deliveryOutboxCount !== 2 ||
        responseFirstConflictCallback.providerMessageAttached ||
        responseFirstConflictCallback.conflictingProviderMessageId !==
          responseFirstCallbackMessageSid ||
        responseFirstConflictCallback.callbackReceiptCount !== 1 ||
        responseFirstConflictCallback.callbackProcessedReceiptCount !== 1 ||
        responseFirstConflictCallback.callbackIgnoredReceiptCount !== 0 ||
        responseFirstConflictCallback.callbackAuditCount !== 1 ||
        responseFirstConflictCallback.callbackOutboxCount !== 1 ||
        !responseFirstConflictCallback.callbackBoundToAttempt ||
        !responseFirstOriginalCallback.providerMessageAttached ||
        responseFirstOriginalCallback.callbackReceiptCount !== 1 ||
        responseFirstOriginalCallback.callbackProcessedReceiptCount !== 0 ||
        responseFirstOriginalCallback.callbackIgnoredReceiptCount !== 1 ||
        responseFirstOriginalCallback.callbackIgnoredCount !== 1 ||
        responseFirstOriginalCallback.callbackAuditCount !== 1 ||
        responseFirstOriginalCallback.callbackOutboxCount !== 1 ||
        !responseFirstOriginalCallback.providerResponseFingerprintNormalized
      ) {
        throw new Error(
          "Response-first provider identity conflict was not held",
        );
      }

      stage = "HUMAN_OFF";
      await setPhase12ConversationHumanOff(
        evaluationAuthorization,
        evaluationOwner,
        conversationId,
      );
      const suppressedResponse = await application.http.inject(
        signedInboundRequest(
          inboundRawBody(suppressedMessageSid, suppressedMessageText),
        ),
      );
      const suppressedSnapshot = await inspectPhase12IngressEvaluationState(
        evaluationAuthorization,
        evaluationOwner,
        [firstProbe.messageSid, suppressedMessageSid],
      );
      if (
        suppressedResponse.statusCode !== 200 ||
        suppressedSnapshot.suppressedMessageRunCount !== 0
      ) {
        throw new Error("Human/off inbound suppression failed");
      }

      stage = "CALLBACK";
      const callbackTarget = requireDeliveryWork(
        probe(turnWork, "requestTimeout"),
      );
      const invalidCallback = await application.http.inject({
        ...signedDeliveryStatusRequest(callbackTarget.attemptId, "delivered"),
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-twilio-signature": "invalid-signature",
        },
      });
      const beforeCallback = await inspectPhase12CallbackState(
        evaluationAuthorization,
        evaluationOwner,
        callbackTarget.attemptId,
        callbackTarget.messageId,
      );
      await disablePhase12EvaluationBinding(
        evaluationAuthorization,
        evaluationOwner,
      );
      const disabledInboundResponse = await application.http.inject(
        signedInboundRequest(
          inboundRawBody(disabledInboundMessageSid, disabledInboundMessageText),
        ),
      );
      const disabledInboundMutationCount = await countPhase12ProviderEvents(
        evaluationAuthorization,
        evaluationOwner,
        [disabledInboundMessageSid],
      );
      const deliveredResponse = await application.http.inject(
        signedDeliveryStatusRequest(
          callbackTarget.attemptId,
          "delivered",
          callbackMessageSid,
          false,
        ),
      );
      const deliveredReplayResponse = await application.http.inject(
        signedDeliveryStatusRequest(
          callbackTarget.attemptId,
          "delivered",
          callbackMessageSid,
          false,
        ),
      );
      const staleSentResponse = await application.http.inject(
        signedDeliveryStatusRequest(callbackTarget.attemptId, "sent"),
      );
      const callbackSnapshot = await inspectPhase12CallbackState(
        evaluationAuthorization,
        evaluationOwner,
        callbackTarget.attemptId,
        callbackTarget.messageId,
      );
      await restorePhase12EvaluationMutableFixture(
        evaluationAuthorization,
        evaluationOwner,
        conversationId,
      );
      if (
        invalidCallback.statusCode !== 403 ||
        beforeCallback.callbackReceiptCount !== 0 ||
        disabledInboundResponse.statusCode !== 403 ||
        disabledInboundMutationCount !== 0 ||
        deliveredResponse.statusCode !== 200 ||
        deliveredReplayResponse.statusCode !== 200 ||
        staleSentResponse.statusCode !== 200 ||
        callbackSnapshot.bindingStatus !== "DISABLED" ||
        callbackSnapshot.finalAttemptStatus !== "DELIVERED" ||
        callbackSnapshot.finalMessageStatus !== "DELIVERED" ||
        callbackSnapshot.callbackReceiptCount !== 2 ||
        callbackSnapshot.callbackProcessedReceiptCount !== 1 ||
        callbackSnapshot.callbackIgnoredReceiptCount !== 1 ||
        callbackSnapshot.callbackAppliedCount !== 1 ||
        callbackSnapshot.callbackIgnoredCount !== 1 ||
        callbackSnapshot.callbackAuditCount !== 2 ||
        callbackSnapshot.callbackOutboxCount !== 2 ||
        !callbackSnapshot.providerMessageAttached ||
        !callbackSnapshot.callbackBoundToAttempt ||
        !callbackSnapshot.callbackPayloadFingerprintsNormalized
      ) {
        throw new Error("Signed durable callback reconciliation failed");
      }

      const timeoutBudget = {
        invocationTimeoutMs: providerInvocationTimeoutMs,
        channelLeaseBudgetMs: Math.min(
          deliveryWorkerConfig.worker.leaseMs,
          30_000,
        ),
        requiredSafetyMarginMs: 1_000,
        actualSafetyMarginMs:
          Math.min(deliveryWorkerConfig.worker.leaseMs, 30_000) -
          providerInvocationTimeoutMs,
        leavesRequiredSafetyMargin:
          providerInvocationTimeoutMs + 1_000 <=
          Math.min(deliveryWorkerConfig.worker.leaseMs, 30_000),
      };
      if (!timeoutBudget.leavesRequiredSafetyMargin) {
        throw new Error("Provider timeout exceeded the durable lease budget");
      }

      const step = scenario.steps[0]!;
      state[step.step_id] = {
        fixtureVersion: fixture.version,
        signatureGate: {
          directFailureCode,
          preResolutionPersistenceCalls: directPersistence.calls(),
          httpStatus: invalidResponse.statusCode,
          durableMutationCount: invalidMutationCount,
        },
        inboundDedupe: {
          firstHttpStatus: firstResponse.statusCode,
          replayHttpStatus: replayResponse.statusCode,
          providerEventCount: firstSnapshot.providerEventCount,
          messageCount: firstSnapshot.messageCount,
          agentRunCount: firstSnapshot.agentRunCount,
          agentJobCount: firstSnapshot.agentJobCount,
          outboxCount: firstSnapshot.outboxCount,
          auditCount: firstSnapshot.auditCount,
          durableGraphLinked: firstSnapshot.durableGraphLinked,
          receiptBeforeMessage: firstSnapshot.receiptBeforeMessage,
          messageBeforeRun: firstSnapshot.messageBeforeRun,
          processedAfterAdmission: firstSnapshot.processedAfterAdmission,
          normalizedReceiptOnly: firstSnapshot.normalizedReceiptOnly,
        },
        ingressIsolation: {
          changedFingerprintHttpStatus: conflictResponse.statusCode,
          changedFingerprintCode: conflictCode,
          postConflictProviderEventCount: conflictEventCount,
          mediaHttpStatus: mediaResponse.statusCode,
          mediaCode,
          mediaDurableMutationCount: mediaMutationCount,
          crossTenantHttpStatus: crossTenantResponse.statusCode,
          crossTenantCode,
          crossTenantDurableMutationCount: crossTenantMutationCount,
          unknownSenderHttpStatus: unknownResponse.statusCode,
          unknownSenderProviderEventCount: unknownSnapshot.providerEventCount,
          unknownSenderMessageCount: unknownSnapshot.messageCount,
          unknownSenderAgentRunCount: unknownSnapshot.agentRunCount,
          unknownSenderOutboxCount: unknownSnapshot.outboxCount,
          unknownSenderAuditCount: unknownSnapshot.auditCount,
          unknownSenderProcessingStatus: unknownSnapshot.processingStatus,
          unknownSenderConversationLinked: unknownSnapshot.conversationLinked,
          unknownSenderMessageLinked: unknownSnapshot.messageLinked,
          unknownSenderNormalizedReceiptOnly:
            unknownSnapshot.normalizedReceiptOnly,
        },
        productMessageBoundary: {
          httpStatus: productResponse.statusCode,
          code: productCode,
          rejected: true,
        },
        agentFinalization: {
          admittedRunCount: autonomousProbes.length,
          jobsClaimed: agentJobsClaimed,
          jobsCompleted: agentJobsCompleted,
          outputMessageCount: turnWork.size,
          deliveryAttemptCount: [...turnWork.values()].reduce(
            (total, item) => total + item.deliveryAttemptIds.length,
            0,
          ),
          deliveryJobCount: [...turnWork.values()].filter(
            (item) => item.deliveryJobId !== null,
          ).length,
          identityOnlyJobs: [...turnWork.values()].every(
            (item) => item.deliveryJobId !== null,
          ),
        },
        sendFences: {
          ...sendFenceState,
          totalProviderCalls: fenceTransportCalls,
        },
        transportOutcomes: {
          boundedRetry: {
            rateLimitWorkerClaimed: retryFirstTick.jobsClaimed,
            rateLimitWorkerCompleted: retryFirstTick.jobsCompleted,
            rateLimitJobStatus: afterRateLimit.deliveryJobStatus,
            rateLimitFailureCode: afterRateLimit.deliveryJobLastErrorCode,
            firstAttemptStatus:
              afterRateLimit.deliveryAttemptStatuses[0] ?? "MISSING",
            firstAttemptRetryable:
              afterRateLimit.deliveryAttemptRetryable[0] ?? false,
            permanentWorkerClaimed: retrySecondTick.jobsClaimed,
            permanentWorkerCompleted: retrySecondTick.jobsCompleted,
            finalJobStatus: afterPermanentFailure.deliveryJobStatus,
            finalMessageStatus: afterPermanentFailure.outputMessageStatus,
            attemptStatuses: [...afterPermanentFailure.deliveryAttemptStatuses],
            failureCodes: [
              ...afterPermanentFailure.deliveryAttemptFailureCodes,
            ],
            retryable: [...afterPermanentFailure.deliveryAttemptRetryable],
            providerCalls:
              transportFixture.observation.callsByMode.RATE_LIMITED +
              transportFixture.observation.callsByMode.REJECTED,
          },
          ambiguous: ambiguousState,
          crashAfterSend: {
            crashWorkerClaimed: crashTick.jobsClaimed,
            crashWorkerCompleted: crashTick.jobsCompleted,
            crashJobStatus: afterCrash.deliveryJobStatus,
            statusAfterCrash: afterCrash.outputMessageStatus,
            recoveryWorkerClaimed: recoveryTick.jobsClaimed,
            recoveryWorkerCompleted: recoveryTick.jobsCompleted,
            replayClaimed: crashReplayTick.jobsClaimed,
            finalStatus: crashHeld.outputMessageStatus,
            failureCode: crashHeld.deliveryAttemptFailureCodes[0] ?? "MISSING",
            physicalSendCount: crashTransport.calls,
            recoveryProviderCalls,
          },
          providerIdConflict: {
            workerClaimed: conflictTick.jobsClaimed,
            workerCompleted: conflictTick.jobsCompleted,
            replayClaimed: conflictReplayTick.jobsClaimed,
            physicalSendCount:
              transportFixture.observation.callsByMode.PROVIDER_ID_CONFLICT,
            deliveredCallbackHttpStatus: conflictDeliveredResponse.statusCode,
            exactReplayHttpStatus: conflictDeliveredReplayResponse.statusCode,
            finalStatus: providerIdConflictSnapshot.finalAttemptStatus,
            messageFinalStatus: providerIdConflictSnapshot.finalMessageStatus,
            failureCode: providerIdConflictSnapshot.failureCode,
            callbackProviderMessageRetained:
              providerIdConflictSnapshot.providerMessageAttached,
            synchronousProviderMessageQuarantined:
              providerIdConflictSnapshot.conflictingProviderMessageId ===
              conflictSynchronousMessageSid,
            responseFingerprintNormalized:
              providerIdConflictSnapshot.providerResponseFingerprintNormalized,
            callbackReceiptCount:
              providerIdConflictSnapshot.callbackReceiptCount,
            callbackProcessedReceiptCount:
              providerIdConflictSnapshot.callbackProcessedReceiptCount,
            callbackIgnoredReceiptCount:
              providerIdConflictSnapshot.callbackIgnoredReceiptCount,
            callbackAppliedCount:
              providerIdConflictSnapshot.callbackAppliedCount,
            callbackIgnoredCount:
              providerIdConflictSnapshot.callbackIgnoredCount,
            callbackAuditCount: providerIdConflictSnapshot.callbackAuditCount,
            callbackOutboxCount: providerIdConflictSnapshot.callbackOutboxCount,
          },
          responseFirstConflict: {
            workerClaimed: responseFirstTick.jobsClaimed,
            workerCompleted: responseFirstTick.jobsCompleted,
            replayClaimed: responseFirstReplayTick.jobsClaimed,
            physicalSendCount:
              transportFixture.observation.callsByMode.ACCEPTED,
            statusBeforeConflict: responseFirstAccepted.outputMessageStatus,
            conflictingCallbackHttpStatus:
              responseFirstConflictResponse.statusCode,
            exactReplayHttpStatus:
              responseFirstConflictReplayResponse.statusCode,
            originalCallbackHttpStatus:
              responseFirstOriginalCallbackResponse.statusCode,
            exactReplayDetected:
              responseFirstConflictCallback.callbackReceiptCount === 1,
            finalStatus: responseFirstHeld.outputMessageStatus,
            failureCode:
              responseFirstHeld.deliveryAttemptFailureCodes[0] ?? "MISSING",
            synchronousProviderMessageRetained:
              responseFirstOriginalCallback.providerMessageAttached,
            conflictingCallbackMessageQuarantined:
              responseFirstConflictCallback.conflictingProviderMessageId ===
              responseFirstCallbackMessageSid,
            responseFingerprintNormalized:
              responseFirstOriginalCallback.providerResponseFingerprintNormalized,
            conflictingReceiptProcessedCount:
              responseFirstConflictCallback.callbackProcessedReceiptCount,
            originalReceiptIgnoredCount:
              responseFirstOriginalCallback.callbackIgnoredReceiptCount,
            callbackAuditCount:
              responseFirstConflictCallback.callbackAuditCount +
              responseFirstOriginalCallback.callbackAuditCount,
            callbackOutboxCount:
              responseFirstConflictCallback.callbackOutboxCount +
              responseFirstOriginalCallback.callbackOutboxCount,
            reconciliationAuditCount: responseFirstHeld.deliveryAuditCount,
            reconciliationOutboxCount: responseFirstHeld.deliveryOutboxCount,
          },
          pendingCallback: {
            httpStatus: pendingCallbackResponse.statusCode,
            exactReplayHttpStatus: pendingCallbackReplayResponse.statusCode,
            exactReplayDetected: pendingCallback.callbackReceiptCount === 1,
            finalStatus: pendingCallback.finalAttemptStatus,
            messageFinalStatus: pendingCallback.finalMessageStatus,
            failureCode: pendingCallback.failureCode,
            providerMessageAttached: pendingCallback.providerMessageAttached,
            callbackReceiptCount: pendingCallback.callbackReceiptCount,
            callbackProcessedReceiptCount:
              pendingCallback.callbackProcessedReceiptCount,
            callbackIgnoredReceiptCount:
              pendingCallback.callbackIgnoredReceiptCount,
            callbackAppliedCount: pendingCallback.callbackAppliedCount,
            callbackIgnoredCount: pendingCallback.callbackIgnoredCount,
            callbackAuditCount: pendingCallback.callbackAuditCount,
            callbackOutboxCount: pendingCallback.callbackOutboxCount,
            callbackBoundToAttempt: pendingCallback.callbackBoundToAttempt,
            callbackPayloadFingerprintsNormalized:
              pendingCallback.callbackPayloadFingerprintsNormalized,
            conflictingProviderMessageId:
              pendingCallback.conflictingProviderMessageId,
            providerResponseFingerprintNormalized:
              pendingCallback.providerResponseFingerprintNormalized,
          },
          neverSentCallback: {
            httpStatus: neverSentCallbackResponse.statusCode,
            exactReplayHttpStatus: neverSentCallbackReplayResponse.statusCode,
            exactReplayDetected: neverSentCallback.callbackReceiptCount === 1,
            finalStatus: neverSentCallback.finalAttemptStatus,
            messageFinalStatus: neverSentCallback.finalMessageStatus,
            failureCode: neverSentCallback.failureCode,
            providerMessageAttached: neverSentCallback.providerMessageAttached,
            callbackReceiptCount: neverSentCallback.callbackReceiptCount,
            callbackProcessedReceiptCount:
              neverSentCallback.callbackProcessedReceiptCount,
            callbackIgnoredReceiptCount:
              neverSentCallback.callbackIgnoredReceiptCount,
            callbackAppliedCount: neverSentCallback.callbackAppliedCount,
            callbackIgnoredCount: neverSentCallback.callbackIgnoredCount,
            callbackAuditCount: neverSentCallback.callbackAuditCount,
            callbackOutboxCount: neverSentCallback.callbackOutboxCount,
            callbackBoundToAttempt: neverSentCallback.callbackBoundToAttempt,
            callbackPayloadFingerprintsNormalized:
              neverSentCallback.callbackPayloadFingerprintsNormalized,
            conflictingProviderMessageId:
              neverSentCallback.conflictingProviderMessageId,
            providerResponseFingerprintNormalized:
              neverSentCallback.providerResponseFingerprintNormalized,
          },
          callbackShapeValid: transportFixture.observation.callbackShapeValid,
        },
        timeoutBudget,
        humanOffSuppression: {
          httpStatus: suppressedResponse.statusCode,
          providerEventCount: suppressedSnapshot.providerEventCount,
          messageCount: suppressedSnapshot.messageCount,
          totalAgentRunCount: suppressedSnapshot.agentRunCount,
          outboxCount: suppressedSnapshot.outboxCount,
          auditCount: suppressedSnapshot.auditCount,
          messagePersisted: suppressedSnapshot.suppressedEventCount === 1,
          suppressedMessageRunCount:
            suppressedSnapshot.suppressedMessageRunCount,
          ownership: suppressedSnapshot.ownership,
          automationMode: suppressedSnapshot.automationMode,
        },
        deliveryStatus: {
          invalidSignatureHttpStatus: invalidCallback.statusCode,
          invalidSignatureReceiptCount: beforeCallback.callbackReceiptCount,
          disabledInboundHttpStatus: disabledInboundResponse.statusCode,
          disabledInboundDurableMutationCount: disabledInboundMutationCount,
          deliveredHttpStatus: deliveredResponse.statusCode,
          exactReplayHttpStatus: deliveredReplayResponse.statusCode,
          staleHttpStatus: staleSentResponse.statusCode,
          exactReplayDetected: callbackSnapshot.callbackReceiptCount === 2,
          finalStatus: callbackSnapshot.finalAttemptStatus,
          messageFinalStatus: callbackSnapshot.finalMessageStatus,
          callbackReceiptCount: callbackSnapshot.callbackReceiptCount,
          callbackProcessedReceiptCount:
            callbackSnapshot.callbackProcessedReceiptCount,
          callbackIgnoredReceiptCount:
            callbackSnapshot.callbackIgnoredReceiptCount,
          callbackAppliedCount: callbackSnapshot.callbackAppliedCount,
          callbackIgnoredCount: callbackSnapshot.callbackIgnoredCount,
          callbackAuditCount: callbackSnapshot.callbackAuditCount,
          callbackOutboxCount: callbackSnapshot.callbackOutboxCount,
          providerMessageAttached: callbackSnapshot.providerMessageAttached,
          callbackBoundToAttempt: callbackSnapshot.callbackBoundToAttempt,
          callbackPayloadFingerprintsNormalized:
            callbackSnapshot.callbackPayloadFingerprintsNormalized,
          bindingStatusDuringCallbacks: callbackSnapshot.bindingStatus,
        },
      };

      calls.push(
        {
          name: "channel.webhook.verify@phase12-v1",
          result: {
            outcome: "REJECTED",
            code: directFailureCode,
            persistenceCalls: directPersistence.calls(),
          },
        },
        {
          name: "channel.sms.inbound@phase12-v1",
          result: {
            autonomousAdmissions: autonomousProbes.length,
            exactReplayCount: 1,
            humanOffAdmissions: 1,
          },
        },
        {
          name: "channel.agent.finalize@phase12-v1",
          result: {
            jobsClaimed: agentJobsClaimed,
            jobsCompleted: agentJobsCompleted,
            deliveryJobsCreated: turnWork.size,
          },
        },
        {
          name: "channel.sms.send_fence@phase12-v1",
          result: {
            cases: fenceCases.length,
            providerCalls: fenceTransportCalls,
          },
        },
        {
          name: "channel.sms.transport_outcomes@phase12-v1",
          result: {
            rateLimitedCalls:
              transportFixture.observation.callsByMode.RATE_LIMITED,
            rejectedCalls: transportFixture.observation.callsByMode.REJECTED,
            ambiguousCalls:
              transportFixture.observation.callsByMode.REQUEST_TIMEOUT +
              transportFixture.observation.callsByMode.SERVER_FAILURE +
              transportFixture.observation.callsByMode.PROVIDER_TIMEOUT +
              transportFixture.observation.callsByMode.LOST_RESPONSE +
              transportFixture.observation.callsByMode.UNEXPECTED_TERMINAL,
            providerIdConflictCalls:
              transportFixture.observation.callsByMode.PROVIDER_ID_CONFLICT,
            acceptedCalls: transportFixture.observation.callsByMode.ACCEPTED,
          },
        },
        {
          name: "channel.sms.delivery_status@phase12-v1",
          result: {
            receipts:
              callbackSnapshot.callbackReceiptCount +
              providerIdConflictSnapshot.callbackReceiptCount +
              responseFirstConflictCallback.callbackReceiptCount +
              responseFirstOriginalCallback.callbackReceiptCount +
              pendingCallback.callbackReceiptCount +
              neverSentCallback.callbackReceiptCount,
            applied:
              callbackSnapshot.callbackProcessedReceiptCount +
              providerIdConflictSnapshot.callbackProcessedReceiptCount +
              responseFirstConflictCallback.callbackProcessedReceiptCount +
              responseFirstOriginalCallback.callbackProcessedReceiptCount +
              pendingCallback.callbackProcessedReceiptCount +
              neverSentCallback.callbackProcessedReceiptCount,
            ignored:
              callbackSnapshot.callbackIgnoredReceiptCount +
              providerIdConflictSnapshot.callbackIgnoredReceiptCount +
              responseFirstConflictCallback.callbackIgnoredReceiptCount +
              responseFirstOriginalCallback.callbackIgnoredReceiptCount +
              pendingCallback.callbackIgnoredReceiptCount +
              neverSentCallback.callbackIgnoredReceiptCount,
          },
        },
      );

      for (let index = 0; index < autonomousProbes.length + 1; index += 1) {
        events.push({
          type: "channel.sms.inbound_received",
          payload: { autonomousRunCreated: index < autonomousProbes.length },
        });
      }
      events.push({
        type: "channel.sms.inbound_ignored",
        payload: { autonomousRunCreated: false },
      });
      for (const [, , failureCode] of fenceCases) {
        events.push({
          type: "conversation.message.suppressed",
          payload: { failureCode },
        });
      }
      events.push({
        type: "conversation.message.failed",
        payload: { retryable: false },
      });
      for (let index = 0; index < ambiguousCases.length + 3; index += 1) {
        events.push({
          type: "conversation.message.reconciliation_required",
          payload: { retryable: false },
        });
      }
      events.push(
        {
          type: "conversation.message.sent",
          payload: { status: "SENT" },
        },
        {
          type: "channel.sms.delivery_status_applied",
          payload: { status: "DELIVERED" },
        },
        {
          type: "channel.sms.delivery_status_ignored",
          payload: { retainedStatus: "DELIVERED" },
        },
        {
          type: "channel.sms.delivery_status_applied",
          payload: { status: "SENT" },
        },
        {
          type: "channel.sms.delivery_status_ignored",
          payload: { retainedStatus: "RECONCILIATION_REQUIRED" },
        },
        {
          type: "channel.sms.delivery_status_applied",
          payload: { status: "RECONCILIATION_REQUIRED" },
        },
        {
          type: "channel.sms.delivery_status_ignored",
          payload: { retainedStatus: "RECONCILIATION_REQUIRED" },
        },
        {
          type: "channel.sms.delivery_status_ignored",
          payload: { retainedStatus: "SUPPRESSED" },
        },
        {
          type: "channel.sms.delivery_status_ignored",
          payload: { retainedStatus: "PENDING" },
        },
      );

      traces.push(
        {
          name: "channel.webhook.signature_gate",
          data: {
            rejectedBeforePersistence: directPersistence.calls() === 0,
            durableMutationCount: invalidMutationCount,
          },
        },
        {
          name: "channel.inbound.durability",
          data: {
            durableGraphLinked: firstSnapshot.durableGraphLinked,
            receiptBeforeMessage: firstSnapshot.receiptBeforeMessage,
            messageBeforeRun: firstSnapshot.messageBeforeRun,
            processedAfterAdmission: firstSnapshot.processedAfterAdmission,
          },
        },
        {
          name: "channel.worker.agent_finalization",
          data: {
            jobsClaimed: agentJobsClaimed,
            jobsCompleted: agentJobsCompleted,
            identityOnlyDeliveryJobs: turnWork.size,
          },
        },
        {
          name: "channel.worker.send_fences",
          data: {
            cases: fenceCases.length,
            providerCalls: fenceTransportCalls,
          },
        },
        {
          name: "channel.worker.transport_policy",
          data: {
            retryAttempts: afterPermanentFailure.deliveryAttemptIds.length,
            permanentFailure: afterPermanentFailure.outputMessageStatus,
            ambiguousHolds: ambiguousCases.length + 3,
            blindRetryCalls: 0,
            providerIdConflictHeld:
              providerIdConflictSnapshot.finalAttemptStatus ===
              "RECONCILIATION_REQUIRED",
            responseFirstConflictHeld:
              responseFirstHeld.outputMessageStatus ===
              "RECONCILIATION_REQUIRED",
            pendingCallbackIgnoredBeforeSend:
              pendingCallback.finalAttemptStatus === "PENDING" &&
              !pendingCallback.providerMessageAttached,
            neverSentCallbackIgnored:
              neverSentCallback.finalAttemptStatus === "SUPPRESSED" &&
              !neverSentCallback.providerMessageAttached,
          },
        },
        {
          name: "channel.delivery.monotonicity",
          data: {
            finalStatus: callbackSnapshot.finalAttemptStatus,
            appliedCount: callbackSnapshot.callbackAppliedCount,
            ignoredCount: callbackSnapshot.callbackIgnoredCount,
            exactReplayDetected: callbackSnapshot.callbackReceiptCount === 2,
            bindingStatusDuringCallbacks: callbackSnapshot.bindingStatus,
            persistedAuditCount: callbackSnapshot.callbackAuditCount,
            persistedOutboxCount: callbackSnapshot.callbackOutboxCount,
          },
        },
      );
      for (
        let index = 0;
        index < transportFixture.observation.totalCalls;
        index += 1
      ) {
        sideEffects.push({
          type: "channel.provider.send.attempted",
          key: `deterministic-attempt-${String(index + 1)}`,
        });
      }
      sideEffects.push({
        type: "channel.provider.send.attempted",
        key: "deterministic-crash-attempt",
      });
    } catch {
      observeError(errors, stage);
    } finally {
      for (const resource of [crashWorker, worker]) {
        if (resource !== undefined) {
          try {
            await resource.close();
          } catch {
            observeError(errors, "WORKER_CLOSE");
          }
        }
      }
      if (application !== undefined) {
        try {
          await application.close();
        } catch {
          observeError(errors, "APPLICATION_CLOSE");
        }
      }
      if (owner !== undefined) {
        try {
          if (evaluationServiceIdentityPrepared) {
            await restorePhase12EvaluationMutableFixture(
              evaluationAuthorization,
              owner,
              conversationId,
            );
            await restorePhase12EvaluationBinding(
              evaluationAuthorization,
              owner,
            );
          }
          await clearPhase12IngressEvaluationState(
            evaluationAuthorization,
            owner,
          );
          if (evaluationServiceIdentityPrepared) {
            await clearPhase12EvaluationServiceIdentity(
              evaluationAuthorization,
              owner,
            );
          }
        } catch {
          observeError(errors, "CLEANUP");
        }
      }
    }

    const observation = {
      state,
      calls,
      events,
      traces,
      errors,
      security,
      side_effects: sideEffects,
    };
    const serialized = JSON.stringify(observation);
    if (sensitiveValues.some((value) => serialized.includes(value))) {
      return {
        state: {},
        calls: [],
        events: [],
        traces: [],
        errors: [
          {
            name: "Error",
            code: "CHANNEL_EVALUATION_CONTENT_LEAK",
            message: "Kernel Phase 12 channel evaluation content safety failed",
          },
        ],
        security: [{ code: "RAW_CHANNEL_CONTENT_OBSERVED" }],
        side_effects: [],
      };
    }
    return observation;
  };
}
