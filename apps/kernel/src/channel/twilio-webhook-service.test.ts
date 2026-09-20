import { describe, expect, it, vi } from "vitest";

import { isApplicationFailure, requestId, traceId } from "@durbash/shared";

import {
  createTwilioTestSignature,
  parseTwilioForm,
  TWILIO_SMS_INBOUND_PATH,
  TWILIO_SMS_STATUS_PATH,
} from "./twilio-sms.js";
import {
  SignedTwilioWebhookService,
  type TwilioWebhookPersistence,
} from "./twilio-webhook-service.js";

const ACCOUNT_SID = `AC${"1".repeat(32)}`;
const MESSAGE_SID = `SM${"2".repeat(32)}`;
const DELIVERY_ATTEMPT_ID = "00000000-0000-7000-8000-000000000003";
const AUTH_TOKEN = "webhook-auth-token-for-tests";
const BASE_URL = "https://channels.example.test";
const context = {
  requestId: requestId("00000000-0000-7000-8000-000000000001"),
  traceId: traceId("00000000-0000-7000-8000-000000000002"),
};

function createPersistence() {
  const persistInbound = vi.fn<TwilioWebhookPersistence["persistInbound"]>(
    async () => ({
      replayed: false,
      outcome: "PROCESSED" as const,
    }),
  );
  const persistDeliveryStatus = vi.fn<
    TwilioWebhookPersistence["persistDeliveryStatus"]
  >(async () => ({
    replayed: false,
    outcome: "PROCESSED" as const,
  }));
  return {
    persistence: {
      persistInbound,
      persistDeliveryStatus,
    } satisfies TwilioWebhookPersistence,
    persistInbound,
    persistDeliveryStatus,
  };
}

function signedRequest(rawBody: string, path: string) {
  return {
    ...context,
    rawBody,
    signature: createTwilioTestSignature({
      authToken: AUTH_TOKEN,
      canonicalUrl: `${BASE_URL}${path}`,
      form: parseTwilioForm(rawBody),
    }),
  };
}

