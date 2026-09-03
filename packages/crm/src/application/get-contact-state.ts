import {
  applicationFailure,
  type ContactId,
  type TenantScope,
} from "@durbash/shared";

import type { ContactState } from "../domain/crm.js";
import {
  normalizeContactStateSelection,
  type ContactStateSelection,
} from "./contact-state-selection.js";
import type { CrmRepository } from "./ports/crm-repository.js";

export class GetContactState {
  constructor(private readonly repository: CrmRepository) {}

  async execute(
    scope: TenantScope,
    contactId: ContactId,
    selection?: ContactStateSelection,
  ): Promise<ContactState> {
    const normalizedSelection = normalizeContactStateSelection(selection);
    const state = await this.repository.getContactState(
      scope,
      contactId,
      normalizedSelection,
    );
    if (state === null) {
      throw applicationFailure({
        code: "CRM_CONTACT_NOT_FOUND",
        category: "NOT_FOUND",
        retryable: false,
        safeMessage: "The requested contact was not found",
      });
    }
    return state;
  }
}
