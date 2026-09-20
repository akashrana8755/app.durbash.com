import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { applicationFailure, sha256 } from "@durbash/shared";

export const TWILIO_SMS_INBOUND_PATH = "/webhooks/v1/twilio/sms/inbound";
export const TWILIO_SMS_STATUS_PATH = "/webhooks/v1/twilio/sms/status";
export const TWILIO_SMS_DELIVERY_QUEUE_PREFIX = "channel-delivery.twilio-sms.";

const ACCOUNT_SID_PATTERN = /^AC[0-9a-fA-F]{32}$/u;
const API_KEY_SID_PATTERN = /^SK[0-9a-fA-F]{32}$/u;
const MESSAGE_SID_PATTERN = /^SM[0-9a-fA-F]{32}$/u;
const E164_PATTERN = /^\+[1-9][0-9]{7,14}$/u;
const DELIVERY_ATTEMPT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const PARAMETER_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/u;
const MAX_FORM_PARAMETERS = 128;
const MAX_PARAMETER_VALUE_BYTES = 32_768;
export const TWILIO_SMS_MAX_TEXT_BYTES = 8_192;

export type TwilioFormValue = string | readonly string[];
export type TwilioForm = Readonly<Record<string, TwilioFormValue>>;

export interface NormalizedTwilioInboundSms {
  readonly provider: "TWILIO";
  readonly eventKind: "INBOUND_MESSAGE";
  readonly providerAccountId: string;
  readonly providerEventKey: string;
  readonly providerMessageId: string;
  readonly fromAddress: string;
  readonly toAddress: string;
  readonly text: string;
  readonly payloadFingerprint: string;
}

export type TwilioDeliveryStatus =
  | "accepted"
  | "scheduled"
  | "queued"
  | "sending"
  | "sent"
  | "delivered"
  | "read"
  | "undelivered"
  | "failed"
  | "canceled";

export type MessageDeliveryStatus =
  | "PENDING"
  | "SENDING"
  | "SENT"
  | "DELIVERED"
  | "READ"
  | "FAILED"
  | "SUPPRESSED"
  | "CANCELLED"
  | "RECONCILIATION_REQUIRED";

export interface DeliveryTransition {
  readonly outcome: "APPLIED" | "IGNORED_STALE";
  readonly nextStatus: MessageDeliveryStatus;
}

export interface NormalizedTwilioDeliveryEvent {
  readonly provider: "TWILIO";
  readonly eventKind: "DELIVERY_STATUS";
  readonly providerAccountId: string;
  readonly providerEventKey: string;
  readonly providerMessageId: string;
  readonly fromAddress: string;
  readonly toAddress: string | null;
  readonly providerStatus: TwilioDeliveryStatus;
  readonly errorCode: string | null;
  readonly payloadFingerprint: string;
}

export function parseTwilioForm(rawBody: string): TwilioForm {
  if (rawBody.length === 0 || rawBody.includes("\0")) {
    throw invalidWebhook("The webhook form body is invalid");
  }
  const params = new URLSearchParams(rawBody);
  const values = new Map<string, string[]>();
  let count = 0;
  for (const [name, value] of params) {
    count += 1;
    if (count > MAX_FORM_PARAMETERS || !PARAMETER_NAME_PATTERN.test(name)) {
      throw invalidWebhook("The webhook form parameters are invalid");
    }
    if (Buffer.byteLength(value, "utf8") > MAX_PARAMETER_VALUE_BYTES) {
      throw invalidWebhook("A webhook form parameter is too large");
    }
    const existing = values.get(name);
    if (existing === undefined) values.set(name, [value]);
    else existing.push(value);
  }
  if (count === 0) throw invalidWebhook("The webhook form body is invalid");

  return Object.freeze(
    Object.fromEntries(
      [...values].map(([name, entries]) => [
        name,
        entries.length === 1 ? entries[0]! : Object.freeze([...entries]),
      ]),
    ),
  );
}

