import { applicationFailure, type TenantScope } from "@durbash/shared";

import type { Contact } from "../domain/crm.js";
import type { CrmRepository } from "./ports/crm-repository.js";

export class ListContacts {
  constructor(private readonly repository: CrmRepository) {}

  execute(scope: TenantScope, limit: number): Promise<readonly Contact[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw applicationFailure({
        code: "CRM_INVALID_LIMIT",
        category: "VALIDATION",
        retryable: false,
        safeMessage: "The contact list limit must be between 1 and 100",
      });
    }
    return this.repository.listContacts(scope, limit);
  }
}
