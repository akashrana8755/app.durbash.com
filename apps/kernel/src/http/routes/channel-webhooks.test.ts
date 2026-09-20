import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requestId, traceId } from "@durbash/shared";

import {
  TWILIO_SMS_INBOUND_PATH,
  TWILIO_SMS_STATUS_PATH,
  type SignedTwilioWebhookService,
} from "../../channel/index.js";
import { installErrorHandler } from "../error-handler.js";
import { registerChannelWebhookRoutes } from "./channel-webhooks.js";

const REQUEST_ID = requestId("00000000-0000-7000-8000-000000000001");
const TRACE_ID = traceId("00000000-0000-7000-8000-000000000002");
const DELIVERY_ATTEMPT_ID = "00000000-0000-7000-8000-000000000003";
const TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

describe("Twilio channel webhook routes", () => {
  let app: FastifyInstance;
  let receiveInbound: ReturnType<
    typeof vi.fn<SignedTwilioWebhookService["receiveInbound"]>
  >;
  let receiveDeliveryStatus: ReturnType<
    typeof vi.fn<SignedTwilioWebhookService["receiveDeliveryStatus"]>
  >;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    app.decorateRequest("actor", null);
    app.decorateRequest("durbashRequestId", REQUEST_ID);
    app.decorateRequest("durbashTraceId", TRACE_ID);
    installErrorHandler(app);
    receiveInbound = vi.fn(async () => ({
      outcome: "PROCESSED" as const,
      replayed: false,
    }));
    receiveDeliveryStatus = vi.fn(async () => ({
      outcome: "PROCESSED" as const,
      replayed: false,
    }));
    registerChannelWebhookRoutes(app, {
      service: { receiveInbound, receiveDeliveryStatus },
      bodyLimitBytes: 1024,
    });
    app.post("/form-parser-must-remain-scoped", async () => ({ ok: true }));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it("passes the raw form and request identity without bearer authentication", async () => {
    const rawBody = "AccountSid=AC123&Body=hello%20world";
    const response = await app.inject({
      method: "POST",
      url: TWILIO_SMS_INBOUND_PATH,
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
        "x-twilio-signature": "signed-value",
      },
      payload: rawBody,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/xml");
    expect(response.body).toBe(TWIML);
    expect(receiveInbound).toHaveBeenCalledWith({
      rawBody,
      signature: "signed-value",
      requestId: REQUEST_ID,
      traceId: TRACE_ID,
    });
  });

  it("routes delivery callbacks through the distinct service method", async () => {
    const rawBody = "MessageSid=SM123&MessageStatus=delivered";
    const response = await app.inject({
      method: "POST",
      url: `${TWILIO_SMS_STATUS_PATH}/${DELIVERY_ATTEMPT_ID}`,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": "signed-value",
      },
      payload: rawBody,
    });

    expect(response.statusCode).toBe(200);
    expect(receiveDeliveryStatus).toHaveBeenCalledOnce();
    expect(receiveDeliveryStatus).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryAttemptId: DELIVERY_ATTEMPT_ID }),
    );
    expect(receiveInbound).not.toHaveBeenCalled();
  });

  it("returns 403 for a missing signature without invoking persistence", async () => {
    const response = await app.inject({
      method: "POST",
      url: TWILIO_SMS_INBOUND_PATH,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "Body=hello",
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      error: {
        code: "CHANNEL_WEBHOOK_AUTHENTICATION_FAILED",
        retryable: false,
      },
    });
    expect(receiveInbound).not.toHaveBeenCalled();
  });

  it("bounds form bodies and rejects unsupported media types", async () => {
    const oversized = await app.inject({
      method: "POST",
      url: TWILIO_SMS_INBOUND_PATH,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": "signed-value",
      },
      payload: `Body=${"x".repeat(1100)}`,
    });
    const json = await app.inject({
      method: "POST",
      url: TWILIO_SMS_INBOUND_PATH,
      headers: {
        "content-type": "application/json",
        "x-twilio-signature": "signed-value",
      },
      payload: { Body: "hello" },
    });

    expect(oversized.statusCode).toBe(413);
    expect(json.statusCode).toBe(415);
    expect(receiveInbound).not.toHaveBeenCalled();
  });

  it("rejects query parameters because they are absent from canonical URLs", async () => {
    const response = await app.inject({
      method: "POST",
      url: `${TWILIO_SMS_STATUS_PATH}/${DELIVERY_ATTEMPT_ID}?workspaceId=attacker-controlled`,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": "signed-value",
      },
      payload: "MessageStatus=sent",
    });

    expect(response.statusCode).toBe(400);
    expect(receiveDeliveryStatus).not.toHaveBeenCalled();
  });

  it("requires a bounded delivery-attempt UUID in every callback path", async () => {
    const malformed = await app.inject({
      method: "POST",
      url: `${TWILIO_SMS_STATUS_PATH}/not-an-attempt`,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": "signed-value",
      },
      payload: "MessageStatus=sent",
    });
    const missing = await app.inject({
      method: "POST",
      url: TWILIO_SMS_STATUS_PATH,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": "signed-value",
      },
      payload: "MessageStatus=sent",
    });

    expect(malformed.statusCode).toBe(400);
    expect(missing.statusCode).toBe(404);
    expect(receiveDeliveryStatus).not.toHaveBeenCalled();
  });

  it("does not install the form parser outside the encapsulated routes", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/form-parser-must-remain-scoped",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "Body=hello",
    });

    expect(response.statusCode).toBe(415);
  });
});
