import {
  applicationFailure,
  type RequestId,
  type TraceId,
} from "@durbash/shared";

import {
  normalizeTwilioDeliveryEvent,
  normalizeTwilioInboundSms,
  parseTwilioForm,
  TWILIO_SMS_INBOUND_PATH,
  TWILIO_SMS_STATUS_PATH,
  validateTwilioSignature,
  type NormalizedTwilioDeliveryEvent,
  type NormalizedTwilioInboundSms,
} from "./twilio-sms.js";

export interface TwilioWebhookRequestContext {
  readonly requestId: RequestId;
  readonly traceId: TraceId;
}

export interface TwilioWebhookRequest extends TwilioWebhookRequestContext {
  readonly rawBody: string;
  readonly signature: string;
}

export interface TwilioDeliveryStatusWebhookRequest extends TwilioWebhookRequest {
  readonly deliveryAttemptId: string;
}

export interface TwilioWebhookResult {
  /** True only when the provider event was an exact replay. */
  readonly replayed: boolean;
  /** IGNORED is a successfully retained event that intentionally caused no mutation. */
  readonly outcome: "PROCESSED" | "IGNORED";
}

/**
 * Persistence boundary for already authenticated and normalized provider data.
 * Implementations must resolve the server-owned binding and make all resulting
 * tenant writes in one transaction.
 */
export interface TwilioWebhookPersistence {
  persistInbound(
    event: NormalizedTwilioInboundSms,
    context: TwilioWebhookRequestContext,
  ): Promise<TwilioWebhookResult>;

  persistDeliveryStatus(
    deliveryAttemptId: string,
    event: NormalizedTwilioDeliveryEvent,
    context: TwilioWebhookRequestContext,
  ): Promise<TwilioWebhookResult>;
}

export interface TwilioWebhookVerificationConfig {
  readonly accountSid: string;
  readonly webhookAuthToken: string;
  readonly webhookBaseUrl: string;
}

/**
 * Public channel boundary. It deliberately authenticates the complete form
 * before normalizing or handing any provider-controlled routing data to the
 * persistence layer.
 */
export class SignedTwilioWebhookService {
  private readonly accountSid: string;
  private readonly webhookAuthToken: string;
  private readonly inboundCanonicalUrl: string;
  private readonly statusCanonicalUrl: string;

  constructor(
    config: TwilioWebhookVerificationConfig,
    private readonly persistence: TwilioWebhookPersistence,
  ) {
    const accountSid = config.accountSid;
    const webhookAuthToken = config.webhookAuthToken;
    const webhookBaseUrl = config.webhookBaseUrl;
    if (
      typeof accountSid !== "string" ||
      !/^AC[0-9A-Fa-f]{32}$/u.test(accountSid) ||
      typeof webhookAuthToken !== "string" ||
      webhookAuthToken.length < 16 ||
      typeof webhookBaseUrl !== "string" ||
      !isCanonicalHttpsBaseUrl(webhookBaseUrl)
    ) {
      throw applicationFailure({
        code: "CHANNEL_WEBHOOK_CONFIG_INVALID",
        category: "INTERNAL",
        retryable: false,
        safeMessage: "The channel webhook configuration is invalid",
      });
    }
    this.accountSid = accountSid;
    this.webhookAuthToken = webhookAuthToken;
    this.inboundCanonicalUrl = `${webhookBaseUrl}${TWILIO_SMS_INBOUND_PATH}`;
    this.statusCanonicalUrl = `${webhookBaseUrl}${TWILIO_SMS_STATUS_PATH}`;
  }

  async receiveInbound(
    input: TwilioWebhookRequest,
  ): Promise<TwilioWebhookResult> {
    const request = snapshotRequest(input);
    const context = requestContext(request);
    const form = this.authenticate(
      request.rawBody,
      request.signature,
      this.inboundCanonicalUrl,
    );
    const event = normalizeTwilioInboundSms(form);
    this.assertConfiguredAccount(event.providerAccountId);
    return await this.persistence.persistInbound(event, context);
  }

  async receiveDeliveryStatus(
    input: TwilioDeliveryStatusWebhookRequest,
  ): Promise<TwilioWebhookResult> {
    const request = snapshotRequest(input);
    const context = requestContext(request);
    const deliveryAttemptId = requireDeliveryAttemptId(input.deliveryAttemptId);
    const form = this.authenticate(
      request.rawBody,
      request.signature,
      `${this.statusCanonicalUrl}/${deliveryAttemptId}`,
    );
    const event = normalizeTwilioDeliveryEvent(form);
    this.assertConfiguredAccount(event.providerAccountId);
    return await this.persistence.persistDeliveryStatus(
      deliveryAttemptId,
      event,
      context,
    );
  }

  private authenticate(
    rawBody: string,
    signature: string,
    canonicalUrl: string,
  ) {
    const form = parseTwilioForm(rawBody);
    if (
      !validateTwilioSignature({
        authToken: this.webhookAuthToken,
        signature,
        canonicalUrl,
        form,
      })
    ) {
      throw webhookAuthenticationFailure();
    }
    return form;
  }

  private assertConfiguredAccount(providerAccountId: string): void {
    if (providerAccountId !== this.accountSid) {
      throw webhookAuthenticationFailure();
    }
  }
}

function snapshotRequest(input: TwilioWebhookRequest): TwilioWebhookRequest {
  const rawBody = input.rawBody;
  const signature = input.signature;
  const requestId = input.requestId;
  const traceId = input.traceId;
  if (
    typeof rawBody !== "string" ||
    typeof signature !== "string" ||
    typeof requestId !== "string" ||
    typeof traceId !== "string"
  ) {
    throw applicationFailure({
      code: "CHANNEL_WEBHOOK_INVALID",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The webhook request is invalid",
    });
  }
  return Object.freeze({ rawBody, signature, requestId, traceId });
}

function requestContext(
  input: TwilioWebhookRequest,
): TwilioWebhookRequestContext {
  return Object.freeze({
    requestId: input.requestId,
    traceId: input.traceId,
  });
}

function requireDeliveryAttemptId(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      value,
    )
  ) {
    throw applicationFailure({
      code: "CHANNEL_WEBHOOK_INVALID",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The webhook request is invalid",
    });
  }
  return value;
}

function webhookAuthenticationFailure(): Error {
  return applicationFailure({
    code: "CHANNEL_WEBHOOK_AUTHENTICATION_FAILED",
    // AUTHORIZATION intentionally produces 403 without a Bearer challenge.
    category: "AUTHORIZATION",
    retryable: false,
    safeMessage: "Webhook authentication failed",
  });
}

function isCanonicalHttpsBaseUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return false;
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/u, "") || "/";
  const canonical = parsed.toString();
  const withoutTrailingSlash = canonical.endsWith("/")
    ? canonical.slice(0, -1)
    : canonical;
  return value === withoutTrailingSlash;
}
