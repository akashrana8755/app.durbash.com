import pg from "pg";
import type { LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ClaimedJob } from "@durbash/infra";
import {
  PostgresConnection,
  PostgresTenantUnitOfWork,
  PostgresWorkQueue,
} from "@durbash/infra/postgres";
import {
  jobId,
  principalId,
  requestId,
  sha256,
  traceId,
  UuidV7Generator,
  workspaceId,
  type ActorContext,
  type IdGenerator,
} from "@durbash/shared";

import { signDevelopmentToken } from "../auth/index.js";
import {
  createTwilioTestSignature,
  twilioSmsDeliveryQueueName,
  TwilioSmsTransport,
  TWILIO_SMS_INBOUND_PATH,
  type ChannelFetch,
  type TwilioForm,
} from "../channel/index.js";
import {
  createApplication,
  type KernelApplication,
} from "../composition/index.js";
import { Phase12TwilioSmsDeliveryJobHandler } from "../worker/index.js";
import {
  agentA,
  loadTestConfig,
  principalA,
  workspaceA,
} from "../testing/test-environment.js";

const SERVICE_PRINCIPAL_ID = "00000000-0000-7000-8000-000000000980";
const CONTACT_ID = "10000000-0000-7000-8000-000000000001";
const BINDING_ID = "12000000-0000-7000-8000-000000000081";
const ADDRESS_ID = "12000000-0000-7000-8000-000000000082";
const OVERSIZED_CONVERSATION_ID = "12000000-0000-7000-8000-000000000083";
const OVERSIZED_MESSAGE_ID = "12000000-0000-7000-8000-000000000084";
const OVERSIZED_ATTEMPT_ID = "12000000-0000-7000-8000-000000000085";
const OVERSIZED_JOB_ID = "12000000-0000-7000-8000-000000000086";
const OVERSIZED_CREATED_EVENT_ID = "12000000-0000-7000-8000-000000000087";
const RACE_CONVERSATION_ID = "12000000-0000-7000-8000-000000000088";
const RACE_MESSAGE_ID = "12000000-0000-7000-8000-000000000089";
const RACE_ATTEMPT_ID = "12000000-0000-7000-8000-00000000008a";
const RACE_JOB_ID = "12000000-0000-7000-8000-00000000008b";
const RACE_CREATED_EVENT_ID = "12000000-0000-7000-8000-00000000008c";
const CLAIM_GAP_CONVERSATION_ID = "12000000-0000-7000-8000-000000000093";
const CLAIM_GAP_MESSAGE_ID = "12000000-0000-7000-8000-000000000094";
const CLAIM_GAP_ATTEMPT_ID = "12000000-0000-7000-8000-000000000095";
const CLAIM_GAP_JOB_ID = "12000000-0000-7000-8000-000000000096";
const CLAIM_GAP_CREATED_EVENT_ID = "12000000-0000-7000-8000-000000000097";
const RETRY_CONVERSATION_ID = "12000000-0000-7000-8000-000000000098";
const RETRY_MESSAGE_ID = "12000000-0000-7000-8000-000000000099";
const RETRY_ATTEMPT_ID = "12000000-0000-7000-8000-00000000009a";
const RETRY_JOB_ID = "12000000-0000-7000-8000-00000000009b";
const RETRY_CREATED_EVENT_ID = "12000000-0000-7000-8000-00000000009c";
const FENCE_CONVERSATION_ID = "12000000-0000-7000-8000-00000000009d";
const FENCE_MESSAGE_ID = "12000000-0000-7000-8000-00000000009e";
const FENCE_ATTEMPT_ID = "12000000-0000-7000-8000-00000000009f";
const FENCE_JOB_ID = "12000000-0000-7000-8000-0000000000a0";
const FENCE_CREATED_EVENT_ID = "12000000-0000-7000-8000-0000000000a1";
const CONFLICT_CONVERSATION_ID = "12000000-0000-7000-8000-0000000000a2";
const CONFLICT_MESSAGE_ID = "12000000-0000-7000-8000-0000000000a3";
const CONFLICT_ATTEMPT_ID = "12000000-0000-7000-8000-0000000000a4";
const CONFLICT_JOB_ID = "12000000-0000-7000-8000-0000000000a5";
const CONFLICT_CREATED_EVENT_ID = "12000000-0000-7000-8000-0000000000a6";
const INBOUND_CONVERSATION_ID = "12000000-0000-7000-8000-0000000000a7";
const LOCAL_COLLISION_CONVERSATION_ID = "12000000-0000-7000-8000-0000000000a8";
const LOCAL_COLLISION_MESSAGE_ID = "12000000-0000-7000-8000-0000000000a9";
const OPTIONAL_TO_CONVERSATION_ID = "12000000-0000-7000-8000-0000000000b0";
const OPTIONAL_TO_MESSAGE_ID = "12000000-0000-7000-8000-0000000000b1";
const OPTIONAL_TO_ATTEMPT_ID = "12000000-0000-7000-8000-0000000000b2";
const OPTIONAL_TO_CREATED_EVENT_ID = "12000000-0000-7000-8000-0000000000b3";
const OPTIONAL_TO_STARTED_EVENT_ID = "12000000-0000-7000-8000-0000000000b4";
const PENDING_MATCH_CONVERSATION_ID = "12000000-0000-7000-8000-0000000000c0";
const PENDING_MATCH_MESSAGE_ID = "12000000-0000-7000-8000-0000000000c1";
const PENDING_MATCH_ATTEMPT_ID = "12000000-0000-7000-8000-0000000000c2";
const PENDING_MATCH_CREATED_EVENT_ID = "12000000-0000-7000-8000-0000000000c3";
const PENDING_CONFLICT_CONVERSATION_ID = "12000000-0000-7000-8000-0000000000c4";
const PENDING_CONFLICT_MESSAGE_ID = "12000000-0000-7000-8000-0000000000c5";
const PENDING_CONFLICT_ATTEMPT_ID = "12000000-0000-7000-8000-0000000000c6";
const PENDING_CONFLICT_CREATED_EVENT_ID =
  "12000000-0000-7000-8000-0000000000c7";
const ACCOUNT_SID = "AC00000000000000000000000000000001";
const API_KEY_SID = "SK00000000000000000000000000000001";
const SECOND_ACCOUNT_SID = "AC00000000000000000000000000000002";
const SECOND_API_KEY_SID = "SK00000000000000000000000000000002";
const API_KEY_SECRET = "phase12-integration-api-key-secret";
const WEBHOOK_AUTH_TOKEN = "phase12-integration-webhook-auth-token";
const WEBHOOK_BASE_URL = "https://phase12-webhooks.example.test";
const BUSINESS_ADDRESS = "+15550109981";
const CONTACT_ADDRESS = "+15551119981";
const INBOUND_PERMISSION_PROVIDER_MESSAGE_ID = `SM${"1".repeat(32)}`;
const INBOUND_CONSENT_PROVIDER_MESSAGE_ID = `SM${"2".repeat(32)}`;
const INBOUND_THREAD_KEY = `twilio-sms:${sha256({
  channelBindingId: BINDING_ID,
  contactChannelAddressId: ADDRESS_ID,
})}`;
const PROVIDER_MESSAGE_ID = `SM${"8".repeat(32)}`;
const CLAIM_GAP_PROVIDER_MESSAGE_ID = `SM${"7".repeat(32)}`;
const RETRY_PROVIDER_MESSAGE_ID = `SM${"9".repeat(32)}`;
const CONFLICT_CALLBACK_PROVIDER_MESSAGE_ID = `SM${"5".repeat(32)}`;
const CONFLICT_RESPONSE_PROVIDER_MESSAGE_ID = `SM${"6".repeat(32)}`;
const LOCAL_COLLISION_PROVIDER_MESSAGE_ID = `SM${"3".repeat(32)}`;
const RESPONSE_FIRST_CONFLICT_PROVIDER_MESSAGE_ID = `SM${"4".repeat(32)}`;
const PENDING_CALLBACK_PROVIDER_MESSAGE_ID = `SM${"a".repeat(32)}`;
const OPTIONAL_TO_PROVIDER_MESSAGE_ID = `SM${"b".repeat(32)}`;
const MISMATCHED_TO_PROVIDER_MESSAGE_ID = `SM${"c".repeat(32)}`;
const PENDING_MATCH_PROVIDER_MESSAGE_ID = `SM${"d".repeat(32)}`;
const PENDING_CONFLICT_PROVIDER_MESSAGE_ID = `SM${"e".repeat(32)}`;
const PENDING_CONFLICT_CALLBACK_MESSAGE_ID = `SM${"0".repeat(32)}`;
const PENDING_MATCH_RESPONSE_FINGERPRINT = "1".repeat(64);
const PENDING_CONFLICT_RESPONSE_FINGERPRINT = "2".repeat(64);
const WORKER_ID = "phase12-integration-worker";
const OVERSIZED_TEXT = "🙂".repeat(2_100);
const DELIVERY_QUEUE_NAME = twilioSmsDeliveryQueueName({
  accountSid: ACCOUNT_SID,
  apiKeySid: API_KEY_SID,
  servicePrincipalId: SERVICE_PRINCIPAL_ID,
});

const apiConfig = loadTestConfig({
  KERNEL_PROCESS_MODE: "api",
  CHANNEL_PROVIDER: "twilio_sms",
  ALLOW_LIVE_CHANNEL: "true",
  TWILIO_DATA_EGRESS_ACKNOWLEDGED: "true",
  TWILIO_ACCOUNT_SID: ACCOUNT_SID,
  TWILIO_WEBHOOK_BASE_URL: WEBHOOK_BASE_URL,
  TWILIO_WEBHOOK_AUTH_TOKEN: WEBHOOK_AUTH_TOKEN,
  INTERNAL_HARNESS_ENABLED: "false",
});

const deliveryActor: ActorContext = Object.freeze({
  requestId: requestId("12000000-0000-7000-8000-000000000091"),
  traceId: traceId("12000000-0000-7000-8000-000000000092"),
  workspaceId: workspaceId(workspaceA),
  principalId: principalId(SERVICE_PRINCIPAL_ID),
  principalType: "SERVICE",
  authenticationMethod: "API_KEY",
  membershipRole: "SERVICE",
  grantedPermissions: Object.freeze(["job:execute"]),
  permissionsVersion: 1,
});

let owner: pg.Client;
let application: KernelApplication;
let workerConnection: PostgresConnection;
let workerUnitOfWork: PostgresTenantUnitOfWork;
let workQueue: PostgresWorkQueue;
let deliveryHandler: Phase12TwilioSmsDeliveryJobHandler;
let bearerToken: string;
let providerFetchCalls = 0;
let observedOutboundForm: URLSearchParams | undefined;
let callbackResponse:
  { readonly statusCode: number; readonly body: string } | undefined;
let callbackError: unknown;
let claimGapProviderCalls = 0;
let retryProviderCalls = 0;
let raceProviderCalls = 0;
let conflictProviderCalls = 0;

interface DeliveryMutationState {
  readonly attempt_status: string;
  readonly message_status: string;
  readonly provider_message_id: string | null;
  readonly provider_response_fingerprint: string | null;
  readonly error_code: string | null;
  readonly event_types: string[];
  readonly audit_count: number;
  readonly outbox_count: number;
}

interface PendingCallbackProtectedState {
  readonly attempt_status: string;
  readonly message_status: string;
  readonly attempt_provider_message_id: string | null;
  readonly message_provider_message_id: string | null;
  readonly conflicting_provider_message_id: string | null;
  readonly provider_request_id: string | null;
  readonly provider_status: string | null;
  readonly provider_response_fingerprint: string | null;
  readonly error_code: string | null;
  readonly retryable: boolean;
  readonly started_at: Date | null;
  readonly accepted_at: Date | null;
  readonly completed_at: Date | null;
  readonly updated_at: Date;
}

class DelayingIdGenerator implements IdGenerator {
  private calls = 0;
  private readonly delegate = new UuidV7Generator();

  constructor(
    private readonly delayedCall: number,
    private readonly delayMilliseconds: number,
  ) {}

  next(): string {
    this.calls += 1;
    if (this.calls === this.delayedCall) {
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        this.delayMilliseconds,
      );
    }
    return this.delegate.next();
  }
}