/**
 * Twilio signs the exact configured URL followed by every form parameter,
 * sorted by name. Duplicate values are de-duplicated and sorted, matching the
 * provider helper-library contract. The caller must supply a canonical URL;
 * forwarded host/protocol headers are deliberately ignored.
 */
export function validateTwilioSignature(input: {
  readonly authToken: string;
  readonly signature: string;
  readonly canonicalUrl: string;
  readonly form: TwilioForm;
}): boolean {
  if (input.signature.length === 0 || input.signature.length > 256)
    return false;
  const data = Object.keys(input.form)
    .sort()
    .reduce(
      (accumulator, name) =>
        accumulator + signedParameter(name, input.form[name]!),
      input.canonicalUrl,
    );
  const expected = createHmac("sha1", input.authToken)
    .update(data, "utf8")
    .digest();
  let received: Buffer;
  try {
    received = Buffer.from(input.signature, "base64");
  } catch {
    return false;
  }
  return (
    received.length === expected.length && timingSafeEqual(received, expected)
  );
}

export function createTwilioTestSignature(input: {
  readonly authToken: string;
  readonly canonicalUrl: string;
  readonly form: TwilioForm;
}): string {
  const data = Object.keys(input.form)
    .sort()
    .reduce(
      (accumulator, name) =>
        accumulator + signedParameter(name, input.form[name]!),
      input.canonicalUrl,
    );
  return createHmac("sha1", input.authToken)
    .update(data, "utf8")
    .digest("base64");
}

export function normalizeTwilioInboundSms(
  form: TwilioForm,
): NormalizedTwilioInboundSms {
  const providerAccountId = requireScalar(form, "AccountSid");
  const providerMessageId = requireScalar(form, "MessageSid");
  const fromAddress = requireScalar(form, "From");
  const toAddress = requireScalar(form, "To");
  const text = requireScalar(form, "Body");
  const numMedia = optionalScalar(form, "NumMedia") ?? "0";
  requirePattern(providerAccountId, ACCOUNT_SID_PATTERN, "account identifier");
  requirePattern(providerMessageId, MESSAGE_SID_PATTERN, "message identifier");
  requirePattern(fromAddress, E164_PATTERN, "sender address");
  requirePattern(toAddress, E164_PATTERN, "destination address");
  if (numMedia !== "0") {
    throw unsupportedWebhook(
      "Media messages are not supported by this channel",
    );
  }
  if (
    text.trim().length === 0 ||
    Buffer.byteLength(text, "utf8") > TWILIO_SMS_MAX_TEXT_BYTES
  ) {
    throw invalidWebhook("The inbound SMS text is invalid");
  }
  const fingerprint = normalizedFingerprint({
    providerAccountId,
    providerMessageId,
    fromAddress,
    toAddress,
    text,
    numMedia,
  });
  return Object.freeze({
    provider: "TWILIO",
    eventKind: "INBOUND_MESSAGE",
    providerAccountId,
    providerEventKey: providerMessageId,
    providerMessageId,
    fromAddress,
    toAddress,
    text,
    payloadFingerprint: fingerprint,
  });
}

export function normalizeTwilioDeliveryEvent(
  form: TwilioForm,
): NormalizedTwilioDeliveryEvent {
  const providerAccountId = requireScalar(form, "AccountSid");
  const providerMessageId = requireScalar(form, "MessageSid");
  const fromAddress = requireScalar(form, "From");
  const toAddress = optionalScalar(form, "To");
  const providerStatus = requireScalar(form, "MessageStatus");
  const errorCode = optionalScalar(form, "ErrorCode");
  requirePattern(providerAccountId, ACCOUNT_SID_PATTERN, "account identifier");
  requirePattern(providerMessageId, MESSAGE_SID_PATTERN, "message identifier");
  requirePattern(fromAddress, E164_PATTERN, "sender address");
  if (toAddress !== null) {
    requirePattern(toAddress, E164_PATTERN, "destination address");
  }
  if (!isTwilioDeliveryStatus(providerStatus)) {
    throw unsupportedWebhook("The delivery status is not supported");
  }
  if (errorCode !== null && !/^[0-9]{3,10}$/u.test(errorCode)) {
    throw invalidWebhook("The provider error code is invalid");
  }
  const fingerprint = normalizedFingerprint({
    providerAccountId,
    providerMessageId,
    fromAddress,
    toAddress,
    providerStatus,
    errorCode,
  });
  return Object.freeze({
    provider: "TWILIO",
    eventKind: "DELIVERY_STATUS",
    providerAccountId,
    providerEventKey: `${providerMessageId}:${providerStatus}:${errorCode ?? "none"}`,
    providerMessageId,
    fromAddress,
    toAddress,
    providerStatus,
    errorCode,
    payloadFingerprint: fingerprint,
  });
}

