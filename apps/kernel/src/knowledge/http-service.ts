import type {
  KnowledgeIngestionStatus,
  SubmitKnowledgeIngestionResponse,
  SubmitKnowledgeSourceRequest,
  SubmitKnowledgeVersionRequest,
} from "@durbash/contracts";
import type {
  ActorContext,
  KnowledgeIngestionId,
  KnowledgeSourceId,
} from "@durbash/shared";

/**
 * HTTP-facing Phase 10 boundary. The route supplies tenant identity only from
 * ActorContext; implementations own admission, idempotency, and durable job
 * creation inside a tenant-scoped transaction.
 */
export interface KnowledgeHttpService {
  submitSource(
    actor: ActorContext,
    idempotencyKey: string,
    request: SubmitKnowledgeSourceRequest,
  ): Promise<SubmitKnowledgeIngestionResponse>;
  submitVersion(
    actor: ActorContext,
    sourceId: KnowledgeSourceId,
    idempotencyKey: string,
    request: SubmitKnowledgeVersionRequest,
  ): Promise<SubmitKnowledgeIngestionResponse>;
  getIngestion(
    actor: ActorContext,
    ingestionId: KnowledgeIngestionId,
  ): Promise<KnowledgeIngestionStatus>;
}