describe.sequential("Phase 12 SMS channel integration boundaries", () => {
  beforeAll(async () => {
    owner = new pg.Client({
      connectionString: apiConfig.database.migrationUrl!,
    });
    await owner.connect();
    await owner.query("SET ROLE durbash_owner");
    await cleanupFixtures();
    await installFixtures();

    application = await createApplication(apiConfig);
    workerConnection = new PostgresConnection({
      url: apiConfig.database.workerUrl,
      poolMin: 0,
      poolMax: 2,
      applicationName: "phase12-channel-integration-worker",
      statementTimeoutMs: apiConfig.database.statementTimeoutMs,
      lockTimeoutMs: 10_000,
    });
    await workerConnection.assertRuntimeRole("durbash_worker");
    workerUnitOfWork = new PostgresTenantUnitOfWork(workerConnection);
    workQueue = new PostgresWorkQueue(workerConnection);
    const transport = new TwilioSmsTransport(
      {
        accountSid: ACCOUNT_SID,
        apiKeySid: API_KEY_SID,
        apiKeySecret: API_KEY_SECRET,
        webhookBaseUrl: WEBHOOK_BASE_URL,
        invocationTimeoutMs: 5_000,
        maxResponseBytes: 65_536,
      },
      providerFetch,
    );
    deliveryHandler = new Phase12TwilioSmsDeliveryJobHandler(
      workerUnitOfWork,
      new UuidV7Generator(),
      transport,
      {
        accountSid: ACCOUNT_SID,
        apiKeySid: API_KEY_SID,
        servicePrincipalId: SERVICE_PRINCIPAL_ID,
        maxOutboundAttempts: 3,
        jobMaxAttempts: 10,
        outboxMaxAttempts: 5,
      },
    );
    bearerToken = await signDevelopmentToken({
      auth: apiConfig.auth,
      workspaceId: workspaceA,
      principalId: principalA,
      principalType: "HUMAN",
    });
  });

  it("rejects the wrong provider or conversation partition without mutation", async () => {
    const secondQueue = twilioSmsDeliveryQueueName({
      accountSid: SECOND_ACCOUNT_SID,
      apiKeySid: SECOND_API_KEY_SID,
      servicePrincipalId: SERVICE_PRINCIPAL_ID,
    });
    expect(secondQueue).not.toBe(DELIVERY_QUEUE_NAME);
    expect(secondQueue).not.toContain(SECOND_ACCOUNT_SID);
    expect(secondQueue).not.toContain(SECOND_API_KEY_SID);
    await expect(
      deliveryHandler.handle(
        {
          ...deliveryJob(RACE_JOB_ID, RACE_MESSAGE_ID),
          queueName: secondQueue,
        },
        deliveryActor,
      ),
    ).rejects.toMatchObject({ retryable: false });
    await expect(
      deliveryHandler.handle(
        {
          ...deliveryJob(RACE_JOB_ID, RACE_MESSAGE_ID),
          partitionKey: FENCE_CONVERSATION_ID,
        },
        deliveryActor,
      ),
    ).rejects.toMatchObject({ retryable: false });

    const state = await owner.query<{
      attempt_status: string;
      message_status: string;
      event_count: number;
    }>(
      `SELECT attempt.status AS attempt_status,
              message.delivery_status AS message_status,
              (
                SELECT count(*)::integer
                  FROM conversation.delivery_events AS event
                 WHERE event.workspace_id = attempt.workspace_id
                   AND event.delivery_attempt_id = attempt.delivery_attempt_id
              ) AS event_count
         FROM conversation.delivery_attempts AS attempt
         JOIN conversation.messages AS message
           ON message.workspace_id = attempt.workspace_id
          AND message.message_id = attempt.message_id
        WHERE attempt.workspace_id = $1::uuid
          AND attempt.delivery_attempt_id = $2::uuid`,
      [workspaceA, RACE_ATTEMPT_ID],
    );
    expect(state.rows[0]).toEqual({
      attempt_status: "PENDING",
      message_status: "PENDING",
      event_count: 1,
    });
    expect(providerFetchCalls).toBe(0);
  });

  afterAll(async () => {
    try {
      await Promise.all([application?.close(), workerConnection?.destroy()]);
    } finally {
      try {
        if (owner !== undefined) await cleanupFixtures();
      } finally {
        await owner?.end();
      }
    }
  });

  it("rejects product-API message injection into an SMS conversation", async () => {
    const response = await application.http.inject({
      method: "POST",
      url: `/api/v1/conversations/${RACE_CONVERSATION_ID}/messages`,
      headers: {
        authorization: `Bearer ${bearerToken}`,
        "idempotency-key": "phase12-product-api-channel-injection",
      },
      payload: {
        clientMessageId: "phase12-product-api-channel-injection",
        text: "This must enter only through the signed provider webhook.",
      },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      error: {
        code: "CHANNEL_MESSAGE_SOURCE_NOT_ALLOWED",
        retryable: false,
      },
    });
    const persisted = await owner.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM conversation.messages
        WHERE workspace_id = $1::uuid
          AND conversation_id = $2::uuid`,
      [workspaceA, RACE_CONVERSATION_ID],
    );
    expect(persisted.rows[0]?.count).toBe("1");
  });

  it("serializes inbound admission with current job-execute authority", async () => {
    const originalMembership = await owner.query<{
      permissions: string[];
      permissions_version: string;
    }>(
      `SELECT permissions, permissions_version::text
         FROM iam.workspace_memberships
        WHERE workspace_id = $1::uuid
          AND principal_id = $2::uuid`,
      [workspaceA, SERVICE_PRINCIPAL_ID],
    );
    const ownerPid = await owner.query<{ pid: number }>(
      "SELECT pg_catalog.pg_backend_pid() AS pid",
    );
    let transactionOpen = false;
    try {
      await owner.query("BEGIN");
      transactionOpen = true;
      await owner.query(
        `SELECT 1
           FROM iam.workspace_memberships
          WHERE workspace_id = $1::uuid
            AND principal_id = $2::uuid
          FOR UPDATE`,
        [workspaceA, SERVICE_PRINCIPAL_ID],
      );
      const inbound = sendInbound(
        INBOUND_PERMISSION_PROVIDER_MESSAGE_ID,
        "Phase 12 current job authority fence",
      );
      let blockFailure: unknown;
      try {
        await waitForBlockedInboundFence(ownerPid.rows[0]!.pid);
      } catch (error) {
        blockFailure = error;
      }
      await owner.query(
        `UPDATE iam.workspace_memberships
            SET permissions = pg_catalog.array_remove(
                  permissions,
                  'job:execute'
                ),
                permissions_version = permissions_version + 1
          WHERE workspace_id = $1::uuid
            AND principal_id = $2::uuid`,
        [workspaceA, SERVICE_PRINCIPAL_ID],
      );
      await owner.query("COMMIT");
      transactionOpen = false;
      const response = await inbound;
      if (blockFailure !== undefined) {
        throw new Error("Could not observe the blocked SMS inbound fence", {
          cause: blockFailure,
        });
      }
      expect(response.statusCode).toBe(200);
      await expectInboundPersistedWithoutRun(
        INBOUND_PERMISSION_PROVIDER_MESSAGE_ID,
      );
    } finally {
      if (transactionOpen) await owner.query("ROLLBACK");
      const original = originalMembership.rows[0];
      if (original !== undefined) {
        await owner.query(
          `UPDATE iam.workspace_memberships
              SET permissions = $3::text[],
                  permissions_version = $4::bigint
            WHERE workspace_id = $1::uuid
              AND principal_id = $2::uuid`,
          [
            workspaceA,
            SERVICE_PRINCIPAL_ID,
            original.permissions,
            original.permissions_version,
          ],
        );
      }
    }
  });

  it("re-reads consent after the inbound contact fence acquires its lock", async () => {
    const originalAddress = await owner.query<{
      consent_status: string;
      consent_source: string | null;
      consent_recorded_at: Date | null;
      opted_out_at: Date | null;
    }>(
      `SELECT consent_status,
              consent_source,
              consent_recorded_at,
              opted_out_at
         FROM conversation.contact_channel_addresses
        WHERE workspace_id = $1::uuid
          AND contact_channel_address_id = $2::uuid`,
      [workspaceA, ADDRESS_ID],
    );
    const ownerPid = await owner.query<{ pid: number }>(
      "SELECT pg_catalog.pg_backend_pid() AS pid",
    );
    let transactionOpen = false;
    try {
      await owner.query("BEGIN");
      transactionOpen = true;
      await owner.query(
        `SELECT 1
           FROM conversation.contact_channel_addresses
          WHERE workspace_id = $1::uuid
            AND contact_channel_address_id = $2::uuid
          FOR UPDATE`,
        [workspaceA, ADDRESS_ID],
      );
      const inbound = sendInbound(
        INBOUND_CONSENT_PROVIDER_MESSAGE_ID,
        "Phase 12 current consent fence",
      );
      let blockFailure: unknown;
      try {
        await waitForBlockedInboundFence(ownerPid.rows[0]!.pid);
      } catch (error) {
        blockFailure = error;
      }
      await owner.query(
        `UPDATE conversation.contact_channel_addresses
            SET consent_status = 'OPTED_OUT',
                consent_source = 'PHASE12_TOCTOU_TEST',
                consent_recorded_at = pg_catalog.clock_timestamp(),
                opted_out_at = pg_catalog.clock_timestamp()
          WHERE workspace_id = $1::uuid
            AND contact_channel_address_id = $2::uuid`,
        [workspaceA, ADDRESS_ID],
      );
      await owner.query("COMMIT");
      transactionOpen = false;
      const response = await inbound;
      if (blockFailure !== undefined) {
        throw new Error("Could not observe the blocked SMS contact fence", {
          cause: blockFailure,
        });
      }
      expect(response.statusCode).toBe(200);
      await expectInboundPersistedWithoutRun(
        INBOUND_CONSENT_PROVIDER_MESSAGE_ID,
      );
    } finally {
      if (transactionOpen) await owner.query("ROLLBACK");
      const original = originalAddress.rows[0];
      if (original !== undefined) {
        await owner.query(
          `UPDATE conversation.contact_channel_addresses
              SET consent_status = $3,
                  consent_source = $4,
                  consent_recorded_at = $5,
                  opted_out_at = $6
            WHERE workspace_id = $1::uuid
              AND contact_channel_address_id = $2::uuid`,
          [
            workspaceA,
            ADDRESS_ID,
            original.consent_status,
            original.consent_source,
            original.consent_recorded_at,
            original.opted_out_at,
          ],
        );
      }
    }
  });

  it("rolls back suppression when its job lease expires before commit", async () => {
    await setJobLease(OVERSIZED_JOB_ID, "2 seconds");
    const expiringHandler = createTestDeliveryHandler(
      new DelayingIdGenerator(1, 2_250),
      () => {
        throw new Error("Suppressed content reached the SMS provider");
      },
    );
    try {
      await expect(
        expiringHandler.handle(
          deliveryJob(OVERSIZED_JOB_ID, OVERSIZED_MESSAGE_ID),
          deliveryActor,
        ),
      ).rejects.toMatchObject({ code: "40001" });

      const state = await readDeliveryMutationState(
        OVERSIZED_ATTEMPT_ID,
        OVERSIZED_MESSAGE_ID,
      );
      expect(state).toEqual({
        attempt_status: "PENDING",
        message_status: "PENDING",
        provider_message_id: null,
        provider_response_fingerprint: null,
        error_code: null,
        event_types: ["ATTEMPT_CREATED"],
        audit_count: 0,
        outbox_count: 0,
      });
    } finally {
      await setJobLease(OVERSIZED_JOB_ID, "10 minutes");
    }
  });

  it("suppresses an oversized UTF-8 SMS before any provider call", async () => {
    expect(Buffer.byteLength(OVERSIZED_TEXT, "utf8")).toBeGreaterThan(8_192);
    const result = await handleAndComplete(
      deliveryJob(OVERSIZED_JOB_ID, OVERSIZED_MESSAGE_ID),
    );

    expect(result).toMatchObject({
      messageId: OVERSIZED_MESSAGE_ID,
      deliveryStatus: "SUPPRESSED",
      replayed: false,
    });
    expect(providerFetchCalls).toBe(0);

    const state = await owner.query<{
      attempt_status: string;
      message_status: string;
      error_code: string | null;
      job_status: string;
      job_delivery_status: string | null;
      suppression_events: number;
      evidence: string;
    }>(
      `SELECT attempt.status AS attempt_status,
              message.delivery_status AS message_status,
              attempt.error_code,
              job.status AS job_status,
              job.result ->> 'deliveryStatus' AS job_delivery_status,
              (
                SELECT count(*)::integer
                  FROM conversation.delivery_events AS event
                 WHERE event.workspace_id = attempt.workspace_id
                   AND event.delivery_attempt_id = attempt.delivery_attempt_id
                   AND event.event_type = 'SEND_SUPPRESSED'
                   AND event.failure_code = 'CHANNEL_CONTENT_SUPPRESSED'
              ) AS suppression_events,
              COALESCE((
                SELECT pg_catalog.string_agg(outbox.payload::text, '')
                  FROM infra.outbox_events AS outbox
                 WHERE outbox.workspace_id = message.workspace_id
                   AND outbox.payload ->> 'messageId' = message.message_id::text
              ), '') AS evidence
         FROM conversation.delivery_attempts AS attempt
         JOIN conversation.messages AS message
           ON message.workspace_id = attempt.workspace_id
          AND message.message_id = attempt.message_id
         JOIN infra.jobs AS job
           ON job.workspace_id = attempt.workspace_id
          AND job.job_id = $3::uuid
        WHERE attempt.workspace_id = $1::uuid
          AND attempt.delivery_attempt_id = $2::uuid`,
      [workspaceA, OVERSIZED_ATTEMPT_ID, OVERSIZED_JOB_ID],
    );
    expect(state.rows[0]).toMatchObject({
      attempt_status: "SUPPRESSED",
      message_status: "SUPPRESSED",
      error_code: "CHANNEL_CONTENT_SUPPRESSED",
      job_status: "SUCCEEDED",
      job_delivery_status: "SUPPRESSED",
      suppression_events: 1,
    });
    expect(state.rows[0]?.evidence).not.toContain(OVERSIZED_TEXT);
    expect(state.rows[0]?.evidence).not.toContain(CONTACT_ADDRESS);
  });

  it("keeps only SEND_STARTED when accepted or ambiguous results outlive the lease", async () => {
    const responses = [
      () => acceptedProviderResponse(CLAIM_GAP_PROVIDER_MESSAGE_ID),
      () =>
        new Response(JSON.stringify({ message: "provider unavailable" }), {
          status: 503,
          headers: {
            "content-type": "application/json",
            "twilio-request-id": "RQphase12ambiguous",
          },
        }),
    ] as const;

    for (const response of responses) {
      await resetClaimGapDelivery();
      await setJobLease(CLAIM_GAP_JOB_ID, "2 seconds");
      let localProviderCalls = 0;
      const expiringHandler = createTestDeliveryHandler(
        new DelayingIdGenerator(2, 2_250),
        () => {
          localProviderCalls += 1;
          return Promise.resolve(response());
        },
      );
      try {
        await expect(
          expiringHandler.handle(
            deliveryJob(CLAIM_GAP_JOB_ID, CLAIM_GAP_MESSAGE_ID, 3),
            deliveryActor,
          ),
        ).rejects.toMatchObject({ code: "40001" });
        expect(localProviderCalls).toBe(1);
        const state = await readDeliveryMutationState(
          CLAIM_GAP_ATTEMPT_ID,
          CLAIM_GAP_MESSAGE_ID,
        );
        expect(state).toEqual({
          attempt_status: "SENDING",
          message_status: "SENDING",
          provider_message_id: null,
          provider_response_fingerprint: null,
          error_code: null,
          event_types: ["ATTEMPT_CREATED", "SEND_STARTED"],
          audit_count: 0,
          outbox_count: 0,
        });
      } finally {
        await resetClaimGapDelivery();
      }
    }
  });

  it("does not confuse infrastructure claim retries with physical SMS attempts", async () => {
    const result = await handleAndComplete(
      deliveryJob(CLAIM_GAP_JOB_ID, CLAIM_GAP_MESSAGE_ID, 3),
    );

    expect(result).toMatchObject({
      messageId: CLAIM_GAP_MESSAGE_ID,
      deliveryStatus: "SENT",
      attemptNumber: 1,
      replayed: false,
    });
    expect(claimGapProviderCalls).toBe(1);
    const persisted = await owner.query<{
      attempt_number: number;
      status: string;
      provider_message_id: string | null;
    }>(
      `SELECT attempt_number, status, provider_message_id
         FROM conversation.delivery_attempts
        WHERE workspace_id = $1::uuid
          AND message_id = $2::uuid`,
      [workspaceA, CLAIM_GAP_MESSAGE_ID],
    );
    expect(persisted.rows).toEqual([
      {
        attempt_number: 1,
        status: "SENT",
        provider_message_id: CLAIM_GAP_PROVIDER_MESSAGE_ID,
      },
    ]);
  });

  it("accepts a signed minimal callback without To but rejects a supplied destination mismatch", async () => {
    const mismatched = await sendDeliveryStatusCallback(
      OPTIONAL_TO_ATTEMPT_ID,
      MISMATCHED_TO_PROVIDER_MESSAGE_ID,
      "delivered",
      "+15551119982",
    );
    expect(mismatched.statusCode).toBe(200);

    const rejected = await owner.query<{
      attempt_status: string;
      message_status: string;
      attempt_provider_message_id: string | null;
      receipt_status: string;
      receipt_conversation_id: string | null;
      receipt_message_id: string | null;
      event_count: number;
    }>(
      `SELECT attempt.status AS attempt_status,
              message.delivery_status AS message_status,
              attempt.provider_message_id AS attempt_provider_message_id,
              receipt.processing_status AS receipt_status,
              receipt.conversation_id::text AS receipt_conversation_id,
              receipt.message_id::text AS receipt_message_id,
              (
                SELECT count(*)::integer
                  FROM conversation.delivery_events AS event
                 WHERE event.workspace_id = attempt.workspace_id
                   AND event.delivery_attempt_id = attempt.delivery_attempt_id
              ) AS event_count
         FROM conversation.delivery_attempts AS attempt
         JOIN conversation.messages AS message
           ON message.workspace_id = attempt.workspace_id
          AND message.message_id = attempt.message_id
         JOIN conversation.provider_events AS receipt
           ON receipt.workspace_id = attempt.workspace_id
          AND receipt.channel_binding_id = attempt.channel_binding_id
          AND receipt.provider_message_id = $3
        WHERE attempt.workspace_id = $1::uuid
          AND attempt.delivery_attempt_id = $2::uuid`,
      [workspaceA, OPTIONAL_TO_ATTEMPT_ID, MISMATCHED_TO_PROVIDER_MESSAGE_ID],
    );
    expect(rejected.rows[0]).toEqual({
      attempt_status: "SENDING",
      message_status: "SENDING",
      attempt_provider_message_id: null,
      receipt_status: "IGNORED",
      receipt_conversation_id: null,
      receipt_message_id: null,
      event_count: 2,
    });

    const minimal = await sendDeliveryStatusCallback(
      OPTIONAL_TO_ATTEMPT_ID,
      OPTIONAL_TO_PROVIDER_MESSAGE_ID,
      "delivered",
      null,
    );
    expect(minimal.statusCode).toBe(200);
    const replay = await sendDeliveryStatusCallback(
      OPTIONAL_TO_ATTEMPT_ID,
      OPTIONAL_TO_PROVIDER_MESSAGE_ID,
      "delivered",
      null,
    );
    expect(replay.statusCode).toBe(200);

    const accepted = await owner.query<{
      attempt_status: string;
      message_status: string;
      attempt_provider_message_id: string | null;
      receipt_status: string;
      receipt_conversation_id: string | null;
      receipt_message_id: string | null;
      event_types: string[];
    }>(
      `SELECT attempt.status AS attempt_status,
              message.delivery_status AS message_status,
              attempt.provider_message_id AS attempt_provider_message_id,
              receipt.processing_status AS receipt_status,
              receipt.conversation_id::text AS receipt_conversation_id,
              receipt.message_id::text AS receipt_message_id,
              (
                SELECT pg_catalog.array_agg(
                         event.event_type ORDER BY event.event_number
                       )
                  FROM conversation.delivery_events AS event
                 WHERE event.workspace_id = attempt.workspace_id
                   AND event.delivery_attempt_id = attempt.delivery_attempt_id
              ) AS event_types
         FROM conversation.delivery_attempts AS attempt
         JOIN conversation.messages AS message
           ON message.workspace_id = attempt.workspace_id
          AND message.message_id = attempt.message_id
         JOIN conversation.provider_events AS receipt
           ON receipt.workspace_id = attempt.workspace_id
          AND receipt.channel_binding_id = attempt.channel_binding_id
          AND receipt.provider_message_id = $3
        WHERE attempt.workspace_id = $1::uuid
          AND attempt.delivery_attempt_id = $2::uuid`,
      [workspaceA, OPTIONAL_TO_ATTEMPT_ID, OPTIONAL_TO_PROVIDER_MESSAGE_ID],
    );
    expect(accepted.rows[0]).toEqual({
      attempt_status: "DELIVERED",
      message_status: "DELIVERED",
      attempt_provider_message_id: OPTIONAL_TO_PROVIDER_MESSAGE_ID,
      receipt_status: "PROCESSED",
      receipt_conversation_id: OPTIONAL_TO_CONVERSATION_ID,
      receipt_message_id: OPTIONAL_TO_MESSAGE_ID,
      event_types: [
        "ATTEMPT_CREATED",
        "SEND_STARTED",
        "DELIVERY_STATUS_APPLIED",
      ],
    });
  });

  it("ignores a callback SID already owned by another workspace message", async () => {
    try {
      await owner.query(
        `INSERT INTO conversation.conversations (
           workspace_id, conversation_id, contact_id, agent_id,
           version, last_message_sequence, created_by_principal_id
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 2, 1, $5::uuid)`,
        [
          workspaceA,
          LOCAL_COLLISION_CONVERSATION_ID,
          CONTACT_ID,
          agentA,
          principalA,
        ],
      );
      await owner.query(
        `INSERT INTO conversation.messages (
           workspace_id, message_id, conversation_id, sequence_number,
           direction, sender_type, body_text, provider_message_id
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, 1,
           'INBOUND', 'CUSTOMER', 'Phase 12 workspace SID collision owner', $4
         )`,
        [
          workspaceA,
          LOCAL_COLLISION_MESSAGE_ID,
          LOCAL_COLLISION_CONVERSATION_ID,
          LOCAL_COLLISION_PROVIDER_MESSAGE_ID,
        ],
      );

      const callback = await sendDeliveryStatusCallback(
        FENCE_ATTEMPT_ID,
        LOCAL_COLLISION_PROVIDER_MESSAGE_ID,
        "delivered",
      );
      expect(callback.statusCode).toBe(200);

      const state = await owner.query<{
        attempt_status: string;
        message_status: string;
        attempt_provider_message_id: string | null;
        event_count: number;
        receipt_status: string;
        receipt_conversation_id: string | null;
        receipt_message_id: string | null;
      }>(
        `SELECT attempt.status AS attempt_status,
                target.delivery_status AS message_status,
                attempt.provider_message_id AS attempt_provider_message_id,
                (
                  SELECT count(*)::integer
                    FROM conversation.delivery_events AS event
                   WHERE event.workspace_id = attempt.workspace_id
                     AND event.delivery_attempt_id = attempt.delivery_attempt_id
                ) AS event_count,
                receipt.processing_status AS receipt_status,
                receipt.conversation_id::text AS receipt_conversation_id,
                receipt.message_id::text AS receipt_message_id
           FROM conversation.delivery_attempts AS attempt
           JOIN conversation.messages AS target
             ON target.workspace_id = attempt.workspace_id
            AND target.message_id = attempt.message_id
           JOIN conversation.provider_events AS receipt
             ON receipt.workspace_id = attempt.workspace_id
            AND receipt.channel_binding_id = attempt.channel_binding_id
            AND receipt.provider_message_id = $3
          WHERE attempt.workspace_id = $1::uuid
            AND attempt.delivery_attempt_id = $2::uuid`,
        [workspaceA, FENCE_ATTEMPT_ID, LOCAL_COLLISION_PROVIDER_MESSAGE_ID],
      );
      expect(state.rows[0]).toEqual({
        attempt_status: "PENDING",
        message_status: "PENDING",
        attempt_provider_message_id: null,
        event_count: 2,
        receipt_status: "IGNORED",
        receipt_conversation_id: FENCE_CONVERSATION_ID,
        receipt_message_id: FENCE_MESSAGE_ID,
      });
    } finally {
      await owner.query(
        `DELETE FROM conversation.messages
          WHERE workspace_id = $1::uuid
            AND message_id = $2::uuid`,
        [workspaceA, LOCAL_COLLISION_MESSAGE_ID],
      );
      await owner.query(
        `DELETE FROM conversation.conversations
          WHERE workspace_id = $1::uuid
            AND conversation_id = $2::uuid`,
        [workspaceA, LOCAL_COLLISION_CONVERSATION_ID],
      );
    }
  });

  it("ignores a signed callback for a never-sent PENDING attempt", async () => {
    const first = await sendDeliveryStatusCallback(
      FENCE_ATTEMPT_ID,
      PENDING_CALLBACK_PROVIDER_MESSAGE_ID,
      "delivered",
    );
    expect(first.statusCode).toBe(200);
    const replay = await sendDeliveryStatusCallback(
      FENCE_ATTEMPT_ID,
      PENDING_CALLBACK_PROVIDER_MESSAGE_ID,
      "delivered",
    );
    expect(replay.statusCode).toBe(200);

    const state = await owner.query<{
      attempt_status: string;
      message_status: string;
      attempt_provider_message_id: string | null;
      message_provider_message_id: string | null;
      receipt_status: string;
      receipt_conversation_id: string | null;
      receipt_message_id: string | null;
      ignored_events: number;
      ignored_audits: number;
      ignored_outbox: number;
    }>(
      `SELECT attempt.status AS attempt_status,
              message.delivery_status AS message_status,
              attempt.provider_message_id AS attempt_provider_message_id,
              message.provider_message_id AS message_provider_message_id,
              receipt.processing_status AS receipt_status,
              receipt.conversation_id::text AS receipt_conversation_id,
              receipt.message_id::text AS receipt_message_id,
              (
                SELECT count(*)::integer
                  FROM conversation.delivery_events AS event
                 WHERE event.workspace_id = attempt.workspace_id
                   AND event.delivery_attempt_id = attempt.delivery_attempt_id
                   AND event.provider_event_id = receipt.provider_event_id
                   AND event.event_type = 'CALLBACK_IGNORED'
                   AND event.from_status = 'PENDING'
                   AND event.to_status = 'PENDING'
                   AND event.failure_code IS NULL
              ) AS ignored_events,
              (
                SELECT count(*)::integer
                  FROM audit.audit_events AS audit
                 WHERE audit.workspace_id = attempt.workspace_id
                   AND audit.action = 'channel.sms.delivery_status_ignored'
                   AND audit.after_state ->> 'providerEventId' =
                       receipt.provider_event_id::text
              ) AS ignored_audits,
              (
                SELECT count(*)::integer
                  FROM infra.outbox_events AS outbox
                 WHERE outbox.workspace_id = attempt.workspace_id
                   AND outbox.event_type =
                       'channel.sms.delivery_status_ignored'
                   AND outbox.payload ->> 'providerEventId' =
                       receipt.provider_event_id::text
              ) AS ignored_outbox
         FROM conversation.delivery_attempts AS attempt
         JOIN conversation.messages AS message
           ON message.workspace_id = attempt.workspace_id
          AND message.message_id = attempt.message_id
         JOIN conversation.provider_events AS receipt
           ON receipt.workspace_id = attempt.workspace_id
          AND receipt.channel_binding_id = attempt.channel_binding_id
          AND receipt.provider_message_id = $3
        WHERE attempt.workspace_id = $1::uuid
          AND attempt.delivery_attempt_id = $2::uuid`,
      [workspaceA, FENCE_ATTEMPT_ID, PENDING_CALLBACK_PROVIDER_MESSAGE_ID],
    );
    expect(state.rows[0]).toEqual({
      attempt_status: "PENDING",
      message_status: "PENDING",
      attempt_provider_message_id: null,
      message_provider_message_id: null,
      receipt_status: "IGNORED",
      receipt_conversation_id: FENCE_CONVERSATION_ID,
      receipt_message_id: FENCE_MESSAGE_ID,
      ignored_events: 1,
      ignored_audits: 1,
      ignored_outbox: 1,
    });
  });

  it.each([
    {
      identityCase: "matching",
      conversationId: PENDING_MATCH_CONVERSATION_ID,
      messageId: PENDING_MATCH_MESSAGE_ID,
      attemptId: PENDING_MATCH_ATTEMPT_ID,
      existingProviderMessageId: PENDING_MATCH_PROVIDER_MESSAGE_ID,
      callbackProviderMessageId: PENDING_MATCH_PROVIDER_MESSAGE_ID,
      providerResponseFingerprint: PENDING_MATCH_RESPONSE_FINGERPRINT,
    },
    {
      identityCase: "differing",
      conversationId: PENDING_CONFLICT_CONVERSATION_ID,
      messageId: PENDING_CONFLICT_MESSAGE_ID,
      attemptId: PENDING_CONFLICT_ATTEMPT_ID,
      existingProviderMessageId: PENDING_CONFLICT_PROVIDER_MESSAGE_ID,
      callbackProviderMessageId: PENDING_CONFLICT_CALLBACK_MESSAGE_ID,
      providerResponseFingerprint: PENDING_CONFLICT_RESPONSE_FINGERPRINT,
    },
  ] as const)(
    "keeps PENDING state and identity immutable for a $identityCase preexisting provider SID",
    async ({
      conversationId,
      messageId,
      attemptId,
      existingProviderMessageId,
      callbackProviderMessageId,
      providerResponseFingerprint,
    }) => {
      const before = await inspectPendingCallbackProtectedState(
        attemptId,
        messageId,
      );
      expect(before).toMatchObject({
        attempt_status: "PENDING",
        message_status: "PENDING",
        attempt_provider_message_id: existingProviderMessageId,
        message_provider_message_id: existingProviderMessageId,
        conflicting_provider_message_id: null,
        provider_response_fingerprint: providerResponseFingerprint,
      });

      const first = await sendDeliveryStatusCallback(
        attemptId,
        callbackProviderMessageId,
        "delivered",
      );
      const replay = await sendDeliveryStatusCallback(
        attemptId,
        callbackProviderMessageId,
        "delivered",
      );
      expect(first.statusCode).toBe(200);
      expect(replay.statusCode).toBe(200);

      const after = await inspectPendingCallbackProtectedState(
        attemptId,
        messageId,
      );
      expect(after).toEqual(before);
      if (callbackProviderMessageId !== existingProviderMessageId) {
        expect(after.attempt_provider_message_id).not.toBe(
          callbackProviderMessageId,
        );
        expect(after.message_provider_message_id).not.toBe(
          callbackProviderMessageId,
        );
        expect(after.conflicting_provider_message_id).not.toBe(
          callbackProviderMessageId,
        );
      }

      const callbackReceiptKey = `${callbackProviderMessageId}:delivered:none:${attemptId}`;
      const evidence = await owner.query<{
        processing_status: string;
        receipt_provider_message_id: string;
        receipt_conversation_id: string | null;
        receipt_message_id: string | null;
        event_type: string;
        from_status: string | null;
        to_status: string;
        provider_status: string | null;
        failure_code: string | null;
        audit_actions: string[];
        outbox_event_types: string[];
      }>(
        `SELECT receipt.processing_status,
                receipt.provider_message_id AS receipt_provider_message_id,
                receipt.conversation_id::text AS receipt_conversation_id,
                receipt.message_id::text AS receipt_message_id,
                event.event_type,
                event.from_status,
                event.to_status,
                event.provider_status,
                event.failure_code,
                ARRAY(
                  SELECT audit.action
                    FROM audit.audit_events AS audit
                   WHERE audit.workspace_id = receipt.workspace_id
                     AND audit.after_state ->> 'providerEventId' =
                         receipt.provider_event_id::text
                   ORDER BY audit.action
                ) AS audit_actions,
                ARRAY(
                  SELECT outbox.event_type
                    FROM infra.outbox_events AS outbox
                   WHERE outbox.workspace_id = receipt.workspace_id
                     AND outbox.payload ->> 'providerEventId' =
                         receipt.provider_event_id::text
                   ORDER BY outbox.event_type
                ) AS outbox_event_types
           FROM conversation.provider_events AS receipt
           JOIN conversation.delivery_events AS event
             ON event.workspace_id = receipt.workspace_id
            AND event.provider_event_id = receipt.provider_event_id
          WHERE receipt.workspace_id = $1::uuid
            AND receipt.channel_binding_id = $2::uuid
            AND receipt.event_kind = 'DELIVERY_STATUS'
            AND receipt.provider_event_key = $3`,
        [workspaceA, BINDING_ID, callbackReceiptKey],
      );
      expect(evidence.rows).toEqual([
        {
          processing_status: "IGNORED",
          receipt_provider_message_id: callbackProviderMessageId,
          receipt_conversation_id: conversationId,
          receipt_message_id: messageId,
          event_type: "CALLBACK_IGNORED",
          from_status: "PENDING",
          to_status: "PENDING",
          provider_status: "delivered",
          failure_code: null,
          audit_actions: ["channel.sms.delivery_status_ignored"],
          outbox_event_types: ["channel.sms.delivery_status_ignored"],
        },
      ]);
    },
  );

  it("holds a response-first callback identity conflict for reconciliation", async () => {
    const firstConflict = await sendDeliveryStatusCallback(
      CLAIM_GAP_ATTEMPT_ID,
      RESPONSE_FIRST_CONFLICT_PROVIDER_MESSAGE_ID,
      "delivered",
    );
    expect(firstConflict.statusCode).toBe(200);
    const exactReplay = await sendDeliveryStatusCallback(
      CLAIM_GAP_ATTEMPT_ID,
      RESPONSE_FIRST_CONFLICT_PROVIDER_MESSAGE_ID,
      "delivered",
    );
    expect(exactReplay.statusCode).toBe(200);
    const laterCanonical = await sendDeliveryStatusCallback(
      CLAIM_GAP_ATTEMPT_ID,
      CLAIM_GAP_PROVIDER_MESSAGE_ID,
      "delivered",
    );
    expect(laterCanonical.statusCode).toBe(200);
    const laterConflicting = await sendDeliveryStatusCallback(
      CLAIM_GAP_ATTEMPT_ID,
      RESPONSE_FIRST_CONFLICT_PROVIDER_MESSAGE_ID,
      "read",
    );
    expect(laterConflicting.statusCode).toBe(200);

    const state = await owner.query<{
      attempt_status: string;
      message_status: string;
      attempt_provider_message_id: string | null;
      conflicting_provider_message_id: string | null;
      message_provider_message_id: string | null;
      provider_status: string | null;
      provider_response_fingerprint: string | null;
      error_code: string | null;
      job_status: string;
      job_delivery_status: string | null;
      reconciliation_events: number;
      ignored_callbacks: number;
      reconciliation_outbox: number;
      applied_callback_outbox: number;
      ignored_callback_outbox: number;
      provider_receipts: number;
      processed_receipts: number;
      ignored_receipts: number;
      linked_receipts: number;
    }>(
      `SELECT attempt.status AS attempt_status,
              message.delivery_status AS message_status,
              attempt.provider_message_id AS attempt_provider_message_id,
              attempt.conflicting_provider_message_id,
              message.provider_message_id AS message_provider_message_id,
              attempt.provider_status,
              attempt.provider_response_fingerprint,
              attempt.error_code,
              job.status AS job_status,
              job.result ->> 'deliveryStatus' AS job_delivery_status,
              (
                SELECT count(*)::integer
                  FROM conversation.delivery_events AS event
                 WHERE event.workspace_id = attempt.workspace_id
                   AND event.delivery_attempt_id = attempt.delivery_attempt_id
                   AND event.event_type = 'RECONCILIATION_REQUIRED'
                   AND event.failure_code =
                       'CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT'
              ) AS reconciliation_events,
              (
                SELECT count(*)::integer
                  FROM conversation.delivery_events AS event
                 WHERE event.workspace_id = attempt.workspace_id
                   AND event.delivery_attempt_id = attempt.delivery_attempt_id
                   AND event.event_type = 'CALLBACK_IGNORED'
                   AND event.failure_code =
                       'CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT'
              ) AS ignored_callbacks,
              (
                SELECT count(*)::integer
                  FROM infra.outbox_events AS outbox
                 WHERE outbox.workspace_id = attempt.workspace_id
                   AND outbox.aggregate_id = message.message_id::text
                   AND outbox.event_type =
                       'conversation.message.reconciliation_required'
              ) AS reconciliation_outbox,
              (
                SELECT count(*)::integer
                  FROM infra.outbox_events AS outbox
                 WHERE outbox.workspace_id = attempt.workspace_id
                   AND outbox.aggregate_id = attempt.delivery_attempt_id::text
                   AND outbox.event_type =
                       'channel.sms.delivery_status_applied'
              ) AS applied_callback_outbox,
              (
                SELECT count(*)::integer
                  FROM infra.outbox_events AS outbox
                 WHERE outbox.workspace_id = attempt.workspace_id
                   AND outbox.aggregate_id = attempt.delivery_attempt_id::text
                   AND outbox.event_type =
                       'channel.sms.delivery_status_ignored'
              ) AS ignored_callback_outbox,
              (
                SELECT count(*)::integer
                  FROM conversation.provider_events AS receipt
                 WHERE receipt.workspace_id = attempt.workspace_id
                   AND receipt.channel_binding_id = attempt.channel_binding_id
                   AND receipt.provider_message_id = ANY($4::text[])
              ) AS provider_receipts,
              (
                SELECT count(*)::integer
                  FROM conversation.provider_events AS receipt
                 WHERE receipt.workspace_id = attempt.workspace_id
                   AND receipt.channel_binding_id = attempt.channel_binding_id
                   AND receipt.provider_message_id = ANY($4::text[])
                   AND receipt.processing_status = 'PROCESSED'
              ) AS processed_receipts,
              (
                SELECT count(*)::integer
                  FROM conversation.provider_events AS receipt
                 WHERE receipt.workspace_id = attempt.workspace_id
                   AND receipt.channel_binding_id = attempt.channel_binding_id
                   AND receipt.provider_message_id = ANY($4::text[])
                   AND receipt.processing_status = 'IGNORED'
              ) AS ignored_receipts,
              (
                SELECT count(*)::integer
                  FROM conversation.provider_events AS receipt
                 WHERE receipt.workspace_id = attempt.workspace_id
                   AND receipt.channel_binding_id = attempt.channel_binding_id
                   AND receipt.provider_message_id = ANY($4::text[])
                   AND receipt.conversation_id = attempt.conversation_id
                   AND receipt.message_id = attempt.message_id
              ) AS linked_receipts
         FROM conversation.delivery_attempts AS attempt
         JOIN conversation.messages AS message
           ON message.workspace_id = attempt.workspace_id
          AND message.message_id = attempt.message_id
         JOIN infra.jobs AS job
           ON job.workspace_id = attempt.workspace_id
          AND job.job_id = $3::uuid
        WHERE attempt.workspace_id = $1::uuid
          AND attempt.delivery_attempt_id = $2::uuid`,
      [
        workspaceA,
        CLAIM_GAP_ATTEMPT_ID,
        CLAIM_GAP_JOB_ID,
        [
          CLAIM_GAP_PROVIDER_MESSAGE_ID,
          RESPONSE_FIRST_CONFLICT_PROVIDER_MESSAGE_ID,
        ],
      ],
    );
    expect(state.rows[0]).toMatchObject({
      attempt_status: "RECONCILIATION_REQUIRED",
      message_status: "RECONCILIATION_REQUIRED",
      attempt_provider_message_id: CLAIM_GAP_PROVIDER_MESSAGE_ID,
      conflicting_provider_message_id:
        RESPONSE_FIRST_CONFLICT_PROVIDER_MESSAGE_ID,
      message_provider_message_id: CLAIM_GAP_PROVIDER_MESSAGE_ID,
      provider_status: "queued",
      error_code: "CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT",
      job_status: "SUCCEEDED",
      job_delivery_status: "SENT",
      reconciliation_events: 1,
      ignored_callbacks: 2,
      reconciliation_outbox: 1,
      applied_callback_outbox: 1,
      ignored_callback_outbox: 2,
      provider_receipts: 3,
      processed_receipts: 1,
      ignored_receipts: 2,
      linked_receipts: 3,
    });
    expect(state.rows[0]?.provider_response_fingerprint).toMatch(
      /^[0-9a-f]{64}$/u,
    );
  });

  it("numbers a provider retry from the previous physical attempt", async () => {
    const firstClaim = deliveryJob(RETRY_JOB_ID, RETRY_MESSAGE_ID, 4);
    await expect(
      deliveryHandler.handle(firstClaim, deliveryActor),
    ).rejects.toMatchObject({ retryable: true });

    const rejected = await owner.query<{
      attempt_number: number;
      status: string;
      retryable: boolean;
    }>(
      `SELECT attempt_number, status, retryable
         FROM conversation.delivery_attempts
        WHERE workspace_id = $1::uuid
          AND message_id = $2::uuid`,
      [workspaceA, RETRY_MESSAGE_ID],
    );
    expect(rejected.rows).toEqual([
      { attempt_number: 1, status: "FAILED", retryable: true },
    ]);

    await owner.query(
      `UPDATE infra.jobs
          SET attempt_count = 9,
              lease_version = 2,
              lease_until = pg_catalog.clock_timestamp() + interval '10 minutes'
        WHERE workspace_id = $1::uuid
          AND job_id = $2::uuid`,
      [workspaceA, RETRY_JOB_ID],
    );
    const result = await handleAndComplete(
      deliveryJob(RETRY_JOB_ID, RETRY_MESSAGE_ID, 9, 2),
    );

    expect(result).toMatchObject({
      messageId: RETRY_MESSAGE_ID,
      deliveryStatus: "SENT",
      attemptNumber: 2,
      replayed: false,
    });
    expect(retryProviderCalls).toBe(2);
    const attempts = await owner.query<{
      attempt_number: number;
      status: string;
      retryable: boolean;
      provider_message_id: string | null;
    }>(
      `SELECT attempt_number, status, retryable, provider_message_id
         FROM conversation.delivery_attempts
        WHERE workspace_id = $1::uuid
          AND message_id = $2::uuid
        ORDER BY attempt_number`,
      [workspaceA, RETRY_MESSAGE_ID],
    );
    expect(attempts.rows).toEqual([
      {
        attempt_number: 1,
        status: "FAILED",
        retryable: true,
        provider_message_id: null,
      },
      {
        attempt_number: 2,
        status: "SENT",
        retryable: false,
        provider_message_id: RETRY_PROVIDER_MESSAGE_ID,
      },
    ]);
  });

  it("serializes the durable send decision with binding revocation", async () => {
    const ownerPid = await owner.query<{ pid: number }>(
      "SELECT pg_catalog.pg_backend_pid() AS pid",
    );
    await owner.query("BEGIN");
    await owner.query(
      `UPDATE conversation.channel_bindings
          SET status = 'DISABLED'
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid`,
      [workspaceA, BINDING_ID],
    );
    const providerCallsBefore = providerFetchCalls;
    const delivery = handleAndComplete(
      deliveryJob(FENCE_JOB_ID, FENCE_MESSAGE_ID),
    );
    let blockFailure: unknown;
    try {
      await waitForBlockedSendFence(ownerPid.rows[0]!.pid);
    } catch (error) {
      blockFailure = error;
    }
    await owner.query("COMMIT");
    try {
      if (blockFailure !== undefined) {
        throw new Error("Could not observe the blocked SMS send fence", {
          cause: blockFailure,
        });
      }
      const result = await delivery;
      expect(result).toMatchObject({
        messageId: FENCE_MESSAGE_ID,
        deliveryStatus: "SUPPRESSED",
        replayed: false,
      });
      expect(providerFetchCalls).toBe(providerCallsBefore);
      const state = await owner.query<{
        attempt_status: string;
        message_status: string;
        error_code: string | null;
        started_events: number;
      }>(
        `SELECT attempt.status AS attempt_status,
                message.delivery_status AS message_status,
                attempt.error_code,
                (
                  SELECT count(*)::integer
                    FROM conversation.delivery_events AS event
                   WHERE event.workspace_id = attempt.workspace_id
                     AND event.delivery_attempt_id = attempt.delivery_attempt_id
                     AND event.event_type = 'SEND_STARTED'
                ) AS started_events
           FROM conversation.delivery_attempts AS attempt
           JOIN conversation.messages AS message
             ON message.workspace_id = attempt.workspace_id
            AND message.message_id = attempt.message_id
          WHERE attempt.workspace_id = $1::uuid
            AND attempt.delivery_attempt_id = $2::uuid`,
        [workspaceA, FENCE_ATTEMPT_ID],
      );
      expect(state.rows[0]).toEqual({
        attempt_status: "SUPPRESSED",
        message_status: "SUPPRESSED",
        error_code: "CHANNEL_AUTHORITY_SUPPRESSED",
        started_events: 0,
      });
    } finally {
      await owner.query(
        `UPDATE conversation.channel_bindings
            SET status = 'ACTIVE'
          WHERE workspace_id = $1::uuid
            AND channel_binding_id = $2::uuid`,
        [workspaceA, BINDING_ID],
      );
    }
  });

  it("holds contradictory callback and send-response identities for reconciliation", async () => {
    const result = await handleAndComplete(
      deliveryJob(CONFLICT_JOB_ID, CONFLICT_MESSAGE_ID),
    );

    expect(result).toMatchObject({
      messageId: CONFLICT_MESSAGE_ID,
      deliveryStatus: "RECONCILIATION_REQUIRED",
      attemptNumber: 1,
      replayed: false,
    });
    expect(conflictProviderCalls).toBe(1);
    const callbackUrl = `${WEBHOOK_BASE_URL}/webhooks/v1/twilio/sms/status/${CONFLICT_ATTEMPT_ID}`;
    for (const providerStatus of ["queued", "delivered"] as const) {
      const form = {
        AccountSid: ACCOUNT_SID,
        MessageSid: CONFLICT_CALLBACK_PROVIDER_MESSAGE_ID,
        From: BUSINESS_ADDRESS,
        To: CONTACT_ADDRESS,
        MessageStatus: providerStatus,
      } satisfies TwilioForm;
      const callback = await application.http.inject({
        method: "POST",
        url: new URL(callbackUrl).pathname,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-twilio-signature": createTwilioTestSignature({
            authToken: WEBHOOK_AUTH_TOKEN,
            canonicalUrl: callbackUrl,
            form,
          }),
        },
        payload: new URLSearchParams(form).toString(),
      });
      expect(callback.statusCode).toBe(200);
    }
    const state = await owner.query<{
      attempt_status: string;
      message_status: string;
      attempt_provider_message_id: string | null;
      conflicting_provider_message_id: string | null;
      message_provider_message_id: string | null;
      provider_status: string | null;
      provider_request_id: string | null;
      provider_response_fingerprint: string | null;
      error_code: string | null;
      job_status: string;
      job_delivery_status: string | null;
      reconciliation_events: number;
      reconciliation_outbox: number;
      conflict_held_callbacks: number;
    }>(
      `SELECT attempt.status AS attempt_status,
              message.delivery_status AS message_status,
              attempt.provider_message_id AS attempt_provider_message_id,
              attempt.conflicting_provider_message_id,
              message.provider_message_id AS message_provider_message_id,
              attempt.provider_status,
              attempt.provider_request_id,
              attempt.provider_response_fingerprint,
              attempt.error_code,
              job.status AS job_status,
              job.result ->> 'deliveryStatus' AS job_delivery_status,
              (
                SELECT count(*)::integer
                  FROM conversation.delivery_events AS event
                 WHERE event.workspace_id = attempt.workspace_id
                   AND event.delivery_attempt_id = attempt.delivery_attempt_id
                   AND event.event_type = 'RECONCILIATION_REQUIRED'
                   AND event.failure_code =
                       'CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT'
              ) AS reconciliation_events,
              (
                SELECT count(*)::integer
                  FROM infra.outbox_events AS outbox
                 WHERE outbox.workspace_id = attempt.workspace_id
                   AND outbox.event_type =
                       'conversation.message.reconciliation_required'
                   AND outbox.aggregate_id = message.message_id::text
                   AND outbox.payload ->> 'failureCode' =
                       'CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT'
              ) AS reconciliation_outbox
              ,(
                SELECT count(*)::integer
                  FROM conversation.delivery_events AS event
                 WHERE event.workspace_id = attempt.workspace_id
                   AND event.delivery_attempt_id = attempt.delivery_attempt_id
                   AND event.event_type = 'CALLBACK_IGNORED'
                   AND event.failure_code =
                       'CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT'
              ) AS conflict_held_callbacks
         FROM conversation.delivery_attempts AS attempt
         JOIN conversation.messages AS message
           ON message.workspace_id = attempt.workspace_id
          AND message.message_id = attempt.message_id
         JOIN infra.jobs AS job
           ON job.workspace_id = attempt.workspace_id
          AND job.job_id = $3::uuid
        WHERE attempt.workspace_id = $1::uuid
          AND attempt.delivery_attempt_id = $2::uuid`,
      [workspaceA, CONFLICT_ATTEMPT_ID, CONFLICT_JOB_ID],
    );
    expect(state.rows[0]).toMatchObject({
      attempt_status: "RECONCILIATION_REQUIRED",
      message_status: "RECONCILIATION_REQUIRED",
      attempt_provider_message_id: CONFLICT_CALLBACK_PROVIDER_MESSAGE_ID,
      conflicting_provider_message_id: CONFLICT_RESPONSE_PROVIDER_MESSAGE_ID,
      message_provider_message_id: CONFLICT_CALLBACK_PROVIDER_MESSAGE_ID,
      provider_status: "read",
      provider_request_id: "RQphase12accepted",
      error_code: "CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT",
      job_status: "SUCCEEDED",
      job_delivery_status: "RECONCILIATION_REQUIRED",
      reconciliation_events: 1,
      reconciliation_outbox: 1,
      conflict_held_callbacks: 2,
    });
    expect(state.rows[0]?.provider_response_fingerprint).toMatch(
      /^[0-9a-f]{64}$/u,
    );
  });

  it("lets a signed callback win the provider-response race after suppression state changes", async () => {
    const result = await handleAndComplete(
      deliveryJob(RACE_JOB_ID, RACE_MESSAGE_ID),
    );

    expect(callbackError).toBeUndefined();
    expect(callbackResponse).toEqual({
      statusCode: 200,
      body: '<?xml version="1.0" encoding="UTF-8"?><Response></Response>',
    });
    expect(providerFetchCalls).toBe(5);
    expect(raceProviderCalls).toBe(1);
    expect(observedOutboundForm?.get("From")).toBe(BUSINESS_ADDRESS);
    expect(observedOutboundForm?.get("To")).toBe(CONTACT_ADDRESS);
    expect(observedOutboundForm?.get("Body")).toBe(
      "Phase 12 callback race fixture",
    );
    expect(observedOutboundForm?.get("StatusCallback")).toBe(
      `${WEBHOOK_BASE_URL}/webhooks/v1/twilio/sms/status/${RACE_ATTEMPT_ID}`,
    );
    expect(result).toMatchObject({
      messageId: RACE_MESSAGE_ID,
      deliveryStatus: "DELIVERED",
      attemptNumber: 1,
      replayed: false,
    });

    const state = await owner.query<{
      attempt_status: string;
      message_status: string;
      attempt_provider_message_id: string | null;
      message_provider_message_id: string | null;
      provider_status: string | null;
      provider_response_fingerprint: string | null;
      job_status: string;
      job_delivery_status: string | null;
      binding_status: string;
      address_status: string;
      consent_status: string;
    }>(
      `SELECT attempt.status AS attempt_status,
              message.delivery_status AS message_status,
              attempt.provider_message_id AS attempt_provider_message_id,
              message.provider_message_id AS message_provider_message_id,
              attempt.provider_status,
              attempt.provider_response_fingerprint,
              job.status AS job_status,
              job.result ->> 'deliveryStatus' AS job_delivery_status,
              binding.status AS binding_status,
              address.status AS address_status,
              address.consent_status
         FROM conversation.delivery_attempts AS attempt
         JOIN conversation.messages AS message
           ON message.workspace_id = attempt.workspace_id
          AND message.message_id = attempt.message_id
         JOIN conversation.channel_bindings AS binding
           ON binding.workspace_id = attempt.workspace_id
          AND binding.channel_binding_id = attempt.channel_binding_id
         JOIN conversation.contact_channel_addresses AS address
           ON address.workspace_id = binding.workspace_id
          AND address.channel_binding_id = binding.channel_binding_id
         JOIN infra.jobs AS job
           ON job.workspace_id = attempt.workspace_id
          AND job.job_id = $3::uuid
        WHERE attempt.workspace_id = $1::uuid
          AND attempt.delivery_attempt_id = $2::uuid`,
      [workspaceA, RACE_ATTEMPT_ID, RACE_JOB_ID],
    );
    expect(state.rows[0]).toEqual({
      attempt_status: "DELIVERED",
      message_status: "DELIVERED",
      attempt_provider_message_id: PROVIDER_MESSAGE_ID,
      message_provider_message_id: PROVIDER_MESSAGE_ID,
      provider_status: "delivered",
      provider_response_fingerprint: null,
      job_status: "SUCCEEDED",
      job_delivery_status: "DELIVERED",
      binding_status: "DISABLED",
      address_status: "BLOCKED",
      consent_status: "OPTED_OUT",
    });

    const timeline = await owner.query<{
      event_number: number;
      event_type: string;
      from_status: string | null;
      to_status: string;
    }>(
      `SELECT event_number, event_type, from_status, to_status
         FROM conversation.delivery_events
        WHERE workspace_id = $1::uuid
          AND delivery_attempt_id = $2::uuid
        ORDER BY event_number`,
      [workspaceA, RACE_ATTEMPT_ID],
    );
    expect(timeline.rows).toEqual([
      {
        event_number: 1,
        event_type: "ATTEMPT_CREATED",
        from_status: null,
        to_status: "PENDING",
      },
      {
        event_number: 2,
        event_type: "SEND_STARTED",
        from_status: "PENDING",
        to_status: "SENDING",
      },
      {
        event_number: 3,
        event_type: "DELIVERY_STATUS_APPLIED",
        from_status: "SENDING",
        to_status: "DELIVERED",
      },
    ]);

    const receipt = await owner.query<{
      provider_event_key: string;
      payload_fingerprint: string;
      processing_status: string;
      conversation_id: string | null;
      message_id: string | null;
    }>(
      `SELECT provider_event_key,
              payload_fingerprint,
              processing_status,
              conversation_id::text,
              message_id::text
         FROM conversation.provider_events
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid
          AND provider_message_id = $3`,
      [workspaceA, BINDING_ID, PROVIDER_MESSAGE_ID],
    );
    expect(receipt.rows).toHaveLength(1);
    expect(receipt.rows[0]).toMatchObject({
      provider_event_key: `${PROVIDER_MESSAGE_ID}:delivered:none:${RACE_ATTEMPT_ID}`,
      processing_status: "PROCESSED",
      conversation_id: RACE_CONVERSATION_ID,
      message_id: RACE_MESSAGE_ID,
    });
    expect(receipt.rows[0]?.payload_fingerprint).toMatch(/^[0-9a-f]{64}$/u);

    const inboundForm = {
      AccountSid: ACCOUNT_SID,
      MessageSid: `SM${"f".repeat(32)}`,
      From: CONTACT_ADDRESS,
      To: BUSINESS_ADDRESS,
      Body: "A disabled binding must not admit new inbound work.",
      NumMedia: "0",
    } satisfies TwilioForm;
    const inboundBody = new URLSearchParams(inboundForm).toString();
    const inboundResponse = await application.http.inject({
      method: "POST",
      url: TWILIO_SMS_INBOUND_PATH,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": createTwilioTestSignature({
          authToken: WEBHOOK_AUTH_TOKEN,
          canonicalUrl: `${WEBHOOK_BASE_URL}${TWILIO_SMS_INBOUND_PATH}`,
          form: inboundForm,
        }),
      },
      payload: inboundBody,
    });
    expect(inboundResponse.statusCode).toBe(403);
    expect(inboundResponse.json()).toMatchObject({
      error: { code: "CHANNEL_WEBHOOK_AUTHENTICATION_FAILED" },
    });
    const disabledIngressReceipt = await owner.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM conversation.provider_events
        WHERE workspace_id = $1::uuid
          AND provider_message_id = $2`,
      [workspaceA, inboundForm.MessageSid],
    );
    expect(disabledIngressReceipt.rows[0]?.count).toBe("0");
  });
});

