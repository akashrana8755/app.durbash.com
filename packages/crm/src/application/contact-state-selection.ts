import { applicationFailure } from "@durbash/shared";

import {
  PHASE_ONE_FIELD_DEFINITIONS,
  type CrmFieldKey,
} from "../domain/crm.js";

/**
 * Omitting the selection preserves the full contact-state read. An explicit
 * empty `fieldKeys` list requests identity without custom fields, while
 * `includeOpportunity` defaults to true for backward-compatible callers.
 */
export interface ContactStateSelection {
  readonly fieldKeys?: readonly CrmFieldKey[];
  readonly includeOpportunity?: boolean;
}

export function normalizeContactStateSelection(
  selection?: ContactStateSelection,
): ContactStateSelection | undefined {
  if (selection === undefined) return undefined;
  if (
    selection.includeOpportunity !== undefined &&
    typeof selection.includeOpportunity !== "boolean"
  ) {
    throw invalidOpportunitySelection();
  }
  const opportunitySelection =
    selection.includeOpportunity === undefined
      ? {}
      : { includeOpportunity: selection.includeOpportunity };
  if (selection.fieldKeys === undefined) return opportunitySelection;
  if (!Array.isArray(selection.fieldKeys)) {
    throw invalidFieldSelection();
  }

  const fieldKeys: CrmFieldKey[] = [];
  const seen = new Set<CrmFieldKey>();
  for (const value of selection.fieldKeys as readonly unknown[]) {
    if (
      typeof value !== "string" ||
      !Object.prototype.hasOwnProperty.call(PHASE_ONE_FIELD_DEFINITIONS, value)
    ) {
      throw invalidFieldSelection(value);
    }
    const fieldKey = value as CrmFieldKey;
    if (!seen.has(fieldKey)) {
      seen.add(fieldKey);
      fieldKeys.push(fieldKey);
    }
  }

  return { fieldKeys, ...opportunitySelection };
}

function invalidFieldSelection(value?: unknown) {
  return applicationFailure({
    code: "CRM_INVALID_FIELD_SELECTION",
    category: "VALIDATION",
    retryable: false,
    safeMessage: "The CRM field selection contains an unsupported field",
    ...(typeof value === "string" ? { details: { fieldKey: value } } : {}),
  });
}

function invalidOpportunitySelection() {
  return applicationFailure({
    code: "CRM_INVALID_OPPORTUNITY_SELECTION",
    category: "VALIDATION",
    retryable: false,
    safeMessage: "The CRM opportunity selection must be a boolean",
  });
}
