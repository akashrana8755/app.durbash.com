import { describe, expect, it, vi } from "vitest";

import {
  TWILIO_SMS_STATUS_PATH,
  TwilioSmsTransport,
  applyTwilioDeliveryStatus,
  createTwilioTestSignature,
  normalizeTwilioDeliveryEvent,
  normalizeTwilioInboundSms,
  parseTwilioForm,
  twilioSmsDeliveryQueueName,
  validateTwilioSignature,
  type ChannelFetch,
} from "./twilio-sms.js";

const ACCOUNT_SID = `AC${"1".repeat(32)}`;
const API_KEY_SID = `SK${"2".repeat(32)}`;
const MESSAGE_SID = `SM${"3".repeat(32)}`;
const DELIVERY_ATTEMPT_ID = "00000000-0000-7000-8000-000000000701";
const AUTH_TOKEN = "test-auth-token-with-sufficient-entropy";
const BASE_URL = "https://channels.example.test";

describe("Twilio SMS webhook boundary", () => {
  it("matches Twilio's published form-signature test vector", () => {
    expect(
      validateTwilioSignature({
        authToken: "12345",
        signature: "L/OH5YylLD5NRKLltdqwSvS0BnU=",
        canonicalUrl: "https://example.com/myapp.php?foo=1&bar=2",
        form: {
          CallSid: "CA1234567890ABCDE",
          Caller: "+14158675310",
          Digits: "1234",
          From: "+14158675310",
          To: "+18005551212",
        },
      }),
    ).toBe(true);
  });

  it("preserves every form value and validates the exact canonical URL", () => {
    const form = parseTwilioForm(
      `To=%2B15551230001&From=%2B15557654321&Body=hello&AccountSid=${ACCOUNT_SID}&MessageSid=${MESSAGE_SID}&NumMedia=0&Tag=b&Tag=a&Tag=a`,
    );
    const canonicalUrl = `${BASE_URL}/webhooks/v1/twilio/sms/inbound`;
    const signature = createTwilioTestSignature({
      authToken: AUTH_TOKEN,
      canonicalUrl,
      form,
    });
    expect(
      validateTwilioSignature({
        authToken: AUTH_TOKEN,
        signature,
        canonicalUrl,
        form,
      }),
    ).toBe(true);
    expect(
      validateTwilioSignature({
        authToken: AUTH_TOKEN,
        signature,
        canonicalUrl: `${canonicalUrl}/changed`,
        form,
      }),
    ).toBe(false);
    expect(form["Tag"]).toEqual(["b", "a", "a"]);
  });

  it("applies delivery callbacks monotonically and resolves known ambiguity", () => {
    expect(applyTwilioDeliveryStatus("PENDING", "delivered")).toEqual({
      outcome: "IGNORED_STALE",
      nextStatus: "PENDING",
    });
    expect(applyTwilioDeliveryStatus("PENDING", "failed")).toEqual({
      outcome: "IGNORED_STALE",
      nextStatus: "PENDING",
    });
    expect(applyTwilioDeliveryStatus("SENT", "delivered")).toEqual({
      outcome: "APPLIED",
      nextStatus: "DELIVERED",
    });
    expect(applyTwilioDeliveryStatus("DELIVERED", "sent")).toEqual({
      outcome: "IGNORED_STALE",
      nextStatus: "DELIVERED",
    });
    expect(applyTwilioDeliveryStatus("READ", "failed")).toEqual({
      outcome: "IGNORED_STALE",
      nextStatus: "READ",
    });
    expect(
      applyTwilioDeliveryStatus("RECONCILIATION_REQUIRED", "delivered"),
    ).toEqual({ outcome: "APPLIED", nextStatus: "DELIVERED" });
  });

  it("normalizes text-only inbound and delivery events without raw payloads", () => {
    const inbound = normalizeTwilioInboundSms({
      AccountSid: ACCOUNT_SID,
      MessageSid: MESSAGE_SID,
      From: "+15557654321",
      To: "+15551230001",
      Body: "hello",
      NumMedia: "0",
    });
    expect(inbound).toMatchObject({
      providerEventKey: MESSAGE_SID,
      text: "hello",
    });
    expect(inbound.payloadFingerprint).toMatch(/^[0-9a-f]{64}$/u);

    const minimalDeliveryForm = {
      AccountSid: ACCOUNT_SID,
      MessageSid: MESSAGE_SID,
      From: "+15551230001",
      MessageStatus: "delivered",
      ErrorCode: "",
    } as const;
    const delivery = normalizeTwilioDeliveryEvent(minimalDeliveryForm);
    expect(delivery.providerEventKey).toBe(`${MESSAGE_SID}:delivered:none`);
    expect(delivery.errorCode).toBeNull();
    expect(delivery.toAddress).toBeNull();
    expect(
      normalizeTwilioDeliveryEvent(minimalDeliveryForm).payloadFingerprint,
    ).toBe(delivery.payloadFingerprint);

    const deliveryWithDestination = normalizeTwilioDeliveryEvent({
      ...minimalDeliveryForm,
      To: "+15557654321",
    });
    expect(deliveryWithDestination.toAddress).toBe("+15557654321");
    expect(deliveryWithDestination.payloadFingerprint).not.toBe(
      delivery.payloadFingerprint,
    );
  });

  it("rejects media, duplicate required fields, and malformed provider identity", () => {
    expect(() =>
      normalizeTwilioInboundSms({
        AccountSid: ACCOUNT_SID,
        MessageSid: MESSAGE_SID,
        From: "+15557654321",
        To: "+15551230001",
        Body: "hello",
        NumMedia: "1",
      }),
    ).toThrow(/Media messages/u);
    expect(() =>
      normalizeTwilioInboundSms({
        AccountSid: ACCOUNT_SID,
        MessageSid: [MESSAGE_SID, MESSAGE_SID],
        From: "+15557654321",
        To: "+15551230001",
        Body: "hello",
      }),
    ).toThrow(/MessageSid/u);
    expect(() =>
      normalizeTwilioInboundSms({
        AccountSid: "workspace-a",
        MessageSid: MESSAGE_SID,
        From: "+15557654321",
        To: "+15551230001",
        Body: "hello",
      }),
    ).toThrow(/account identifier/u);
  });
});

