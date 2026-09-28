import type { ActorContext } from "@durbash/shared";
export type LoanAiProviderErrorCode =
  | "INVALID_KEY"
  | "MODEL_UNAVAILABLE"
  | "RATE_LIMITED"
  | "PROVIDER_UNAVAILABLE"
  | "INVALID_RESPONSE"
  | "TIMEOUT"
  | "LIVE_DISABLED"
  | "NOT_CONFIGURED";
export interface LoanAiProviderSettings {
  readonly revision: number;
  readonly storageAvailable: boolean;
  readonly source: "workspace" | "environment" | "none";
  readonly keyLast4: string | null;
  readonly conversationModel: string;
  readonly documentModel: string;
  readonly allowedModels: readonly string[];
  readonly connectionStatus:
    "NOT_CONFIGURED" | "UNTESTED" | "CONNECTED" | "FAILED";
  readonly testedAt: string | null;
  readonly lastErrorCode: LoanAiProviderErrorCode | null;
  readonly updatedAt: string | null;
  readonly updatedBy: {
    readonly principalId: string;
    readonly displayName: string;
  } | null;
}
export interface LoanAiProviderCandidate {
  readonly revision: number;
  readonly conversationModel: string;
  readonly documentModel: string;
  readonly apiKey?: string;
}
/** Server-only: never serialize runtime credentials or include them in logs. */
export interface LoanAiRuntimeCredentials {
  readonly apiKey: string;
  readonly conversationModel: string;
  readonly documentModel: string;
}
export interface LoanAiProviderTestResult {
  readonly success: boolean;
  readonly checkedAt: string;
  readonly errorCode: LoanAiProviderErrorCode | null;
  readonly persisted: boolean;
  readonly settings: LoanAiProviderSettings;
}
export interface LoanAiProviderService {
  get(actor: ActorContext): Promise<LoanAiProviderSettings>;
  save(
    actor: ActorContext,
    candidate: LoanAiProviderCandidate,
  ): Promise<LoanAiProviderSettings>;
  test(
    actor: ActorContext,
    candidate: LoanAiProviderCandidate,
  ): Promise<LoanAiProviderTestResult>;
  resolveForRuntime(
    actor: ActorContext,
  ): Promise<LoanAiRuntimeCredentials | undefined>;
}