function createTestDeliveryHandler(
  ids: IdGenerator,
  fetchImplementation: ChannelFetch,
): Phase12TwilioSmsDeliveryJobHandler {
  return new Phase12TwilioSmsDeliveryJobHandler(
    workerUnitOfWork,
    ids,
    new TwilioSmsTransport(
      {
        accountSid: ACCOUNT_SID,
        apiKeySid: API_KEY_SID,
        apiKeySecret: API_KEY_SECRET,
        webhookBaseUrl: WEBHOOK_BASE_URL,
        invocationTimeoutMs: 5_000,
        maxResponseBytes: 65_536,
      },
      fetchImplementation,
    ),
    {
      accountSid: ACCOUNT_SID,
      apiKeySid: API_KEY_SID,
      servicePrincipalId: SERVICE_PRINCIPAL_ID,
      maxOutboundAttempts: 3,
      jobMaxAttempts: 10,
      outboxMaxAttempts: 5,
    },
  );
}

async function setJobLease(
  jobIdentifier: string,
  duration: string,
): Promise<void> {
  await owner.query(
    `UPDATE infra.jobs
        SET lease_until = pg_catalog.clock_timestamp() + $3::interval
      WHERE workspace_id = $1::uuid
        AND job_id = $2::uuid`,
    [workspaceA, jobIdentifier, duration],
  );
}

