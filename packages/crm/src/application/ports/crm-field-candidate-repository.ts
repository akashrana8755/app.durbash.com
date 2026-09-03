import type { TenantScope } from "@durbash/shared";

import type {
  CrmFieldCandidate,
  CrmFieldCandidateStatus,
  StoredCrmFieldCandidate,
} from "../../domain/crm-extraction.js";

export type CreateCrmFieldCandidateResult =
  | { readonly kind: "CREATED"; readonly candidate: StoredCrmFieldCandidate }
  | { readonly kind: "REPLAYED"; readonly candidate: StoredCrmFieldCandidate };

export interface DecideCrmFieldCandidateInput {
  readonly candidateId: string;
  readonly status: Exclude<CrmFieldCandidateStatus, "CANDIDATE">;
  readonly reason: string;
  readonly correlationId: string;
  readonly decidedAt: Date;
}

export interface CrmFieldCandidateRepository {
  createFieldCandidate(
    scope: TenantScope,
    candidate: CrmFieldCandidate,
    createdAt: Date,
  ): Promise<CreateCrmFieldCandidateResult>;
  decideFieldCandidate(
    scope: TenantScope,
    input: DecideCrmFieldCandidateInput,
  ): Promise<StoredCrmFieldCandidate>;
}
