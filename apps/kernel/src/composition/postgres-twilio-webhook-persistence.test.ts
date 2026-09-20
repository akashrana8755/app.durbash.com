import { describe, expect, it } from "vitest";

import {
  bindDeliveryCallbackReceiptIdentity,
  resolveTwilioWebhookAgentTurnQueueName,
} from "./postgres-twilio-webhook-persistence.js";

const FIRST_ATTEMPT_ID = "00000000-0000-7000-8000-000000000003";
const SECOND_ATTEMPT_ID = "00000000-0000-7000-8000-000000000004";

describe("bindDeliveryCallbackReceiptIdentity", () => {
  it("prevents a signed callback on the wrong attempt path from poisoning the right path", () => {
    const event = {
      providerEventKey: `SM${"2".repeat(32)}:delivered`,
      payloadFingerprint: "a".repeat(64),
    };

    const first = bindDeliveryCallbackReceiptIdentity(FIRST_ATTEMPT_ID, event);
    const replay = bindDeliveryCallbackReceiptIdentity(FIRST_ATTEMPT_ID, event);
    const second = bindDeliveryCallbackReceiptIdentity(
      SECOND_ATTEMPT_ID,
      event,
    );

    expect(first).toEqual(replay);
    expect(first.providerEventKey).toBe(
      `${event.providerEventKey}:${FIRST_ATTEMPT_ID}`,
    );
    expect(second.providerEventKey).toBe(
      `${event.providerEventKey}:${SECOND_ATTEMPT_ID}`,
    );
    expect(first.providerEventKey.length).toBeLessThanOrEqual(256);
    expect(second.providerEventKey.length).toBeLessThanOrEqual(256);
    expect(first.payloadFingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(second.payloadFingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(first.payloadFingerprint).not.toBe(second.payloadFingerprint);
  });

  it("rejects a non-canonical delivery-attempt identifier", () => {
    expect(() =>
      bindDeliveryCallbackReceiptIdentity("not-an-attempt-id", {
        providerEventKey: "event",
        payloadFingerprint: "a".repeat(64),
      }),
    ).toThrow();
  });
});

describe("resolveTwilioWebhookAgentTurnQueueName", () => {
  it("uses the production queue when no internal override is supplied", () => {
    expect(resolveTwilioWebhookAgentTurnQueueName(undefined)).toBe(
      "agent-turns",
    );
  });

  it("accepts a bounded internal evaluation queue", () => {
    expect(
      resolveTwilioWebhookAgentTurnQueueName("agent-turns.phase12-evaluation"),
    ).toBe("agent-turns.phase12-evaluation");
  });

  it.each([null, "", " agent-turns", "agent turns", `a${"x".repeat(128)}`])(
    "rejects invalid runtime queue input %j",
    (queueName) => {
      expect(() => resolveTwilioWebhookAgentTurnQueueName(queueName)).toThrow(
        "Agent-turn queue name is invalid",
      );
    },
  );
});
