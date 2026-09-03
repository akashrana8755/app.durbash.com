import {
  applicationFailure,
  type ContactId,
  type TenantScope,
} from "@durbash/shared";

import { applyContactFieldUpdates } from "../domain/contact-field-rules.js";
import type { ContactFieldUpdate, ContactState } from "../domain/crm.js";
import type { CrmRepository } from "./ports/crm-repository.js";

export interface UpdateContactFieldsCommand {
  readonly contactId: ContactId;
  readonly expectedContactVersion: number;
  readonly updates: readonly ContactFieldUpdate[];
  readonly idempotencyKey: string;
}

export interface UpdateContactFieldsResult {
  readonly state: ContactState;
  readonly outcome: "APPLIED" | "NO_CHANGE" | "REPLAYED";
}

export class UpdateContactFields {
  constructor(
    private readonly repository: CrmRepository,
    private readonly now: () => Date,
  ) {}

  async execute(
    scope: TenantScope,
    command: UpdateContactFieldsCommand,
  ): Promise<UpdateContactFieldsResult> {
    validateIdempotencyKey(command.idempotencyKey);
    const current = await this.repository.getContactState(
      scope,
      command.contactId,
    );
    if (current === null) {
      throw applicationFailure({
        code: "CRM_CONTACT_NOT_FOUND",
        category: "NOT_FOUND",
        retryable: false,
        safeMessage: "The requested contact was not found",
      });
    }

    const applied = applyContactFieldUpdates(
      current,
      command.expectedContactVersion,
      command.updates,
      this.now(),
    );
    if (!applied.changed) {
      return { state: current, outcome: "NO_CHANGE" };
    }

    const result = await this.repository.persistContactFieldUpdates(scope, {
      contactId: command.contactId,
      expectedContactVersion: command.expectedContactVersion,
      nextState: applied.state,
      updates: command.updates,
      changes: applied.changes,
      idempotencyKey: command.idempotencyKey,
    });
    switch (result.kind) {
      case "APPLIED":
        return { state: result.state, outcome: "APPLIED" };
      case "REPLAYED":
        return { state: result.state, outcome: "REPLAYED" };
      case "NOT_FOUND":
        throw applicationFailure({
          code: "CRM_CONTACT_NOT_FOUND",
          category: "NOT_FOUND",
          retryable: false,
          safeMessage: "The requested contact was not found",
        });
      case "VERSION_CONFLICT":
        throw applicationFailure({
          code: "CRM_VERSION_CONFLICT",
          category: "CONFLICT",
          retryable: false,
          safeMessage: "The contact changed before the update could be applied",
          details: { actualVersion: result.actualContactVersion },
        });
    }
  }
}

function validateIdempotencyKey(value: string): void {
  if (value.trim().length === 0 || value.length > 200) {
    throw applicationFailure({
      code: "CRM_INVALID_IDEMPOTENCY_KEY",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "A bounded idempotency key is required",
    });
  }
}
