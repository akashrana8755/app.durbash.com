import type {
  AgentRunId,
  ContactId,
  OpportunityId,
  ToolExecutionId,
  WorkspaceId,
} from "@durbash/shared";

export type ContactStatus = "ACTIVE" | "ARCHIVED";

export type OpportunityStageCode =
  "NEW" | "QUALIFIED" | "VIEWING" | "NEGOTIATION" | "WON" | "LOST";

export type OpportunityStatus = "OPEN" | "WON" | "LOST" | "ARCHIVED";

export type CrmFieldKey =
  | "budget_max"
  | "preferred_location"
  | "preferred_channel"
  | "property_type"
  | "purchase_timeline"
  | "selected_property_reference";

export type CrmValueType = "MONEY" | "TEXT" | "DATE" | "ENUM" | "REFERENCE";
export type AiWritePolicy = "EXPLICIT_ONLY" | "INFERRED_ALLOWED" | "READ_ONLY";
export type FactClassification = "OBSERVED" | "INFERRED" | "CONFIRMED";

export type CrmFieldValue =
  | {
      readonly type: "MONEY";
      readonly amount: number;
      readonly currency: string;
    }
  | { readonly type: "TEXT"; readonly value: string }
  | { readonly type: "DATE"; readonly value: string }
  | { readonly type: "ENUM"; readonly value: string }
  | { readonly type: "REFERENCE"; readonly value: string };

export interface CrmFieldDefinition {
  readonly key: CrmFieldKey;
  readonly valueType: CrmValueType;
  readonly aiWritePolicy: AiWritePolicy;
  readonly requiresConfirmation: boolean;
  readonly maximumTextLength: number | null;
  readonly allowedValues: readonly string[];
}

export const PHASE_ONE_FIELD_DEFINITIONS: Readonly<
  Record<CrmFieldKey, CrmFieldDefinition>
> = Object.freeze({
  budget_max: {
    key: "budget_max",
    valueType: "MONEY",
    aiWritePolicy: "EXPLICIT_ONLY",
    requiresConfirmation: false,
    maximumTextLength: null,
    allowedValues: [],
  },
  preferred_location: {
    key: "preferred_location",
    valueType: "TEXT",
    aiWritePolicy: "EXPLICIT_ONLY",
    requiresConfirmation: false,
    maximumTextLength: 200,
    allowedValues: [],
  },
  preferred_channel: {
    key: "preferred_channel",
    valueType: "ENUM",
    aiWritePolicy: "EXPLICIT_ONLY",
    requiresConfirmation: false,
    maximumTextLength: null,
    allowedValues: ["PHONE", "WHATSAPP", "EMAIL", "SMS"],
  },
  property_type: {
    key: "property_type",
    valueType: "ENUM",
    aiWritePolicy: "EXPLICIT_ONLY",
    requiresConfirmation: false,
    maximumTextLength: null,
    allowedValues: ["1BHK", "2BHK", "3BHK", "4BHK"],
  },
  purchase_timeline: {
    key: "purchase_timeline",
    valueType: "TEXT",
    aiWritePolicy: "EXPLICIT_ONLY",
    requiresConfirmation: true,
    maximumTextLength: 200,
    allowedValues: [],
  },
  selected_property_reference: {
    key: "selected_property_reference",
    valueType: "REFERENCE",
    aiWritePolicy: "EXPLICIT_ONLY",
    requiresConfirmation: true,
    maximumTextLength: 120,
    allowedValues: [],
  },
});

export interface CrmEvidence {
  readonly type: string;
  readonly id: string;
  readonly agentRunId: AgentRunId | null;
  readonly toolExecutionId: ToolExecutionId | null;
}

export interface ContactField {
  readonly key: CrmFieldKey;
  readonly value: CrmFieldValue;
  readonly classification: FactClassification;
  readonly confidence: number;
  readonly evidence: CrmEvidence;
  readonly version: number;
  readonly updatedAt: Date;
}

export interface Contact {
  readonly workspaceId: WorkspaceId;
  readonly contactId: ContactId;
  readonly displayName: string;
  readonly status: ContactStatus;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface Opportunity {
  readonly workspaceId: WorkspaceId;
  readonly opportunityId: OpportunityId;
  readonly contactId: ContactId;
  readonly stageCode: OpportunityStageCode;
  readonly status: OpportunityStatus;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ContactState {
  readonly contact: Contact;
  readonly fields: Readonly<Partial<Record<CrmFieldKey, ContactField>>>;
  readonly opportunity: Opportunity | null;
}

export interface ContactFieldUpdate {
  readonly key: CrmFieldKey;
  readonly value: CrmFieldValue;
  readonly classification: FactClassification;
  readonly confidence: number;
  readonly evidence: CrmEvidence;
}

export interface CrmChangeDraft {
  readonly entityType: "CONTACT_FIELD";
  readonly entityId: ContactId;
  readonly fieldKey: CrmFieldKey;
  readonly previousValue: CrmFieldValue | null;
  readonly nextValue: CrmFieldValue;
  readonly classification: FactClassification;
  readonly confidence: number;
  readonly evidence: CrmEvidence;
}

export interface AppliedContactUpdates {
  readonly state: ContactState;
  readonly changes: readonly CrmChangeDraft[];
  readonly changed: boolean;
}
