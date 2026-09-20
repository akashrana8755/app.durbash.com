import { describe, expect, it } from "vitest";

import type { ClaimedJob } from "@durbash/infra";
import { jobId, workspaceId } from "@durbash/shared";

import { twilioSmsDeliveryQueueName } from "../channel/index.js";
import { parseTwilioDeliveryJob } from "./twilio-sms-delivery-job-handler.js";

const MESSAGE_ID = "00000000-0000-7000-8000-000000000701";
const DELIVERY_QUEUE = twilioSmsDeliveryQueueName({
  accountSid: `AC${"1".repeat(32)}`,
  apiKeySid: `SK${"2".repeat(32)}`,
  servicePrincipalId: "00000000-0000-7000-8000-000000000900",
});

function job(payload: Readonly<Record<string, unknown>>): ClaimedJob {
  return {
    workspaceId: workspaceId("00000000-0000-7000-8000-000000000001"),
    jobId: jobId("00000000-0000-7000-8000-000000000702"),
    queueName: DELIVERY_QUEUE,
    jobType: "conversation.sms.deliver",
    partitionKey: "00000000-0000-7000-8000-000000000703",
    payloadVersion: 1,
    payload,
    attemptCount: 1,
    leaseOwner: "worker:test",
    leaseVersion: 1,
    leaseUntil: new Date("2026-09-04T00:01:00.000Z"),
  };
}

describe("parseTwilioDeliveryJob", () => {
  it("accepts the identity-only versioned payload", () => {
    expect(
      parseTwilioDeliveryJob(job({ messageId: MESSAGE_ID }), DELIVERY_QUEUE),
    ).toBe(MESSAGE_ID);
  });

  it("rejects extra authority and malformed identifiers", () => {
    expect(() =>
      parseTwilioDeliveryJob(
        job({ messageId: MESSAGE_ID, workspaceId: "attacker" }),
        DELIVERY_QUEUE,
      ),
    ).toThrow(/SMS delivery/u);
    expect(() =>
      parseTwilioDeliveryJob(job({ messageId: "nope" }), DELIVERY_QUEUE),
    ).toThrow(/SMS delivery/u);
  });

  it("rejects work routed to another credential partition", () => {
    expect(() =>
      parseTwilioDeliveryJob(
        { ...job({ messageId: MESSAGE_ID }), queueName: "channel-delivery" },
        DELIVERY_QUEUE,
      ),
    ).toThrow(/SMS delivery/u);
  });
});
