import { applicationFailure } from "@durbash/shared";

import {
  PHASE_ONE_FIELD_DEFINITIONS,
  type AppliedContactUpdates,
  type ContactField,
  type ContactFieldUpdate,
  type ContactState,
  type CrmFieldDefinition,
  type CrmFieldValue,
} from "./crm.js";

const MAX_FIELD_UPDATES = 16;

export function applyContactFieldUpdates(
  state: ContactState,
  expectedContactVersion: number,
  updates: readonly ContactFieldUpdate[],
  now: Date,
): AppliedContactUpdates {
  assertNonNegativeInteger(expectedContactVersion, "expected contact version");
  if (state.contact.version !== expectedContactVersion) {
    throw applicationFailure({
      code: "CRM_VERSION_CONFLICT",
      category: "CONFLICT",
      retryable: false,
      safeMessage: "The contact changed before the update could be applied",
      details: { actualVersion: state.contact.version },
    });
  }
  if (updates.length === 0 || updates.length > MAX_FIELD_UPDATES) {
    throw applicationFailure({
      code: "CRM_INVALID_UPDATE_COUNT",
      category: "VALIDATION",
      retryable: false,
      safeMessage: `A CRM update must contain between 1 and ${MAX_FIELD_UPDATES} fields`,
    });
  }
  if (Number.isNaN(now.getTime())) {
    throw applicationFailure({
      code: "CRM_INVALID_TIMESTAMP",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The CRM update timestamp is invalid",
    });
  }

  const seen = new Set<string>();
  const nextFields = { ...state.fields };
  const changes = [];

  for (const update of updates) {
    if (seen.has(update.key)) {
      throw applicationFailure({
        code: "CRM_DUPLICATE_FIELD_UPDATE",
        category: "VALIDATION",
        retryable: false,
        safeMessage: "A CRM field may only be updated once per command",
        details: { fieldKey: update.key },
      });
    }
    seen.add(update.key);

    const definition = PHASE_ONE_FIELD_DEFINITIONS[update.key];
    validateContactFieldUpdate(definition, update);
    const previous = state.fields[update.key];
    if (previous !== undefined && valuesEqual(previous.value, update.value)) {
      continue;
    }

    const nextField: ContactField = {
      key: update.key,
      value: normalizeValue(update.value),
      classification: update.classification,
      confidence: update.confidence,
      evidence: update.evidence,
      version: (previous?.version ?? 0) + 1,
      updatedAt: now,
    };
    nextFields[update.key] = nextField;
    changes.push({
      entityType: "CONTACT_FIELD" as const,
      entityId: state.contact.contactId,
      fieldKey: update.key,
      previousValue: previous?.value ?? null,
      nextValue: nextField.value,
      classification: update.classification,
      confidence: update.confidence,
      evidence: update.evidence,
    });
  }

  if (changes.length === 0) {
    return { state, changes, changed: false };
  }

  return {
    state: {
      contact: {
        ...state.contact,
        version: state.contact.version + 1,
        updatedAt: now,
      },
      fields: nextFields,
      opportunity: state.opportunity,
    },
    changes,
    changed: true,
  };
}

export function validateContactFieldUpdate(
  definition: CrmFieldDefinition,
  update: ContactFieldUpdate,
): void {
  if (definition.aiWritePolicy === "READ_ONLY") {
    throw applicationFailure({
      code: "CRM_FIELD_READ_ONLY",
      category: "AUTHORIZATION",
      retryable: false,
      safeMessage: "The requested CRM field cannot be changed by an agent",
      details: { fieldKey: update.key },
    });
  }
  if (
    definition.aiWritePolicy === "EXPLICIT_ONLY" &&
    update.classification === "INFERRED"
  ) {
    throw applicationFailure({
      code: "CRM_EXPLICIT_EVIDENCE_REQUIRED",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The CRM field requires explicit evidence",
      details: { fieldKey: update.key },
    });
  }
  if (
    definition.requiresConfirmation &&
    update.classification !== "CONFIRMED"
  ) {
    throw applicationFailure({
      code: "CRM_CONFIRMATION_REQUIRED",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The CRM field requires confirmation",
      details: { fieldKey: update.key },
    });
  }
  if (
    !Number.isFinite(update.confidence) ||
    update.confidence < 0 ||
    update.confidence > 1
  ) {
    throw applicationFailure({
      code: "CRM_INVALID_CONFIDENCE",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "CRM confidence must be between zero and one",
    });
  }
  if (
    update.evidence.type.trim().length === 0 ||
    update.evidence.type.length > 100 ||
    update.evidence.id.trim().length === 0 ||
    update.evidence.id.length > 200
  ) {
    throw applicationFailure({
      code: "CRM_INVALID_EVIDENCE",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "A bounded evidence reference is required",
    });
  }
  validateValue(definition, update.value);
}

function validateValue(
  definition: CrmFieldDefinition,
  value: CrmFieldValue,
): void {
  if (value.type !== definition.valueType) {
    invalidValue(definition, "The CRM field value has the wrong type");
  }

  switch (value.type) {
    case "MONEY":
      if (
        !Number.isSafeInteger(value.amount) ||
        value.amount < 0 ||
        !/^[A-Z]{3}$/.test(value.currency)
      ) {
        invalidValue(definition, "The monetary CRM value is invalid");
      }
      return;
    case "TEXT": {
      const normalized = value.value.trim();
      const maximum = definition.maximumTextLength ?? 500;
      if (normalized.length === 0 || normalized.length > maximum) {
        invalidValue(definition, "The text CRM value is invalid");
      }
      return;
    }
    case "DATE":
      if (!isIsoDate(value.value)) {
        invalidValue(definition, "The date CRM value is invalid");
      }
      return;
    case "ENUM":
      if (!definition.allowedValues.includes(value.value)) {
        invalidValue(definition, "The CRM value is not in the allowed set");
      }
      return;
    case "REFERENCE": {
      const normalized = value.value.trim();
      const maximum = definition.maximumTextLength ?? 200;
      if (normalized.length === 0 || normalized.length > maximum) {
        invalidValue(definition, "The CRM reference value is invalid");
      }
      return;
    }
  }
}

function normalizeValue(value: CrmFieldValue): CrmFieldValue {
  switch (value.type) {
    case "TEXT":
      return { type: "TEXT", value: value.value.trim() };
    case "MONEY":
      return { ...value, currency: value.currency.toUpperCase() };
    case "DATE":
    case "ENUM":
    case "REFERENCE":
      return value;
  }
}

function valuesEqual(left: CrmFieldValue, right: CrmFieldValue): boolean {
  if (left.type !== right.type) return false;
  switch (left.type) {
    case "MONEY":
      return (
        right.type === "MONEY" &&
        left.amount === right.amount &&
        left.currency === right.currency.toUpperCase()
      );
    case "TEXT":
      return right.type === "TEXT" && left.value === right.value.trim();
    case "DATE":
    case "ENUM":
    case "REFERENCE":
      return right.type === left.type && left.value === right.value;
  }
}

function isIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function invalidValue(definition: CrmFieldDefinition, message: string): never {
  throw applicationFailure({
    code: "CRM_INVALID_FIELD_VALUE",
    category: "VALIDATION",
    retryable: false,
    safeMessage: message,
    details: { fieldKey: definition.key },
  });
}

function assertNonNegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw applicationFailure({
      code: "CRM_INVALID_VERSION",
      category: "VALIDATION",
      retryable: false,
      safeMessage: `${name} must be a non-negative integer`,
    });
  }
}