export function applyTwilioDeliveryStatus(
  current: MessageDeliveryStatus,
  providerStatus: TwilioDeliveryStatus,
): DeliveryTransition {
  // Twilio cannot receive the callback URL until after the worker has durably
  // committed SENDING. A callback against a PENDING attempt is therefore not
  // evidence of this send and must never attach a provider Message SID.
  if (current === "PENDING") {
    return { outcome: "IGNORED_STALE", nextStatus: current };
  }
  if (["READ", "FAILED", "SUPPRESSED", "CANCELLED"].includes(current)) {
    return { outcome: "IGNORED_STALE", nextStatus: current };
  }
  const target = mapProviderDeliveryStatus(providerStatus);
  if (current === "DELIVERED") {
    return target === "READ"
      ? { outcome: "APPLIED", nextStatus: "READ" }
      : { outcome: "IGNORED_STALE", nextStatus: current };
  }
  if (target === "FAILED" || target === "CANCELLED") {
    return { outcome: "APPLIED", nextStatus: target };
  }
  if (current === "RECONCILIATION_REQUIRED") {
    return { outcome: "APPLIED", nextStatus: target };
  }
  const rank: Readonly<Record<MessageDeliveryStatus, number>> = {
    PENDING: 0,
    SENDING: 1,
    SENT: 2,
    DELIVERED: 3,
    READ: 4,
    FAILED: 5,
    SUPPRESSED: 5,
    CANCELLED: 5,
    RECONCILIATION_REQUIRED: 1,
  };
  return rank[target] > rank[current]
    ? { outcome: "APPLIED", nextStatus: target }
    : { outcome: "IGNORED_STALE", nextStatus: current };
}

export interface TwilioSmsSendRequest {
  readonly deliveryAttemptId: string;
  readonly fromAddress: string;
  readonly toAddress: string;
  readonly text: string;
  readonly attemptNumber: number;
}

/**
 * Routes delivery work only to the worker installation holding the matching
 * non-secret account/key identifiers and service identity. Hashing keeps those
 * identifiers out of infrastructure queue names and log dimensions.
 */
export function twilioSmsDeliveryQueueName(input: {
  readonly accountSid: string;
  readonly apiKeySid: string;
  readonly servicePrincipalId: string;
}): string {
  if (
    !ACCOUNT_SID_PATTERN.test(input.accountSid) ||
    !API_KEY_SID_PATTERN.test(input.apiKeySid) ||
    !DELIVERY_ATTEMPT_ID_PATTERN.test(input.servicePrincipalId)
  ) {
    throw channelConfigurationFailure();
  }
  return `${TWILIO_SMS_DELIVERY_QUEUE_PREFIX}${sha256({
    accountSid: input.accountSid,
    apiKeySid: input.apiKeySid,
    servicePrincipalId: input.servicePrincipalId.toLowerCase(),
  })}`;
}

export type TwilioSmsSendResult =
  | {
      readonly kind: "ACCEPTED";
      readonly providerMessageId: string;
      readonly providerStatus: TwilioDeliveryStatus;
      readonly providerRequestId: string | null;
    }
  | {
      readonly kind: "DEFINITE_FAILURE";
      readonly errorCode: string;
      readonly retryable: boolean;
      readonly httpStatus: number;
      readonly providerRequestId: string | null;
    }
  | {
      readonly kind: "AMBIGUOUS";
      readonly errorCode: "TWILIO_RESPONSE_INVALID" | "TWILIO_SEND_AMBIGUOUS";
      readonly providerRequestId: string | null;
    };

