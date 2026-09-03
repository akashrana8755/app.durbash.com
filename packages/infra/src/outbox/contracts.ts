import type { EventEnvelope } from "@durbash/shared";

export interface ClaimedOutboxEvent extends EventEnvelope<
  Readonly<Record<string, unknown>>
> {
  readonly attemptCount: number;
  readonly leaseOwner: string;
  readonly leaseVersion: number;
  readonly leaseUntil: Date;
}

export interface OutboxHandler {
  readonly eventType: string;
  readonly eventVersion: number;
  handle(event: ClaimedOutboxEvent): Promise<string>;
}
