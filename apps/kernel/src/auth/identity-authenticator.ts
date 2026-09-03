import type { RequestId, TraceId, VerifiedIdentity } from "@durbash/shared";

export interface IdentityAuthenticator {
  authenticate(
    authorization: string | undefined,
    requestId: RequestId,
    traceId: TraceId,
  ): Promise<VerifiedIdentity>;
}