async function readDeliveryMutationState(
  deliveryAttemptId: string,
  messageIdentifier: string,
): Promise<DeliveryMutationState> {
  const state = await owner.query<DeliveryMutationState>(
    `SELECT attempt.status AS attempt_status,
            message.delivery_status AS message_status,
            attempt.provider_message_id,
            attempt.provider_response_fingerprint,
            attempt.error_code,
            COALESCE((
              SELECT pg_catalog.array_agg(
                       event.event_type ORDER BY event.event_number
                     )
                FROM conversation.delivery_events AS event
               WHERE event.workspace_id = attempt.workspace_id
                 AND event.delivery_attempt_id = attempt.delivery_attempt_id
            ), ARRAY[]::text[]) AS event_types,
            (
              SELECT count(*)::integer
                FROM audit.audit_events AS audit
               WHERE audit.workspace_id = attempt.workspace_id
                 AND audit.target_id = message.message_id::text
            ) AS audit_count,
            (
              SELECT count(*)::integer
                FROM infra.outbox_events AS outbox
               WHERE outbox.workspace_id = attempt.workspace_id
                 AND outbox.aggregate_id = message.message_id::text
            ) AS outbox_count
       FROM conversation.delivery_attempts AS attempt
       JOIN conversation.messages AS message
         ON message.workspace_id = attempt.workspace_id
        AND message.message_id = attempt.message_id
      WHERE attempt.workspace_id = $1::uuid
        AND attempt.delivery_attempt_id = $2::uuid
        AND message.message_id = $3::uuid`,
    [workspaceA, deliveryAttemptId, messageIdentifier],
  );
  expect(state.rows).toHaveLength(1);
  return state.rows[0]!;
}

