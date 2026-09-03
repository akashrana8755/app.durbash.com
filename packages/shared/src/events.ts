import type { EventId, TraceId, WorkspaceId } from "./ids.js";

export interface EventEnvelope<Payload extends Record<string, unknown>> {
  readonly eventId: EventId;
  readonly workspaceId: WorkspaceId;
  readonly eventType: string;
  readonly eventVersion: number;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly aggregateVersion: number;
  readonly occurredAt: string;
  readonly payload: Payload;
  readonly traceId: TraceId;
  readonly correlationId: string;
  readonly causationId?: string;
}

export interface DomainEventPublisher {
  publish<Payload extends Record<string, unknown>>(
    event: EventEnvelope<Payload>,
  ): Promise<void>;
}
