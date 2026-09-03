import type { TenantScope } from "@durbash/shared";

export type IdempotencyStatus =
  | "IN_PROGRESS"
  | "SUCCEEDED"
  | "FAILED_RETRYABLE"
  | "FAILED_FINAL"
  | "RECONCILIATION_REQUIRED";

export interface IdempotencyRecord {
  readonly scope: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly status: IdempotencyStatus;
  readonly resultReference: string | null;
  readonly errorCode: string | null;
  readonly responseStatus: number | null;
  readonly responseBody: unknown;
}

export type IdempotencyReservation =
  | { readonly kind: "ACQUIRED" }
  | { readonly kind: "REPLAY"; readonly record: IdempotencyRecord }
  | { readonly kind: "CONFLICT"; readonly record: IdempotencyRecord }
  | { readonly kind: "IN_PROGRESS"; readonly record: IdempotencyRecord };

export interface IdempotencyStore {
  reserve(
    tenant: TenantScope,
    input: {
      readonly scope: string;
      readonly idempotencyKey: string;
      readonly requestHash: string;
      readonly leaseOwner: string;
      readonly leaseUntil: Date;
      readonly expiresAt: Date;
    },
  ): Promise<IdempotencyReservation>;

  complete(
    tenant: TenantScope,
    input: {
      readonly scope: string;
      readonly idempotencyKey: string;
      readonly requestHash: string;
      readonly leaseOwner: string;
      readonly status: Exclude<IdempotencyStatus, "IN_PROGRESS">;
      readonly resultReference?: string;
      readonly errorCode?: string;
      readonly responseStatus?: number;
      readonly responseBody?: unknown;
    },
  ): Promise<boolean>;
}
