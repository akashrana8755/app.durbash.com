import type { ActorContext } from "@durbash/shared";
import type { LoanMessageTemplate } from "@durbash/contracts";

export type LoanWhatsappCloudErrorCode =
  | "INVALID_CREDENTIALS"
  | "PERMISSION_DENIED"
  | "PHONE_UNAVAILABLE"
  | "TEMPLATE_UNAVAILABLE"
  | "RATE_LIMITED"
  | "PROVIDER_UNAVAILABLE"
  | "INVALID_RESPONSE"
  | "TIMEOUT"
  | "LIVE_DISABLED";

export interface LoanWhatsappCloudSettings {
  readonly revision: number;
  readonly storageAvailable: boolean;
  readonly runtimeAvailable: boolean;
  readonly eligibleCampaigns: readonly {
    readonly id: string;
    readonly name: string;
  }[];
  readonly connectionId: string | null;
  readonly accountId: string | null;
  readonly phoneNumberId: string;
  readonly wabaId: string;
  readonly appId: string;
  readonly tokenLast4: string | null;
  readonly hasAppSecret: boolean;
  readonly graphVersion: string;
  readonly webhookUrl: string | null;
  readonly validationStatus:
    "NOT_CONFIGURED" | "UNTESTED" | "CONNECTED" | "FAILED";
  readonly testedAt: string | null;
  readonly lastErrorCode: LoanWhatsappCloudErrorCode | null;
  readonly webhookVerifiedAt: string | null;
  readonly enabled: boolean;
  readonly enabledAt: string | null;
  readonly campaignIds: readonly string[];
  readonly updatedAt: string | null;
  readonly updatedBy: {
    readonly principalId: string;
    readonly displayName: string;
  } | null;
}
export interface LoanWhatsappCloudCandidate {
  readonly revision: number;
  readonly phoneNumberId: string;
  readonly wabaId: string;
  readonly appId: string;
  readonly accessToken?: string;
  readonly appSecret?: string;
}
export interface LoanWhatsappCloudReplacement extends LoanWhatsappCloudCandidate {
  readonly connectionId: string;
  readonly accessToken: string;
}
export interface LoanWhatsappCloudRevision {
  readonly revision: number;
}
export interface LoanWhatsappCloudActivation extends LoanWhatsappCloudRevision {
  readonly campaignIds: readonly string[];
}
export interface LoanWhatsappCloudTestMessage extends LoanWhatsappCloudRevision {
  readonly recipient: string;
  readonly templateName: string;
  readonly language: string;
}
/** Server-only; never serialize credentials, return them from routes, or log them. */
export interface LoanWhatsappCloudCredentials {
  readonly phoneNumberId: string;
  readonly wabaId: string;
  readonly appId: string;
  readonly accessToken: string;
  readonly appSecret: string;
  readonly graphVersion: string;
}
/** Private server runtime also resolves disabled connections for validation/webhook challenges. */
export interface LoanWhatsappCloudRuntime extends LoanWhatsappCloudCredentials {
  readonly connectionId: string;
  readonly accountId: string;
  readonly revision: number;
  readonly verifyToken: string;
  readonly enabled: boolean;
  readonly enabledAt: string | null;
  readonly campaignIds: readonly string[];
}
export interface LoanWhatsappCloudProbeResult {
  readonly success: boolean;
  readonly errorCode: LoanWhatsappCloudErrorCode | null;
  readonly providerMessageId?: string;
}
export interface LoanWhatsappCloudTemplate {
  readonly supported?: boolean;
  readonly id: string;
  readonly name: string;
  readonly language: string;
  readonly category: string;
  readonly body: string;
  readonly parameters: readonly string[];
  readonly parameterDescriptors?: readonly {
    readonly component: "BODY" | "HEADER" | "BUTTON";
    readonly parameter: string;
    readonly buttonIndex?: number;
  }[];
  readonly status?: LoanMessageTemplate["status"];
  readonly rejectionReason?: string;
  readonly header?: LoanMessageTemplate["header"];
  readonly footer?: string;
  readonly buttons?: LoanMessageTemplate["buttons"];
}
export interface LoanWhatsappCloudProvider {
  catalog?(
    credentials: LoanWhatsappCloudCredentials,
  ): Promise<readonly LoanWhatsappCloudTemplate[]>;
  submitTemplate?(
    credentials: LoanWhatsappCloudCredentials,
    template: LoanMessageTemplate,
  ): Promise<LoanWhatsappCloudTemplate>;
  uploadTemplateSample?(
    credentials: LoanWhatsappCloudCredentials,
    input: {
      readonly bytes: Uint8Array;
      readonly mimeType: string;
      readonly fileName: string;
    },
  ): Promise<{ readonly handle: string }>;
  templates?(
    credentials: LoanWhatsappCloudCredentials,
  ): Promise<readonly LoanWhatsappCloudTemplate[]>;
  validate(
    credentials: LoanWhatsappCloudCredentials,
  ): Promise<LoanWhatsappCloudProbeResult>;
  sendTest(
    credentials: LoanWhatsappCloudCredentials,
    input: Omit<LoanWhatsappCloudTestMessage, "revision">,
  ): Promise<LoanWhatsappCloudProbeResult>;
}
export interface LoanWhatsappCloudTestResult extends LoanWhatsappCloudProbeResult {
  readonly checkedAt: string;
  readonly persisted: boolean;
  readonly settings: LoanWhatsappCloudSettings;
}
export interface LoanWhatsappCloudService {
  submitTemplate(
    actor: ActorContext,
    input: { readonly templateId: string },
  ): Promise<{ readonly templateId: string; readonly updated: number }>;
  refreshTemplates(
    actor: ActorContext,
    input: { readonly templateId?: string },
  ): Promise<{ readonly templateId?: string; readonly updated: number }>;
  uploadTemplateSample(
    actor: ActorContext,
    input: {
      readonly fileName: string;
      readonly mimeType: string;
      readonly base64: string;
    },
  ): Promise<{ readonly handle: string }>;
  importTemplate(
    actor: ActorContext,
    input: LoanWhatsappCloudRevision & { readonly templateId: string },
  ): Promise<{
    readonly templateId: string;
    readonly settings: LoanWhatsappCloudSettings;
  }>;
  templates(
    actor: ActorContext,
  ): Promise<{ readonly templates: readonly LoanWhatsappCloudTemplate[] }>;
  get(actor: ActorContext): Promise<LoanWhatsappCloudSettings>;
  save(
    actor: ActorContext,
    candidate: LoanWhatsappCloudCandidate,
  ): Promise<LoanWhatsappCloudSettings>;
  replace(
    actor: ActorContext,
    candidate: LoanWhatsappCloudReplacement,
  ): Promise<LoanWhatsappCloudSettings>;
  validate(
    actor: ActorContext,
    input: LoanWhatsappCloudRevision,
  ): Promise<LoanWhatsappCloudTestResult>;
  sendTest(
    actor: ActorContext,
    input: LoanWhatsappCloudTestMessage,
  ): Promise<LoanWhatsappCloudTestResult>;
  activate(
    actor: ActorContext,
    input: LoanWhatsappCloudActivation,
  ): Promise<LoanWhatsappCloudSettings>;
  deactivate(
    actor: ActorContext,
    input: LoanWhatsappCloudRevision,
  ): Promise<LoanWhatsappCloudSettings>;
  revealVerifyToken(
    actor: ActorContext,
  ): Promise<{ readonly verifyToken: string; readonly revision: number }>;
  resolveForRuntime(
    actor: ActorContext,
  ): Promise<LoanWhatsappCloudRuntime | undefined>;
  /** Exact identity lookup; retired connections can authenticate receipts but never dispatch. */
  resolveForWebhook(
    actor: ActorContext,
    connectionId: string,
  ): Promise<LoanWhatsappCloudRuntime | undefined>;
  /** Called only after the server verifies Meta's challenge for this exact runtime revision. */
  markWebhookVerified(
    actor: ActorContext,
    input: { readonly connectionId: string; readonly revision: number },
  ): Promise<boolean>;
}