async function resetClaimGapDelivery(): Promise<void> {
  await owner.query("BEGIN");
  try {
    await owner.query(
      `DELETE FROM infra.outbox_events
        WHERE workspace_id = $1::uuid
          AND aggregate_id = ANY($2::text[])`,
      [workspaceA, [CLAIM_GAP_MESSAGE_ID, CLAIM_GAP_ATTEMPT_ID]],
    );
    await owner.query(
      `DELETE FROM audit.audit_events
        WHERE workspace_id = $1::uuid
          AND target_id = ANY($2::text[])`,
      [workspaceA, [CLAIM_GAP_MESSAGE_ID, CLAIM_GAP_ATTEMPT_ID]],
    );
    await owner.query(
      "ALTER TABLE conversation.delivery_events DISABLE TRIGGER delivery_events_reject_mutation",
    );
    await owner.query(
      `DELETE FROM conversation.delivery_events
        WHERE workspace_id = $1::uuid
          AND delivery_attempt_id = $2::uuid
          AND event_number > 1`,
      [workspaceA, CLAIM_GAP_ATTEMPT_ID],
    );
    await owner.query(
      "ALTER TABLE conversation.delivery_events ENABLE TRIGGER delivery_events_reject_mutation",
    );
    await owner.query(
      `UPDATE conversation.delivery_attempts
          SET status = 'PENDING',
              provider_message_id = NULL,
              conflicting_provider_message_id = NULL,
              provider_request_id = NULL,
              provider_status = NULL,
              error_code = NULL,
              retryable = false,
              provider_response_fingerprint = NULL,
              started_at = NULL,
              accepted_at = NULL,
              completed_at = NULL
        WHERE workspace_id = $1::uuid
          AND delivery_attempt_id = $2::uuid`,
      [workspaceA, CLAIM_GAP_ATTEMPT_ID],
    );
    await owner.query(
      `UPDATE conversation.messages
          SET delivery_status = 'PENDING',
              provider_message_id = NULL
        WHERE workspace_id = $1::uuid
          AND message_id = $2::uuid`,
      [workspaceA, CLAIM_GAP_MESSAGE_ID],
    );
    await owner.query(
      `UPDATE infra.jobs
          SET status = 'RUNNING',
              result = NULL,
              last_error = NULL,
              completed_at = NULL,
              lease_owner = $3,
              lease_until = pg_catalog.clock_timestamp() + interval '10 minutes',
              lease_version = 1,
              attempt_count = 3
        WHERE workspace_id = $1::uuid
          AND job_id = $2::uuid`,
      [workspaceA, CLAIM_GAP_JOB_ID, WORKER_ID],
    );
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
}

async function sendDeliveryStatusCallback(
  deliveryAttemptId: string,
  providerMessageId: string,
  providerStatus: "queued" | "delivered" | "read",
  toAddress: string | null = CONTACT_ADDRESS,
): Promise<LightMyRequestResponse> {
  const callbackUrl = `${WEBHOOK_BASE_URL}/webhooks/v1/twilio/sms/status/${deliveryAttemptId}`;
  const form: Record<string, string> = {
    AccountSid: ACCOUNT_SID,
    MessageSid: providerMessageId,
    From: BUSINESS_ADDRESS,
    MessageStatus: providerStatus,
  };
  if (toAddress !== null) form["To"] = toAddress;
  return await application.http.inject({
    method: "POST",
    url: new URL(callbackUrl).pathname,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": createTwilioTestSignature({
        authToken: WEBHOOK_AUTH_TOKEN,
        canonicalUrl: callbackUrl,
        form,
      }),
    },
    payload: new URLSearchParams(form).toString(),
  });
}