export interface TwilioSmsTransportConfig {
  readonly accountSid: string;
  readonly apiKeySid: string;
  readonly apiKeySecret: string;
  readonly webhookBaseUrl: string;
  readonly invocationTimeoutMs: number;
  readonly maxResponseBytes: number;
}

export type ChannelFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export class TwilioSmsTransport {
  private readonly config: Readonly<TwilioSmsTransportConfig>;

  constructor(
    config: TwilioSmsTransportConfig,
    private readonly fetchImplementation: ChannelFetch = fetch,
  ) {
    const snapshot = Object.freeze({
      accountSid: config.accountSid,
      apiKeySid: config.apiKeySid,
      apiKeySecret: config.apiKeySecret,
      webhookBaseUrl: config.webhookBaseUrl,
      invocationTimeoutMs: config.invocationTimeoutMs,
      maxResponseBytes: config.maxResponseBytes,
    });
    if (
      !ACCOUNT_SID_PATTERN.test(snapshot.accountSid) ||
      !API_KEY_SID_PATTERN.test(snapshot.apiKeySid) ||
      !isBoundedProviderSecret(snapshot.apiKeySecret) ||
      !isCanonicalHttpsBaseUrl(snapshot.webhookBaseUrl) ||
      !Number.isSafeInteger(snapshot.invocationTimeoutMs) ||
      snapshot.invocationTimeoutMs < 100 ||
      snapshot.invocationTimeoutMs > 30_000 ||
      !Number.isSafeInteger(snapshot.maxResponseBytes) ||
      snapshot.maxResponseBytes < 1_024 ||
      snapshot.maxResponseBytes > 262_144
    ) {
      throw channelConfigurationFailure();
    }
    this.config = snapshot;
  }

  async send(
    request: TwilioSmsSendRequest,
    parentSignal?: AbortSignal,
  ): Promise<TwilioSmsSendResult> {
    const deliveryAttemptId = request.deliveryAttemptId;
    const fromAddress = request.fromAddress;
    const toAddress = request.toAddress;
    const text = request.text;
    const attemptNumber = request.attemptNumber;
    requirePattern(
      deliveryAttemptId,
      DELIVERY_ATTEMPT_ID_PATTERN,
      "delivery attempt identifier",
    );
    requirePattern(fromAddress, E164_PATTERN, "sender address");
    requirePattern(toAddress, E164_PATTERN, "destination address");
    if (
      text.trim().length === 0 ||
      Buffer.byteLength(text, "utf8") > TWILIO_SMS_MAX_TEXT_BYTES
    ) {
      throw invalidWebhook("The outbound SMS text is invalid");
    }
    if (!Number.isSafeInteger(attemptNumber) || attemptNumber < 1) {
      throw invalidWebhook("The delivery attempt number is invalid");
    }

    const abort = new AbortController();
    const onParentAbort = (): void => abort.abort(parentSignal?.reason);
    if (parentSignal?.aborted === true) onParentAbort();
    else parentSignal?.addEventListener("abort", onParentAbort, { once: true });
    const timeout = setTimeout(
      () => abort.abort(new Error("Twilio invocation timeout")),
      this.config.invocationTimeoutMs,
    );
    timeout.unref();

    const body = new URLSearchParams({
      To: toAddress,
      From: fromAddress,
      Body: text,
      StatusCallback: `${this.config.webhookBaseUrl}${TWILIO_SMS_STATUS_PATH}/${deliveryAttemptId}`,
    });
    let response: Response;
    try {
      response = await this.fetchImplementation(
        `https://api.twilio.com/2010-04-01/Accounts/${this.config.accountSid}/Messages.json`,
        {
          method: "POST",
          redirect: "error",
          headers: {
            authorization: `Basic ${Buffer.from(
              `${this.config.apiKeySid}:${this.config.apiKeySecret}`,
              "utf8",
            ).toString("base64")}`,
            "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
            accept: "application/json",
          },
          body: body.toString(),
          signal: abort.signal,
        },
      );
      const providerRequestId = boundedProviderRequestId(
        response.headers.get("twilio-request-id") ??
          response.headers.get("x-twilio-request-id") ??
          response.headers.get("request-id"),
      );
      let responseBody:
        | { readonly kind: "OK"; readonly text: string }
        | { readonly kind: "TOO_LARGE" };
      try {
        responseBody = await readBoundedResponse(
          response,
          this.config.maxResponseBytes,
        );
      } catch {
        if (!response.ok)
          return classifyHttpFailure(response.status, providerRequestId, "");
        return {
          kind: "AMBIGUOUS",
          errorCode: "TWILIO_SEND_AMBIGUOUS",
          providerRequestId,
        };
      }
      if (responseBody.kind === "TOO_LARGE") {
        return {
          kind: "AMBIGUOUS",
          errorCode: "TWILIO_RESPONSE_INVALID",
          providerRequestId,
        };
      }
      if (!response.ok) {
        return classifyHttpFailure(
          response.status,
          providerRequestId,
          responseBody.text,
        );
      }
      let decoded: unknown;
      try {
        decoded = JSON.parse(responseBody.text);
      } catch {
        decoded = null;
      }
      if (!isRecord(decoded)) {
        return {
          kind: "AMBIGUOUS",
          errorCode: "TWILIO_RESPONSE_INVALID",
          providerRequestId,
        };
      }
      const providerMessageId = decoded["sid"];
      const providerStatus = decoded["status"];
      if (
        typeof providerMessageId !== "string" ||
        !MESSAGE_SID_PATTERN.test(providerMessageId) ||
        typeof providerStatus !== "string" ||
        !isTwilioSynchronousAcceptanceStatus(providerStatus)
      ) {
        return {
          kind: "AMBIGUOUS",
          errorCode: "TWILIO_RESPONSE_INVALID",
          providerRequestId,
        };
      }
      return {
        kind: "ACCEPTED",
        providerMessageId,
        providerStatus,
        providerRequestId,
      };
    } catch {
      return {
        kind: "AMBIGUOUS",
        errorCode: "TWILIO_SEND_AMBIGUOUS",
        providerRequestId: null,
      };
    } finally {
      clearTimeout(timeout);
      parentSignal?.removeEventListener("abort", onParentAbort);
    }
  }
}