describe("SignedTwilioWebhookService", () => {
  it("verifies the configured inbound URL and forwards only normalized data", async () => {
    const { persistence, persistInbound } = createPersistence();
    const service = new SignedTwilioWebhookService(
      {
        accountSid: ACCOUNT_SID,
        webhookAuthToken: AUTH_TOKEN,
        webhookBaseUrl: BASE_URL,
      },
      persistence,
    );
    const rawBody = new URLSearchParams({
      AccountSid: ACCOUNT_SID,
      MessageSid: MESSAGE_SID,
      From: "+15555550100",
      To: "+15555550101",
      Body: "Please send the brochure.",
      NumMedia: "0",
      FutureField: "included-in-signature",
    }).toString();

    await expect(
      service.receiveInbound(signedRequest(rawBody, TWILIO_SMS_INBOUND_PATH)),
    ).resolves.toEqual({ outcome: "PROCESSED", replayed: false });
    expect(persistInbound).toHaveBeenCalledOnce();
    const [forwarded, forwardedContext] = persistInbound.mock.calls[0]!;
    expect(forwarded).toMatchObject({
      provider: "TWILIO",
      eventKind: "INBOUND_MESSAGE",
      providerAccountId: ACCOUNT_SID,
      providerMessageId: MESSAGE_SID,
      fromAddress: "+15555550100",
      toAddress: "+15555550101",
      text: "Please send the brochure.",
    });
    expect(forwarded.payloadFingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(forwardedContext).toEqual(context);
  });

  it("rejects a missing or invalid signature before persistence with 403 semantics", async () => {
    const { persistence, persistInbound } = createPersistence();
    const service = new SignedTwilioWebhookService(
      {
        accountSid: ACCOUNT_SID,
        webhookAuthToken: AUTH_TOKEN,
        webhookBaseUrl: BASE_URL,
      },
      persistence,
    );
    const rawBody = new URLSearchParams({
      AccountSid: ACCOUNT_SID,
      MessageSid: MESSAGE_SID,
      From: "+15555550100",
      To: "+15555550101",
      Body: "hello",
    }).toString();

    const error = await service
      .receiveInbound({ ...context, rawBody, signature: "invalid" })
      .catch((failure: unknown) => failure);

    expect(isApplicationFailure(error)).toBe(true);
    expect(error).toMatchObject({
      code: "CHANNEL_WEBHOOK_AUTHENTICATION_FAILED",
      category: "AUTHORIZATION",
      retryable: false,
    });
    expect(persistInbound).not.toHaveBeenCalled();
  });

  it("rejects a signed but differently configured account before resolution", async () => {
    const { persistence, persistInbound } = createPersistence();
    const service = new SignedTwilioWebhookService(
      {
        accountSid: ACCOUNT_SID,
        webhookAuthToken: AUTH_TOKEN,
        webhookBaseUrl: BASE_URL,
      },
      persistence,
    );
    const rawBody = new URLSearchParams({
      AccountSid: `AC${"9".repeat(32)}`,
      MessageSid: MESSAGE_SID,
      From: "+15555550100",
      To: "+15555550101",
      Body: "hello",
    }).toString();

    await expect(
      service.receiveInbound(signedRequest(rawBody, TWILIO_SMS_INBOUND_PATH)),
    ).rejects.toMatchObject({
      code: "CHANNEL_WEBHOOK_AUTHENTICATION_FAILED",
      category: "AUTHORIZATION",
    });
    expect(persistInbound).not.toHaveBeenCalled();
  });

  it("uses the distinct canonical status callback URL", async () => {
    const { persistence, persistDeliveryStatus } = createPersistence();
    const service = new SignedTwilioWebhookService(
      {
        accountSid: ACCOUNT_SID,
        webhookAuthToken: AUTH_TOKEN,
        webhookBaseUrl: BASE_URL,
      },
      persistence,
    );
    const rawBody = new URLSearchParams({
      AccountSid: ACCOUNT_SID,
      MessageSid: MESSAGE_SID,
      From: "+15555550101",
      MessageStatus: "delivered",
    }).toString();

    await expect(
      service.receiveDeliveryStatus({
        ...signedRequest(
          rawBody,
          `${TWILIO_SMS_STATUS_PATH}/${DELIVERY_ATTEMPT_ID}`,
        ),
        deliveryAttemptId: DELIVERY_ATTEMPT_ID,
      }),
    ).resolves.toEqual({ outcome: "PROCESSED", replayed: false });
    expect(persistDeliveryStatus).toHaveBeenCalledOnce();
    const [attemptId, forwarded, forwardedContext] =
      persistDeliveryStatus.mock.calls[0]!;
    expect(attemptId).toBe(DELIVERY_ATTEMPT_ID);
    expect(forwarded).toMatchObject({
      eventKind: "DELIVERY_STATUS",
      providerStatus: "delivered",
      providerMessageId: MESSAGE_SID,
      toAddress: null,
    });
    expect(forwarded.providerEventKey).not.toContain(DELIVERY_ATTEMPT_ID);
    expect(forwarded.payloadFingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(forwardedContext).toEqual(context);
  });

  it("snapshots accessor-backed configuration before any request", async () => {
    const { persistence } = createPersistence();
    let accountReads = 0;
    let tokenReads = 0;
    let baseReads = 0;
    const service = new SignedTwilioWebhookService(
      {
        get accountSid() {
          accountReads += 1;
          return accountReads === 1 ? ACCOUNT_SID : `AC${"9".repeat(32)}`;
        },
        get webhookAuthToken() {
          tokenReads += 1;
          return tokenReads === 1 ? AUTH_TOKEN : "wrong-auth-token-value";
        },
        get webhookBaseUrl() {
          baseReads += 1;
          return baseReads === 1 ? BASE_URL : "https://wrong.example.test";
        },
      },
      persistence,
    );
    const rawBody = new URLSearchParams({
      AccountSid: ACCOUNT_SID,
      MessageSid: MESSAGE_SID,
      From: "+15555550100",
      To: "+15555550101",
      Body: "hello",
    }).toString();

    await service.receiveInbound(
      signedRequest(rawBody, TWILIO_SMS_INBOUND_PATH),
    );

    expect({ accountReads, tokenReads, baseReads }).toEqual({
      accountReads: 1,
      tokenReads: 1,
      baseReads: 1,
    });
  });
});