async function providerFetch(
  _input: string | URL,
  init?: RequestInit,
): Promise<Response> {
  providerFetchCalls += 1;
  if (typeof init?.body !== "string") {
    throw new TypeError("Expected a serialized provider form body");
  }
  observedOutboundForm = new URLSearchParams(init.body);
  const text = observedOutboundForm.get("Body");
  if (text === "Phase 12 claim gap fixture") {
    claimGapProviderCalls += 1;
    return acceptedProviderResponse(CLAIM_GAP_PROVIDER_MESSAGE_ID);
  }
  if (text === "Phase 12 retry counter fixture") {
    retryProviderCalls += 1;
    if (retryProviderCalls === 1) {
      return new Response(
        JSON.stringify({ code: 20429, message: "Too many requests" }),
        {
          status: 429,
          headers: {
            "content-type": "application/json",
            "twilio-request-id": "RQphase12retryrejected",
          },
        },
      );
    }
    return acceptedProviderResponse(RETRY_PROVIDER_MESSAGE_ID);
  }
  if (text === "Phase 12 provider identity conflict fixture") {
    conflictProviderCalls += 1;
    const statusCallback = observedOutboundForm.get("StatusCallback");
    if (statusCallback === null) throw new Error("Status callback was absent");
    const form = {
      AccountSid: ACCOUNT_SID,
      MessageSid: CONFLICT_CALLBACK_PROVIDER_MESSAGE_ID,
      From: BUSINESS_ADDRESS,
      To: CONTACT_ADDRESS,
      MessageStatus: "read",
    } satisfies TwilioForm;
    const callback = await application.http.inject({
      method: "POST",
      url: new URL(statusCallback).pathname,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": createTwilioTestSignature({
          authToken: WEBHOOK_AUTH_TOKEN,
          canonicalUrl: statusCallback,
          form,
        }),
      },
      payload: new URLSearchParams(form).toString(),
    });
    if (callback.statusCode !== 200) {
      throw new Error("Provider identity conflict callback failed");
    }
    return acceptedProviderResponse(CONFLICT_RESPONSE_PROVIDER_MESSAGE_ID);
  }
  raceProviderCalls += 1;
  const statusCallback = observedOutboundForm.get("StatusCallback");
  try {
    if (statusCallback === null) throw new Error("Status callback was absent");
    await owner.query(
      `UPDATE conversation.channel_bindings
          SET status = 'DISABLED'
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid`,
      [workspaceA, BINDING_ID],
    );
    await owner.query(
      `UPDATE conversation.contact_channel_addresses
          SET status = 'BLOCKED',
              consent_status = 'OPTED_OUT',
              consent_source = 'TEST_SUPPRESSION',
              consent_recorded_at = pg_catalog.clock_timestamp(),
              opted_out_at = pg_catalog.clock_timestamp()
        WHERE workspace_id = $1::uuid
          AND contact_channel_address_id = $2::uuid`,
      [workspaceA, ADDRESS_ID],
    );
    const form = {
      AccountSid: ACCOUNT_SID,
      MessageSid: PROVIDER_MESSAGE_ID,
      From: BUSINESS_ADDRESS,
      To: CONTACT_ADDRESS,
      MessageStatus: "delivered",
    } satisfies TwilioForm;
    const callback = await application.http.inject({
      method: "POST",
      url: new URL(statusCallback).pathname,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": createTwilioTestSignature({
          authToken: WEBHOOK_AUTH_TOKEN,
          canonicalUrl: statusCallback,
          form,
        }),
      },
      payload: new URLSearchParams(form).toString(),
    });
    callbackResponse = {
      statusCode: callback.statusCode,
      body: callback.body,
    };
  } catch (error) {
    callbackError = error;
  }
  return acceptedProviderResponse(PROVIDER_MESSAGE_ID);
}

function acceptedProviderResponse(providerMessageId: string): Response {
  return new Response(
    JSON.stringify({ sid: providerMessageId, status: "queued" }),
    {
      status: 201,
      headers: {
        "content-type": "application/json",
        "twilio-request-id": "RQphase12accepted",
      },
    },
  );
}

function deliveryJob(
  jobIdentifier: string,
  messageIdentifier: string,
  attemptCount = 1,
  leaseVersion = 1,
): ClaimedJob {
  return Object.freeze({
    workspaceId: workspaceId(workspaceA),
    jobId: jobId(jobIdentifier),
    queueName: DELIVERY_QUEUE_NAME,
    jobType: "conversation.sms.deliver",
    partitionKey: conversationForMessage(messageIdentifier),
    payloadVersion: 1,
    payload: Object.freeze({ messageId: messageIdentifier }),
    attemptCount,
    leaseOwner: WORKER_ID,
    leaseVersion,
    leaseUntil: new Date(Date.now() + 300_000),
  });
}

function conversationForMessage(messageIdentifier: string): string {
  switch (messageIdentifier) {
    case OVERSIZED_MESSAGE_ID:
      return OVERSIZED_CONVERSATION_ID;
    case CLAIM_GAP_MESSAGE_ID:
      return CLAIM_GAP_CONVERSATION_ID;
    case RETRY_MESSAGE_ID:
      return RETRY_CONVERSATION_ID;
    case FENCE_MESSAGE_ID:
      return FENCE_CONVERSATION_ID;
    case CONFLICT_MESSAGE_ID:
      return CONFLICT_CONVERSATION_ID;
    default:
      return RACE_CONVERSATION_ID;
  }
}

async function handleAndComplete(
  job: ClaimedJob,
): Promise<Readonly<Record<string, unknown>>> {
  const result = await deliveryHandler.handle(job, deliveryActor);
  const completed = await workerUnitOfWork.withActor(deliveryActor, (scope) =>
    workQueue.completeJob(scope, job, result),
  );
  expect(completed).toBe(true);
  return result;
}

async function waitForBlockedSendFence(blockingPid: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const blocked = await owner.query<{ blocked: boolean }>(
      `SELECT EXISTS (
                SELECT 1
                 FROM pg_catalog.pg_stat_activity AS activity
                 WHERE activity.application_name LIKE
                       'phase12-channel-integration-worker%'
                   AND $1::integer = ANY(
                     pg_catalog.pg_blocking_pids(activity.pid)
                   )
              ) AS blocked`,
      [blockingPid],
    );
    if (blocked.rows[0]?.blocked === true) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Worker did not block on the Phase 12 SMS send fence");
}

async function waitForBlockedInboundFence(blockingPid: number): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const blocked = await owner.query<{ blocked: boolean }>(
      `SELECT EXISTS (
                SELECT 1
                 FROM pg_catalog.pg_stat_activity AS activity
                 WHERE activity.application_name LIKE 'durbash-api%'
                   AND $1::integer = ANY(
                     pg_catalog.pg_blocking_pids(activity.pid)
                   )
              ) AS blocked`,
      [blockingPid],
    );
    if (blocked.rows[0]?.blocked === true) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("API did not block on a Phase 12 SMS inbound fence");
}

async function sendInbound(
  providerMessageId: string,
  body: string,
): Promise<LightMyRequestResponse> {
  const form = {
    AccountSid: ACCOUNT_SID,
    MessageSid: providerMessageId,
    From: CONTACT_ADDRESS,
    To: BUSINESS_ADDRESS,
    Body: body,
    NumMedia: "0",
  } satisfies TwilioForm;
  return await application.http.inject({
    method: "POST",
    url: TWILIO_SMS_INBOUND_PATH,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": createTwilioTestSignature({
        authToken: WEBHOOK_AUTH_TOKEN,
        canonicalUrl: `${WEBHOOK_BASE_URL}${TWILIO_SMS_INBOUND_PATH}`,
        form,
      }),
    },
    payload: new URLSearchParams(form).toString(),
  });
}

async function expectInboundPersistedWithoutRun(
  providerMessageId: string,
): Promise<void> {
  const persisted = await owner.query<{
    processing_status: string;
    conversation_id: string | null;
    message_id: string | null;
    message_direction: string | null;
    run_count: number;
  }>(
    `SELECT event.processing_status,
            event.conversation_id::text,
            event.message_id::text,
            message.direction AS message_direction,
            (
              SELECT count(*)::integer
                FROM agent_runtime.agent_runs AS run
               WHERE run.workspace_id = event.workspace_id
                 AND run.input_message_id = event.message_id
            ) AS run_count
       FROM conversation.provider_events AS event
       LEFT JOIN conversation.messages AS message
         ON message.workspace_id = event.workspace_id
        AND message.message_id = event.message_id
      WHERE event.workspace_id = $1::uuid
        AND event.channel_binding_id = $2::uuid
        AND event.event_kind = 'INBOUND_MESSAGE'
        AND event.provider_message_id = $3`,
    [workspaceA, BINDING_ID, providerMessageId],
  );
  expect(persisted.rows).toHaveLength(1);
  expect(persisted.rows[0]).toMatchObject({
    processing_status: "PROCESSED",
    conversation_id: INBOUND_CONVERSATION_ID,
    message_direction: "INBOUND",
    run_count: 0,
  });
  expect(persisted.rows[0]?.message_id).not.toBeNull();
}

async function inspectPendingCallbackProtectedState(
  deliveryAttemptId: string,
  messageId: string,
): Promise<PendingCallbackProtectedState> {
  const state = await owner.query<PendingCallbackProtectedState>(
    `SELECT attempt.status AS attempt_status,
            message.delivery_status AS message_status,
            attempt.provider_message_id AS attempt_provider_message_id,
            message.provider_message_id AS message_provider_message_id,
            attempt.conflicting_provider_message_id,
            attempt.provider_request_id,
            attempt.provider_status,
            attempt.provider_response_fingerprint,
            attempt.error_code,
            attempt.retryable,
            attempt.started_at,
            attempt.accepted_at,
            attempt.completed_at,
            attempt.updated_at
       FROM conversation.delivery_attempts AS attempt
       JOIN conversation.messages AS message
         ON message.workspace_id = attempt.workspace_id
        AND message.message_id = attempt.message_id
      WHERE attempt.workspace_id = $1::uuid
        AND attempt.delivery_attempt_id = $2::uuid
        AND message.message_id = $3::uuid`,
    [workspaceA, deliveryAttemptId, messageId],
  );
  expect(state.rows).toHaveLength(1);
  return state.rows[0]!;
}