function classifyHttpFailure(
  httpStatus: number,
  providerRequestId: string | null,
  responseBody: string,
): TwilioSmsSendResult {
  if (httpStatus === 408 || httpStatus >= 500) {
    return {
      kind: "AMBIGUOUS",
      errorCode: "TWILIO_SEND_AMBIGUOUS",
      providerRequestId,
    };
  }
  return {
    kind: "DEFINITE_FAILURE",
    errorCode: safeProviderErrorCode(responseBody, httpStatus),
    retryable: httpStatus === 429,
    httpStatus,
    providerRequestId,
  };
}

function signedParameter(name: string, value: TwilioFormValue): string {
  const values = Array.isArray(value)
    ? [...new Set(value)].sort()
    : [value as string];
  return values.map((entry) => `${name}${entry}`).join("");
}

function requireScalar(form: TwilioForm, name: string): string {
  const value = form[name];
  if (typeof value !== "string" || value.length === 0) {
    throw invalidWebhook(`The webhook ${name} field is invalid`);
  }
  return value;
}

function optionalScalar(form: TwilioForm, name: string): string | null {
  const value = form[name];
  if (value === undefined || value === "") return null;
  if (typeof value !== "string") {
    throw invalidWebhook(`The webhook ${name} field is invalid`);
  }
  return value;
}

function requirePattern(value: string, pattern: RegExp, name: string): void {
  if (!pattern.test(value))
    throw invalidWebhook(`The provider ${name} is invalid`);
}

