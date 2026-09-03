import type { ContactId, TenantScope } from "@durbash/shared";

import type {
  Contact,
  ContactFieldUpdate,
  ContactState,
  CrmChangeDraft,
} from "../../domain/crm.js";
import type { ContactStateSelection } from "../contact-state-selection.js";

export interface PersistContactFieldUpdates {
  readonly contactId: ContactId;
  readonly expectedContactVersion: number;
  readonly nextState: ContactState;
  readonly updates: readonly ContactFieldUpdate[];
  readonly changes: readonly CrmChangeDraft[];
  readonly idempotencyKey: string;
}

export type PersistContactFieldUpdatesResult =
  | { readonly kind: "APPLIED"; readonly state: ContactState }
  | { readonly kind: "REPLAYED"; readonly state: ContactState }
  | {
      readonly kind: "VERSION_CONFLICT";
      readonly actualContactVersion: number;
    }
  | { readonly kind: "NOT_FOUND" };

export interface CrmRepository {
  listContacts(scope: TenantScope, limit: number): Promise<readonly Contact[]>;
  getContactState(
    scope: TenantScope,
    contactId: ContactId,
    selection?: ContactStateSelection,
  ): Promise<ContactState | null>;

  persistContactFieldUpdates(
    scope: TenantScope,
    command: PersistContactFieldUpdates,
  ): Promise<PersistContactFieldUpdatesResult>;
}