describe("Twilio SMS delivery queue routing", () => {
  it("is stable for one credential/principal tuple and distinct across accounts", () => {
    const input = {
      accountSid: ACCOUNT_SID,
      apiKeySid: API_KEY_SID,
      servicePrincipalId: "00000000-0000-7000-8000-000000000900",
    };
    const queueName = twilioSmsDeliveryQueueName(input);

    expect(queueName).toMatch(/^channel-delivery\.twilio-sms\.[0-9a-f]{64}$/u);
    expect(twilioSmsDeliveryQueueName(input)).toBe(queueName);
    expect(
      twilioSmsDeliveryQueueName({
        ...input,
        accountSid: `AC${"9".repeat(32)}`,
      }),
    ).not.toBe(queueName);
  });
});

describe("TwilioSmsTransport", () => {
  function transport(fetchImplementation: ChannelFetch): TwilioSmsTransport {
    return new TwilioSmsTransport(
      {
        accountSid: ACCOUNT_SID,
        apiKeySid: API_KEY_SID,
        apiKeySecret: "restricted-api-key-secret",
        webhookBaseUrl: BASE_URL,
        invocationTimeoutMs: 1_000,
        maxResponseBytes: 4_096,
      },
      fetchImplementation,
    );
  }

  it("uses a fixed endpoint, restricted API-key auth, and status callback", async () => {
    const fetchImplementation = vi.fn<ChannelFetch>().mockResolvedValue(
      new Response(JSON.stringify({ sid: MESSAGE_SID, status: "queued" }), {
        status: 201,
        headers: { "twilio-request-id": "RQ-safe" },
      }),
    );
    const result = await transport(fetchImplementation).send({
      deliveryAttemptId: DELIVERY_ATTEMPT_ID,
      fromAddress: "+15551230001",
      toAddress: "+15557654321",
      text: "hello",
      attemptNumber: 1,
    });
    expect(result).toEqual({
      kind: "ACCEPTED",
      providerMessageId: MESSAGE_SID,
      providerStatus: "queued",
      providerRequestId: "RQ-safe",
    });
    const [url, request] = fetchImplementation.mock.calls[0]!;
    expect(url).toBe(
      `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT_SID}/Messages.json`,
    );
    expect(request?.redirect).toBe("error");
    if (typeof request?.body !== "string") {
      throw new TypeError("Expected a serialized Twilio request body");
    }
    expect(request.body).toContain(
      `StatusCallback=${encodeURIComponent(`${BASE_URL}${TWILIO_SMS_STATUS_PATH}/${DELIVERY_ATTEMPT_ID}`)}`,
    );
    expect(request.body).not.toContain("Attempt=");
    expect(new Headers(request.headers).get("authorization")).toMatch(
      /^Basic /u,
    );
  });

  it("distinguishes definite failures from ambiguous transport outcomes", async () => {
    const throttled = vi.fn<ChannelFetch>().mockResolvedValue(
      new Response(JSON.stringify({ code: 20_429, message: "sensitive" }), {
        status: 429,
      }),
    );
    await expect(
      transport(throttled).send({
        deliveryAttemptId: DELIVERY_ATTEMPT_ID,
        fromAddress: "+15551230001",
        toAddress: "+15557654321",
        text: "hello",
        attemptNumber: 1,
      }),
    ).resolves.toMatchObject({
      kind: "DEFINITE_FAILURE",
      retryable: true,
      errorCode: "TWILIO_20429",
    });

    const normalizedCode = vi.fn<ChannelFetch>().mockResolvedValue(
      new Response(JSON.stringify({ code: "rate.limit-429" }), {
        status: 400,
      }),
    );
    await expect(
      transport(normalizedCode).send({
        deliveryAttemptId: DELIVERY_ATTEMPT_ID,
        fromAddress: "+15551230001",
        toAddress: "+15557654321",
        text: "hello",
        attemptNumber: 1,
      }),
    ).resolves.toMatchObject({
      kind: "DEFINITE_FAILURE",
      retryable: false,
      errorCode: "TWILIO_RATE_LIMIT_429",
    });

    const uncertain = vi
      .fn<ChannelFetch>()
      .mockRejectedValue(new Error("timeout"));
    await expect(
      transport(uncertain).send({
        deliveryAttemptId: DELIVERY_ATTEMPT_ID,
        fromAddress: "+15551230001",
        toAddress: "+15557654321",
        text: "hello",
        attemptNumber: 1,
      }),
    ).resolves.toEqual({
      kind: "AMBIGUOUS",
      errorCode: "TWILIO_SEND_AMBIGUOUS",
      providerRequestId: null,
    });

    const serverError = vi.fn<ChannelFetch>().mockResolvedValue(
      new Response(JSON.stringify({ code: 20_500 }), {
        status: 503,
        headers: { "twilio-request-id": "RQ-uncertain" },
      }),
    );
    await expect(
      transport(serverError).send({
        deliveryAttemptId: DELIVERY_ATTEMPT_ID,
        fromAddress: "+15551230001",
        toAddress: "+15557654321",
        text: "hello",
        attemptNumber: 1,
      }),
    ).resolves.toEqual({
      kind: "AMBIGUOUS",
      errorCode: "TWILIO_SEND_AMBIGUOUS",
      providerRequestId: "RQ-uncertain",
    });
  });

  it("holds a successful but malformed or oversized response as ambiguous", async () => {
    const malformed = vi
      .fn<ChannelFetch>()
      .mockResolvedValue(new Response("{}", { status: 201 }));
    await expect(
      transport(malformed).send({
        deliveryAttemptId: DELIVERY_ATTEMPT_ID,
        fromAddress: "+15551230001",
        toAddress: "+15557654321",
        text: "hello",
        attemptNumber: 1,
      }),
    ).resolves.toMatchObject({ kind: "AMBIGUOUS" });

    const terminalWithoutCallback = vi.fn<ChannelFetch>().mockResolvedValue(
      new Response(JSON.stringify({ sid: MESSAGE_SID, status: "delivered" }), {
        status: 201,
      }),
    );
    await expect(
      transport(terminalWithoutCallback).send({
        deliveryAttemptId: DELIVERY_ATTEMPT_ID,
        fromAddress: "+15551230001",
        toAddress: "+15557654321",
        text: "hello",
        attemptNumber: 1,
      }),
    ).resolves.toEqual({
      kind: "AMBIGUOUS",
      errorCode: "TWILIO_RESPONSE_INVALID",
      providerRequestId: null,
    });

    const unknownStatus = vi
      .fn<ChannelFetch>()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ sid: MESSAGE_SID, status: "future-status" }),
          { status: 201 },
        ),
      );
    await expect(
      transport(unknownStatus).send({
        deliveryAttemptId: DELIVERY_ATTEMPT_ID,
        fromAddress: "+15551230001",
        toAddress: "+15557654321",
        text: "hello",
        attemptNumber: 1,
      }),
    ).resolves.toMatchObject({
      kind: "AMBIGUOUS",
      errorCode: "TWILIO_RESPONSE_INVALID",
    });

    const oversized = vi.fn<ChannelFetch>().mockResolvedValue(
      new Response("x".repeat(5_000), {
        status: 201,
        headers: { "content-length": "5000" },
      }),
    );
    await expect(
      transport(oversized).send({
        deliveryAttemptId: DELIVERY_ATTEMPT_ID,
        fromAddress: "+15551230001",
        toAddress: "+15557654321",
        text: "hello",
        attemptNumber: 1,
      }),
    ).resolves.toMatchObject({ kind: "AMBIGUOUS" });

    const interruptedBody = vi.fn<ChannelFetch>().mockResolvedValue(
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error("response interrupted"));
          },
        }),
        { status: 201 },
      ),
    );
    await expect(
      transport(interruptedBody).send({
        deliveryAttemptId: DELIVERY_ATTEMPT_ID,
        fromAddress: "+15551230001",
        toAddress: "+15557654321",
        text: "hello",
        attemptNumber: 1,
      }),
    ).resolves.toMatchObject({
      kind: "AMBIGUOUS",
      errorCode: "TWILIO_SEND_AMBIGUOUS",
    });
  });
});
