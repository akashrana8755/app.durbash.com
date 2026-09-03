import type { ClaimedOutboxEvent, OutboxHandler } from "@durbash/infra";
import { applicationFailure } from "@durbash/shared";

export class FoundationProbeOutboxHandler implements OutboxHandler {
  readonly eventType = "foundation.probe.accepted";
  readonly eventVersion = 1;

  handle(event: ClaimedOutboxEvent): Promise<string> {
    const jobId = event.payload["jobId"];
    const keys = Object.keys(event.payload);
    if (
      event.aggregateType !== "foundation_probe" ||
      event.aggregateVersion !== 1 ||
      keys.length !== 1 ||
      keys[0] !== "jobId" ||
      typeof jobId !== "string" ||
      jobId !== event.aggregateId ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        jobId,
      )
    ) {
      throw applicationFailure({
        code: "OUTBOX_PAYLOAD_INVALID",
        category: "VALIDATION",
        retryable: false,
        safeMessage: "The outbox event payload is invalid",
      });
    }

    return Promise.resolve(`internal:${event.eventId}`);
  }
}