function normalizedFingerprint(
  value: Readonly<Record<string, unknown>>,
): string {
  return sha256(value);
}

function isTwilioDeliveryStatus(value: string): value is TwilioDeliveryStatus {
  return new Set<string>([
    "accepted",
    "scheduled",
    "queued",
    "sending",
    "sent",
    "delivered",
    "read",
    "undelivered",
    "failed",
    "canceled",
  ]).has(value);
}

function isTwilioSynchronousAcceptanceStatus(
  value: string,
): value is TwilioDeliveryStatus {
  return new Set<string>([
    "accepted",
    "scheduled",
    "queued",
    "sending",
    "sent",
  ]).has(value);
}

function mapProviderDeliveryStatus(
  providerStatus: TwilioDeliveryStatus,
): MessageDeliveryStatus {
  switch (providerStatus) {
    case "accepted":
    case "scheduled":
    case "queued":
    case "sending":
    case "sent":
      return "SENT";
    case "delivered":
      return "DELIVERED";
    case "read":
      return "READ";
    case "undelivered":
    case "failed":
      return "FAILED";
    case "canceled":
      return "CANCELLED";
  }
}

async function readBoundedResponse(
  response: Response,
  maximumBytes: number,
): Promise<
  | { readonly kind: "OK"; readonly text: string }
  | { readonly kind: "TOO_LARGE" }
> {
  const declared = response.headers.get("content-length");
  if (
    declared !== null &&
    /^\d+$/u.test(declared) &&
    Number(declared) > maximumBytes
  ) {
    await response.body?.cancel();
    return { kind: "TOO_LARGE" };
  }
  if (response.body === null) return { kind: "OK", text: "" };
  const reader: ReadableStreamDefaultReader<Uint8Array> =
    response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > maximumBytes) {
      await reader.cancel();
      return { kind: "TOO_LARGE" };
    }
    chunks.push(chunk.value);
  }
  return {
    kind: "OK",
    text: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString(
      "utf8",
    ),
  };
}

function safeProviderErrorCode(
  responseBody: string,
  httpStatus: number,
): string {
  try {
    const decoded: unknown = JSON.parse(responseBody);
    if (isRecord(decoded)) {
      const code = decoded["code"];
      if (
        (typeof code === "string" || typeof code === "number") &&
        /^[A-Za-z0-9_.-]{1,64}$/u.test(String(code))
      ) {
        return `TWILIO_${String(code).toUpperCase().replace(/[.-]/gu, "_")}`;
      }
    }
  } catch {
    // The body is deliberately not exposed; HTTP status is sufficient evidence.
  }
  return `TWILIO_HTTP_${httpStatus}`;
}

function isBoundedProviderSecret(value: string): boolean {
  if (value.length < 16 || value.length > 4_096) return false;
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (
      codePoint === undefined ||
      codePoint <= 31 ||
      codePoint === 127 ||
      /\s/u.test(character)
    ) {
      return false;
    }
  }
  return true;
}

function boundedProviderRequestId(value: string | null): string | null {
  if (value === null || value.length === 0 || value.length > 128) return null;
  return /^[A-Za-z0-9_.:/-]+$/u.test(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function channelConfigurationFailure(): Error {
  return applicationFailure({
    code: "CHANNEL_PROVIDER_CONFIG_INVALID",
    category: "INTERNAL",
    retryable: false,
    safeMessage: "The SMS provider configuration is invalid",
  });
}

function invalidWebhook(message: string): Error {
  return applicationFailure({
    code: "CHANNEL_WEBHOOK_INVALID",
    category: "VALIDATION",
    retryable: false,
    safeMessage: message,
  });
}

function unsupportedWebhook(message: string): Error {
  return applicationFailure({
    code: "CHANNEL_WEBHOOK_UNSUPPORTED",
    category: "VALIDATION",
    retryable: false,
    safeMessage: message,
  });
}

export function fingerprintTwilioRawBody(rawBody: string): string {
  return createHash("sha256").update(rawBody, "utf8").digest("hex");
}