async function installFixtures(): Promise<void> {
  await owner.query("BEGIN");
  try {
    await owner.query(
      `INSERT INTO iam.principals (
         principal_id, principal_type, identity_provider, external_subject,
         display_name, status, metadata
       ) VALUES (
         $1::uuid, 'SERVICE', 'development',
         'phase12-channel-integration-worker',
         'Phase 12 channel integration worker', 'ACTIVE',
         '{"fixture":"phase12-channel-integration"}'::jsonb
       )`,
      [SERVICE_PRINCIPAL_ID],
    );
    await owner.query(
      `INSERT INTO iam.workspace_memberships (
         workspace_id, principal_id, role, permissions,
         permissions_version, status
       ) VALUES (
         $1::uuid, $2::uuid, 'SERVICE',
         ARRAY['foundation:read', 'job:execute', 'outbox:dispatch']::text[],
         1, 'ACTIVE'
       )`,
      [workspaceA, SERVICE_PRINCIPAL_ID],
    );
    await owner.query(
      `INSERT INTO conversation.channel_bindings (
         workspace_id, channel_binding_id, provider_account_id,
         business_address, credential_reference, agent_id,
         service_principal_id, created_by_principal_id
       ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::uuid, $7::uuid, $8::uuid)`,
      [
        workspaceA,
        BINDING_ID,
        ACCOUNT_SID,
        BUSINESS_ADDRESS,
        API_KEY_SID,
        agentA,
        SERVICE_PRINCIPAL_ID,
        principalA,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.contact_channel_addresses (
         workspace_id, contact_channel_address_id, channel_binding_id,
         contact_id, address, consent_status, consent_source,
         consent_recorded_at, created_by_principal_id
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5,
         'OPTED_IN', 'TEST_FIXTURE', pg_catalog.clock_timestamp(), $6::uuid
       )`,
      [
        workspaceA,
        ADDRESS_ID,
        BINDING_ID,
        CONTACT_ID,
        CONTACT_ADDRESS,
        principalA,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.conversations (
         workspace_id, conversation_id, channel_code, channel_thread_key,
         channel_binding_id, contact_channel_address_id,
         contact_id, agent_id, version, last_message_sequence,
         created_by_principal_id
       ) VALUES
         ($1::uuid, $2::uuid, 'SMS', 'phase12-oversized-content',
          $4::uuid, $5::uuid, $6::uuid, $7::uuid, 2, 1, $8::uuid),
         ($1::uuid, $3::uuid, 'SMS', 'phase12-callback-race',
          $4::uuid, $5::uuid, $6::uuid, $7::uuid, 2, 1, $8::uuid)`,
      [
        workspaceA,
        OVERSIZED_CONVERSATION_ID,
        RACE_CONVERSATION_ID,
        BINDING_ID,
        ADDRESS_ID,
        CONTACT_ID,
        agentA,
        principalA,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.conversations (
         workspace_id, conversation_id, channel_code, channel_thread_key,
         channel_binding_id, contact_channel_address_id,
         contact_id, agent_id, version, last_message_sequence,
         created_by_principal_id
       ) VALUES (
         $1::uuid, $2::uuid, 'SMS', $3,
         $4::uuid, $5::uuid, $6::uuid, $7::uuid, 1, 0, $8::uuid
       )`,
      [
        workspaceA,
        INBOUND_CONVERSATION_ID,
        INBOUND_THREAD_KEY,
        BINDING_ID,
        ADDRESS_ID,
        CONTACT_ID,
        agentA,
        principalA,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.messages (
         workspace_id, message_id, conversation_id, sequence_number,
         direction, sender_type, sender_agent_id, body_text,
         content, delivery_status
       ) VALUES
         ($1::uuid, $2::uuid, $4::uuid, 1, 'OUTBOUND', 'AGENT', $6::uuid,
          $7, '{"format":"PLAIN_TEXT","channel":"SMS"}'::jsonb, 'PENDING'),
         ($1::uuid, $3::uuid, $5::uuid, 1, 'OUTBOUND', 'AGENT', $6::uuid,
          'Phase 12 callback race fixture',
          '{"format":"PLAIN_TEXT","channel":"SMS"}'::jsonb, 'PENDING')`,
      [
        workspaceA,
        OVERSIZED_MESSAGE_ID,
        RACE_MESSAGE_ID,
        OVERSIZED_CONVERSATION_ID,
        RACE_CONVERSATION_ID,
        agentA,
        OVERSIZED_TEXT,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.delivery_attempts (
         workspace_id, delivery_attempt_id, message_id, conversation_id,
         channel_binding_id, attempt_number, logical_idempotency_key
       ) VALUES
         ($1::uuid, $2::uuid, $4::uuid, $6::uuid, $8::uuid, 1,
          'phase12-oversized-attempt'),
         ($1::uuid, $3::uuid, $5::uuid, $7::uuid, $8::uuid, 1,
          'phase12-callback-race-attempt')`,
      [
        workspaceA,
        OVERSIZED_ATTEMPT_ID,
        RACE_ATTEMPT_ID,
        OVERSIZED_MESSAGE_ID,
        RACE_MESSAGE_ID,
        OVERSIZED_CONVERSATION_ID,
        RACE_CONVERSATION_ID,
        BINDING_ID,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.delivery_events (
         workspace_id, delivery_event_id, delivery_attempt_id,
         event_number, event_type, from_status, to_status
       ) VALUES
         ($1::uuid, $2::uuid, $4::uuid, 1,
          'ATTEMPT_CREATED', NULL, 'PENDING'),
         ($1::uuid, $3::uuid, $5::uuid, 1,
          'ATTEMPT_CREATED', NULL, 'PENDING')`,
      [
        workspaceA,
        OVERSIZED_CREATED_EVENT_ID,
        RACE_CREATED_EVENT_ID,
        OVERSIZED_ATTEMPT_ID,
        RACE_ATTEMPT_ID,
      ],
    );
    await owner.query(
      `INSERT INTO infra.jobs (
         workspace_id, job_id, queue_name, partition_key, job_type,
         payload_version, payload, dedupe_key, status,
         attempt_count, max_attempts, timeout_seconds,
         leased_at, lease_owner, lease_until, lease_version
       ) VALUES
         ($1::uuid, $2::uuid, $9, $4,
          'conversation.sms.deliver', 1, $6::jsonb,
          'phase12-oversized-job', 'RUNNING', 1, 3, 30,
          pg_catalog.clock_timestamp(), $8,
          pg_catalog.clock_timestamp() + interval '10 minutes', 1),
         ($1::uuid, $3::uuid, $9, $5,
          'conversation.sms.deliver', 1, $7::jsonb,
          'phase12-callback-race-job', 'RUNNING', 1, 3, 30,
          pg_catalog.clock_timestamp(), $8,
          pg_catalog.clock_timestamp() + interval '10 minutes', 1)`,
      [
        workspaceA,
        OVERSIZED_JOB_ID,
        RACE_JOB_ID,
        OVERSIZED_CONVERSATION_ID,
        RACE_CONVERSATION_ID,
        JSON.stringify({ messageId: OVERSIZED_MESSAGE_ID }),
        JSON.stringify({ messageId: RACE_MESSAGE_ID }),
        WORKER_ID,
        DELIVERY_QUEUE_NAME,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.conversations (
         workspace_id, conversation_id, channel_code, channel_thread_key,
         channel_binding_id, contact_channel_address_id,
         contact_id, agent_id, version, last_message_sequence,
         created_by_principal_id
       ) VALUES
         ($1::uuid, $2::uuid, 'SMS', 'phase12-claim-gap',
          $4::uuid, $5::uuid, $6::uuid, $7::uuid, 2, 1, $8::uuid),
         ($1::uuid, $3::uuid, 'SMS', 'phase12-retry-counter',
          $4::uuid, $5::uuid, $6::uuid, $7::uuid, 2, 1, $8::uuid)`,
      [
        workspaceA,
        CLAIM_GAP_CONVERSATION_ID,
        RETRY_CONVERSATION_ID,
        BINDING_ID,
        ADDRESS_ID,
        CONTACT_ID,
        agentA,
        principalA,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.messages (
         workspace_id, message_id, conversation_id, sequence_number,
         direction, sender_type, sender_agent_id, body_text,
         content, delivery_status
       ) VALUES
         ($1::uuid, $2::uuid, $4::uuid, 1, 'OUTBOUND', 'AGENT', $6::uuid,
          'Phase 12 claim gap fixture',
          '{"format":"PLAIN_TEXT","channel":"SMS"}'::jsonb, 'PENDING'),
         ($1::uuid, $3::uuid, $5::uuid, 1, 'OUTBOUND', 'AGENT', $6::uuid,
          'Phase 12 retry counter fixture',
          '{"format":"PLAIN_TEXT","channel":"SMS"}'::jsonb, 'PENDING')`,
      [
        workspaceA,
        CLAIM_GAP_MESSAGE_ID,
        RETRY_MESSAGE_ID,
        CLAIM_GAP_CONVERSATION_ID,
        RETRY_CONVERSATION_ID,
        agentA,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.delivery_attempts (
         workspace_id, delivery_attempt_id, message_id, conversation_id,
         channel_binding_id, attempt_number, logical_idempotency_key
       ) VALUES
         ($1::uuid, $2::uuid, $4::uuid, $6::uuid, $8::uuid, 1,
          'phase12-claim-gap-attempt'),
         ($1::uuid, $3::uuid, $5::uuid, $7::uuid, $8::uuid, 1,
          'phase12-retry-counter-attempt')`,
      [
        workspaceA,
        CLAIM_GAP_ATTEMPT_ID,
        RETRY_ATTEMPT_ID,
        CLAIM_GAP_MESSAGE_ID,
        RETRY_MESSAGE_ID,
        CLAIM_GAP_CONVERSATION_ID,
        RETRY_CONVERSATION_ID,
        BINDING_ID,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.delivery_events (
         workspace_id, delivery_event_id, delivery_attempt_id,
         event_number, event_type, from_status, to_status
       ) VALUES
         ($1::uuid, $2::uuid, $4::uuid, 1,
          'ATTEMPT_CREATED', NULL, 'PENDING'),
         ($1::uuid, $3::uuid, $5::uuid, 1,
          'ATTEMPT_CREATED', NULL, 'PENDING')`,
      [
        workspaceA,
        CLAIM_GAP_CREATED_EVENT_ID,
        RETRY_CREATED_EVENT_ID,
        CLAIM_GAP_ATTEMPT_ID,
        RETRY_ATTEMPT_ID,
      ],
    );
    await owner.query(
      `INSERT INTO infra.jobs (
         workspace_id, job_id, queue_name, partition_key, job_type,
         payload_version, payload, dedupe_key, status,
         attempt_count, max_attempts, timeout_seconds,
         leased_at, lease_owner, lease_until, lease_version
       ) VALUES
         ($1::uuid, $2::uuid, $9, $4,
          'conversation.sms.deliver', 1, $6::jsonb,
          'phase12-claim-gap-job', 'RUNNING', 3, 10, 30,
          pg_catalog.clock_timestamp(), $8,
          pg_catalog.clock_timestamp() + interval '10 minutes', 1),
         ($1::uuid, $3::uuid, $9, $5,
          'conversation.sms.deliver', 1, $7::jsonb,
          'phase12-retry-counter-job', 'RUNNING', 4, 10, 30,
          pg_catalog.clock_timestamp(), $8,
          pg_catalog.clock_timestamp() + interval '10 minutes', 1)`,
      [
        workspaceA,
        CLAIM_GAP_JOB_ID,
        RETRY_JOB_ID,
        CLAIM_GAP_CONVERSATION_ID,
        RETRY_CONVERSATION_ID,
        JSON.stringify({ messageId: CLAIM_GAP_MESSAGE_ID }),
        JSON.stringify({ messageId: RETRY_MESSAGE_ID }),
        WORKER_ID,
        DELIVERY_QUEUE_NAME,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.conversations (
         workspace_id, conversation_id, channel_code, channel_thread_key,
         channel_binding_id, contact_channel_address_id,
         contact_id, agent_id, version, last_message_sequence,
         created_by_principal_id
       ) VALUES
         ($1::uuid, $2::uuid, 'SMS', 'phase12-send-fence',
          $4::uuid, $5::uuid, $6::uuid, $7::uuid, 2, 1, $8::uuid),
         ($1::uuid, $3::uuid, 'SMS', 'phase12-provider-id-conflict',
          $4::uuid, $5::uuid, $6::uuid, $7::uuid, 2, 1, $8::uuid)`,
      [
        workspaceA,
        FENCE_CONVERSATION_ID,
        CONFLICT_CONVERSATION_ID,
        BINDING_ID,
        ADDRESS_ID,
        CONTACT_ID,
        agentA,
        principalA,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.messages (
         workspace_id, message_id, conversation_id, sequence_number,
         direction, sender_type, sender_agent_id, body_text,
         content, delivery_status
       ) VALUES
         ($1::uuid, $2::uuid, $4::uuid, 1, 'OUTBOUND', 'AGENT', $6::uuid,
          'Phase 12 send fence fixture',
          '{"format":"PLAIN_TEXT","channel":"SMS"}'::jsonb, 'PENDING'),
         ($1::uuid, $3::uuid, $5::uuid, 1, 'OUTBOUND', 'AGENT', $6::uuid,
          'Phase 12 provider identity conflict fixture',
          '{"format":"PLAIN_TEXT","channel":"SMS"}'::jsonb, 'PENDING')`,
      [
        workspaceA,
        FENCE_MESSAGE_ID,
        CONFLICT_MESSAGE_ID,
        FENCE_CONVERSATION_ID,
        CONFLICT_CONVERSATION_ID,
        agentA,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.delivery_attempts (
         workspace_id, delivery_attempt_id, message_id, conversation_id,
         channel_binding_id, attempt_number, logical_idempotency_key
       ) VALUES
         ($1::uuid, $2::uuid, $4::uuid, $6::uuid, $8::uuid, 1,
          'phase12-send-fence-attempt'),
         ($1::uuid, $3::uuid, $5::uuid, $7::uuid, $8::uuid, 1,
          'phase12-provider-id-conflict-attempt')`,
      [
        workspaceA,
        FENCE_ATTEMPT_ID,
        CONFLICT_ATTEMPT_ID,
        FENCE_MESSAGE_ID,
        CONFLICT_MESSAGE_ID,
        FENCE_CONVERSATION_ID,
        CONFLICT_CONVERSATION_ID,
        BINDING_ID,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.delivery_events (
         workspace_id, delivery_event_id, delivery_attempt_id,
         event_number, event_type, from_status, to_status
       ) VALUES
         ($1::uuid, $2::uuid, $4::uuid, 1,
          'ATTEMPT_CREATED', NULL, 'PENDING'),
         ($1::uuid, $3::uuid, $5::uuid, 1,
          'ATTEMPT_CREATED', NULL, 'PENDING')`,
      [
        workspaceA,
        FENCE_CREATED_EVENT_ID,
        CONFLICT_CREATED_EVENT_ID,
        FENCE_ATTEMPT_ID,
        CONFLICT_ATTEMPT_ID,
      ],
    );
    await owner.query(
      `INSERT INTO infra.jobs (
         workspace_id, job_id, queue_name, partition_key, job_type,
         payload_version, payload, dedupe_key, status,
         attempt_count, max_attempts, timeout_seconds,
         leased_at, lease_owner, lease_until, lease_version
       ) VALUES
         ($1::uuid, $2::uuid, $9, $4,
          'conversation.sms.deliver', 1, $6::jsonb,
          'phase12-send-fence-job', 'RUNNING', 1, 10, 30,
          pg_catalog.clock_timestamp(), $8,
          pg_catalog.clock_timestamp() + interval '10 minutes', 1),
         ($1::uuid, $3::uuid, $9, $5,
          'conversation.sms.deliver', 1, $7::jsonb,
          'phase12-provider-id-conflict-job', 'RUNNING', 1, 10, 30,
          pg_catalog.clock_timestamp(), $8,
          pg_catalog.clock_timestamp() + interval '10 minutes', 1)`,
      [
        workspaceA,
        FENCE_JOB_ID,
        CONFLICT_JOB_ID,
        FENCE_CONVERSATION_ID,
        CONFLICT_CONVERSATION_ID,
        JSON.stringify({ messageId: FENCE_MESSAGE_ID }),
        JSON.stringify({ messageId: CONFLICT_MESSAGE_ID }),
        WORKER_ID,
        DELIVERY_QUEUE_NAME,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.conversations (
         workspace_id, conversation_id, channel_code, channel_thread_key,
         channel_binding_id, contact_channel_address_id,
         contact_id, agent_id, version, last_message_sequence,
         created_by_principal_id
       ) VALUES (
         $1::uuid, $2::uuid, 'SMS', 'phase12-optional-callback-to',
         $3::uuid, $4::uuid, $5::uuid, $6::uuid, 2, 1, $7::uuid
       )`,
      [
        workspaceA,
        OPTIONAL_TO_CONVERSATION_ID,
        BINDING_ID,
        ADDRESS_ID,
        CONTACT_ID,
        agentA,
        principalA,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.messages (
         workspace_id, message_id, conversation_id, sequence_number,
         direction, sender_type, sender_agent_id, body_text,
         content, delivery_status
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 1, 'OUTBOUND', 'AGENT', $4::uuid,
         'Phase 12 optional callback destination fixture',
         '{"format":"PLAIN_TEXT","channel":"SMS"}'::jsonb, 'SENDING'
       )`,
      [workspaceA, OPTIONAL_TO_MESSAGE_ID, OPTIONAL_TO_CONVERSATION_ID, agentA],
    );
    await owner.query(
      `INSERT INTO conversation.delivery_attempts (
         workspace_id, delivery_attempt_id, message_id, conversation_id,
         channel_binding_id, attempt_number, logical_idempotency_key,
         status, started_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 1,
         'phase12-optional-callback-to-attempt', 'SENDING',
         pg_catalog.clock_timestamp()
       )`,
      [
        workspaceA,
        OPTIONAL_TO_ATTEMPT_ID,
        OPTIONAL_TO_MESSAGE_ID,
        OPTIONAL_TO_CONVERSATION_ID,
        BINDING_ID,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.delivery_events (
         workspace_id, delivery_event_id, delivery_attempt_id,
         event_number, event_type, from_status, to_status
       ) VALUES
         ($1::uuid, $2::uuid, $4::uuid, 1,
          'ATTEMPT_CREATED', NULL, 'PENDING'),
         ($1::uuid, $3::uuid, $4::uuid, 2,
          'SEND_STARTED', 'PENDING', 'SENDING')`,
      [
        workspaceA,
        OPTIONAL_TO_CREATED_EVENT_ID,
        OPTIONAL_TO_STARTED_EVENT_ID,
        OPTIONAL_TO_ATTEMPT_ID,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.conversations (
         workspace_id, conversation_id, channel_code, channel_thread_key,
         channel_binding_id, contact_channel_address_id,
         contact_id, agent_id, version, last_message_sequence,
         created_by_principal_id
       ) VALUES
         ($1::uuid, $2::uuid, 'SMS', 'phase12-pending-matching-identity',
          $4::uuid, $5::uuid, $6::uuid, $7::uuid, 2, 1, $8::uuid),
         ($1::uuid, $3::uuid, 'SMS', 'phase12-pending-conflicting-identity',
          $4::uuid, $5::uuid, $6::uuid, $7::uuid, 2, 1, $8::uuid)`,
      [
        workspaceA,
        PENDING_MATCH_CONVERSATION_ID,
        PENDING_CONFLICT_CONVERSATION_ID,
        BINDING_ID,
        ADDRESS_ID,
        CONTACT_ID,
        agentA,
        principalA,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.messages (
         workspace_id, message_id, conversation_id, sequence_number,
         direction, sender_type, sender_agent_id, body_text,
         content, delivery_status, provider_message_id
       ) VALUES
         ($1::uuid, $2::uuid, $4::uuid, 1, 'OUTBOUND', 'AGENT', $6::uuid,
          'Phase 12 pending matching identity fixture',
          '{"format":"PLAIN_TEXT","channel":"SMS"}'::jsonb, 'PENDING', $7),
         ($1::uuid, $3::uuid, $5::uuid, 1, 'OUTBOUND', 'AGENT', $6::uuid,
          'Phase 12 pending conflicting identity fixture',
          '{"format":"PLAIN_TEXT","channel":"SMS"}'::jsonb, 'PENDING', $8)`,
      [
        workspaceA,
        PENDING_MATCH_MESSAGE_ID,
        PENDING_CONFLICT_MESSAGE_ID,
        PENDING_MATCH_CONVERSATION_ID,
        PENDING_CONFLICT_CONVERSATION_ID,
        agentA,
        PENDING_MATCH_PROVIDER_MESSAGE_ID,
        PENDING_CONFLICT_PROVIDER_MESSAGE_ID,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.delivery_attempts (
         workspace_id, delivery_attempt_id, message_id, conversation_id,
         channel_binding_id, attempt_number, logical_idempotency_key,
         provider_message_id, provider_response_fingerprint
       ) VALUES
         ($1::uuid, $2::uuid, $4::uuid, $6::uuid, $8::uuid, 1,
          'phase12-pending-matching-identity-attempt', $9, $11),
         ($1::uuid, $3::uuid, $5::uuid, $7::uuid, $8::uuid, 1,
          'phase12-pending-conflicting-identity-attempt', $10, $12)`,
      [
        workspaceA,
        PENDING_MATCH_ATTEMPT_ID,
        PENDING_CONFLICT_ATTEMPT_ID,
        PENDING_MATCH_MESSAGE_ID,
        PENDING_CONFLICT_MESSAGE_ID,
        PENDING_MATCH_CONVERSATION_ID,
        PENDING_CONFLICT_CONVERSATION_ID,
        BINDING_ID,
        PENDING_MATCH_PROVIDER_MESSAGE_ID,
        PENDING_CONFLICT_PROVIDER_MESSAGE_ID,
        PENDING_MATCH_RESPONSE_FINGERPRINT,
        PENDING_CONFLICT_RESPONSE_FINGERPRINT,
      ],
    );
    await owner.query(
      `INSERT INTO conversation.delivery_events (
         workspace_id, delivery_event_id, delivery_attempt_id,
         event_number, event_type, from_status, to_status
       ) VALUES
         ($1::uuid, $2::uuid, $4::uuid, 1,
          'ATTEMPT_CREATED', NULL, 'PENDING'),
         ($1::uuid, $3::uuid, $5::uuid, 1,
          'ATTEMPT_CREATED', NULL, 'PENDING')`,
      [
        workspaceA,
        PENDING_MATCH_CREATED_EVENT_ID,
        PENDING_CONFLICT_CREATED_EVENT_ID,
        PENDING_MATCH_ATTEMPT_ID,
        PENDING_CONFLICT_ATTEMPT_ID,
      ],
    );
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
}

async function cleanupFixtures(): Promise<void> {
  await owner.query("BEGIN");
  try {
    const unexpected = await owner.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM conversation.conversations
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid
          AND conversation_id <> ALL($3::uuid[])`,
      [
        workspaceA,
        BINDING_ID,
        [
          OVERSIZED_CONVERSATION_ID,
          RACE_CONVERSATION_ID,
          CLAIM_GAP_CONVERSATION_ID,
          RETRY_CONVERSATION_ID,
          FENCE_CONVERSATION_ID,
          CONFLICT_CONVERSATION_ID,
          INBOUND_CONVERSATION_ID,
          OPTIONAL_TO_CONVERSATION_ID,
          PENDING_MATCH_CONVERSATION_ID,
          PENDING_CONFLICT_CONVERSATION_ID,
        ],
      ],
    );
    if (unexpected.rows[0]?.count !== "0") {
      throw new Error("Phase 12 integration cleanup ownership check failed");
    }

    const inboundMessages = await owner.query<{ message_id: string }>(
      `SELECT message_id::text
         FROM conversation.messages
        WHERE workspace_id = $1::uuid
          AND conversation_id = $2::uuid
          AND provider_message_id = ANY($3::text[])`,
      [
        workspaceA,
        INBOUND_CONVERSATION_ID,
        [
          INBOUND_PERMISSION_PROVIDER_MESSAGE_ID,
          INBOUND_CONSENT_PROVIDER_MESSAGE_ID,
        ],
      ],
    );
    const messageIds = [
      OVERSIZED_MESSAGE_ID,
      RACE_MESSAGE_ID,
      CLAIM_GAP_MESSAGE_ID,
      RETRY_MESSAGE_ID,
      FENCE_MESSAGE_ID,
      CONFLICT_MESSAGE_ID,
      OPTIONAL_TO_MESSAGE_ID,
      PENDING_MATCH_MESSAGE_ID,
      PENDING_CONFLICT_MESSAGE_ID,
      ...inboundMessages.rows.map((row) => row.message_id),
    ];
    const attemptRows = await owner.query<{ delivery_attempt_id: string }>(
      `SELECT delivery_attempt_id::text
         FROM conversation.delivery_attempts
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid
          AND message_id = ANY($3::uuid[])`,
      [workspaceA, BINDING_ID, messageIds],
    );
    const attemptIds = attemptRows.rows.map((row) => row.delivery_attempt_id);
    const runs = await owner.query<{ agent_run_id: string }>(
      `SELECT agent_run_id::text
         FROM agent_runtime.agent_runs
        WHERE workspace_id = $1::uuid
          AND input_message_id = ANY($2::uuid[])`,
      [workspaceA, messageIds],
    );
    const runIds = runs.rows.map((row) => row.agent_run_id);
    const outbox = await owner.query<{ event_id: string }>(
      `SELECT event_id::text
         FROM infra.outbox_events
        WHERE workspace_id = $1::uuid
          AND (
            payload ->> 'channelBindingId' = $2
            OR payload ->> 'messageId' = ANY($3::text[])
            OR payload ->> 'deliveryAttemptId' = ANY($4::text[])
          )`,
      [workspaceA, BINDING_ID, messageIds, attemptIds],
    );
    const outboxIds = outbox.rows.map((row) => row.event_id);
    await owner.query(
      `DELETE FROM infra.inbox_receipts
        WHERE workspace_id = $1::uuid
          AND message_id = ANY($2::text[])`,
      [workspaceA, outboxIds],
    );
    await owner.query(
      `DELETE FROM infra.outbox_events
        WHERE workspace_id = $1::uuid
          AND event_id = ANY($2::uuid[])`,
      [workspaceA, outboxIds],
    );
    await owner.query(
      `DELETE FROM audit.audit_events
        WHERE workspace_id = $1::uuid
          AND (
            after_state ->> 'channelBindingId' = $2
            OR target_id = ANY($3::text[])
          )`,
      [workspaceA, BINDING_ID, [...messageIds, ...attemptIds]],
    );
    await owner.query(
      `DELETE FROM infra.jobs
        WHERE workspace_id = $1::uuid
          AND (
            job_id = ANY($2::uuid[])
            OR (
              queue_name = 'agent-turns'
              AND job_type = 'conversation.turn.execute'
              AND payload ->> 'agentRunId' = ANY($3::text[])
            )
          )`,
      [
        workspaceA,
        [
          OVERSIZED_JOB_ID,
          RACE_JOB_ID,
          CLAIM_GAP_JOB_ID,
          RETRY_JOB_ID,
          FENCE_JOB_ID,
          CONFLICT_JOB_ID,
        ],
        runIds,
      ],
    );
    await owner.query(
      `DELETE FROM agent_runtime.agent_run_events
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [workspaceA, runIds],
    );
    await owner.query(
      `DELETE FROM agent_runtime.agent_runs
        WHERE workspace_id = $1::uuid
          AND agent_run_id = ANY($2::uuid[])`,
      [workspaceA, runIds],
    );

    // delivery_events is append-only even for the owner. Test cleanup uses a
    // narrow, transactional trigger suspension after verifying ownership; a
    // failure rolls the DDL back and cannot leave the guard disabled.
    await owner.query(
      "ALTER TABLE conversation.delivery_events DISABLE TRIGGER delivery_events_reject_mutation",
    );
    await owner.query(
      `DELETE FROM conversation.delivery_events
        WHERE workspace_id = $1::uuid
          AND delivery_attempt_id = ANY($2::uuid[])`,
      [workspaceA, attemptIds],
    );
    await owner.query(
      "ALTER TABLE conversation.delivery_events ENABLE TRIGGER delivery_events_reject_mutation",
    );
    await owner.query(
      `DELETE FROM conversation.provider_events
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid`,
      [workspaceA, BINDING_ID],
    );
    await owner.query(
      `DELETE FROM conversation.delivery_attempts
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid
          AND message_id = ANY($3::uuid[])`,
      [workspaceA, BINDING_ID, messageIds],
    );
    await owner.query(
      `DELETE FROM conversation.messages
        WHERE workspace_id = $1::uuid
          AND message_id = ANY($2::uuid[])`,
      [workspaceA, messageIds],
    );
    await owner.query(
      `DELETE FROM conversation.conversations
        WHERE workspace_id = $1::uuid
          AND conversation_id = ANY($2::uuid[])`,
      [
        workspaceA,
        [
          OVERSIZED_CONVERSATION_ID,
          RACE_CONVERSATION_ID,
          CLAIM_GAP_CONVERSATION_ID,
          RETRY_CONVERSATION_ID,
          FENCE_CONVERSATION_ID,
          CONFLICT_CONVERSATION_ID,
          INBOUND_CONVERSATION_ID,
          OPTIONAL_TO_CONVERSATION_ID,
          PENDING_MATCH_CONVERSATION_ID,
          PENDING_CONFLICT_CONVERSATION_ID,
        ],
      ],
    );
    await owner.query(
      `DELETE FROM conversation.contact_channel_addresses
        WHERE workspace_id = $1::uuid
          AND contact_channel_address_id = $2::uuid`,
      [workspaceA, ADDRESS_ID],
    );
    await owner.query(
      `DELETE FROM conversation.channel_bindings
        WHERE workspace_id = $1::uuid
          AND channel_binding_id = $2::uuid`,
      [workspaceA, BINDING_ID],
    );
    await owner.query(
      `DELETE FROM iam.workspace_memberships
        WHERE workspace_id = $1::uuid
          AND principal_id = $2::uuid`,
      [workspaceA, SERVICE_PRINCIPAL_ID],
    );
    await owner.query(
      `DELETE FROM iam.principals
        WHERE principal_id = $1::uuid
          AND identity_provider = 'development'
          AND external_subject = 'phase12-channel-integration-worker'`,
      [SERVICE_PRINCIPAL_ID],
    );
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
}
