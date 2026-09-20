import type { FastifyInstance } from "fastify";
import { Type } from "@sinclair/typebox";

import { applicationFailure } from "@durbash/shared";

import {
  TWILIO_SMS_INBOUND_PATH,
  TWILIO_SMS_STATUS_PATH,
  type SignedTwilioWebhookService,
} from "../../channel/index.js";

const EMPTY_TWIML =
  '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';
const DEFAULT_WEBHOOK_BODY_LIMIT_BYTES = 65_536;
const DeliveryStatusParamsSchema = Type.Object(
  { deliveryAttemptId: Type.String({ format: "uuid" }) },
  { additionalProperties: false },
);

export interface ChannelWebhookRouteDependencies {
  readonly service: Pick<
    SignedTwilioWebhookService,
    "receiveInbound" | "receiveDeliveryStatus"
  >;
  readonly bodyLimitBytes?: number;
}

/**
 * Registers an encapsulated form parser so provider form bodies remain raw for
 * signature verification and no other application route accepts this media
 * type as a side effect.
 */
export function registerChannelWebhookRoutes(
  app: FastifyInstance,
  dependencies: ChannelWebhookRouteDependencies,
): void {
  const bodyLimitBytes =
    dependencies.bodyLimitBytes ?? DEFAULT_WEBHOOK_BODY_LIMIT_BYTES;
  if (
    !Number.isSafeInteger(bodyLimitBytes) ||
    bodyLimitBytes < 1024 ||
    bodyLimitBytes > DEFAULT_WEBHOOK_BODY_LIMIT_BYTES
  ) {
    throw new Error("The channel webhook body limit is invalid");
  }

  void app.register((webhooks, _options, done) => {
    webhooks.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string", bodyLimit: bodyLimitBytes },
      (_request, body, parseDone) => parseDone(null, body),
    );

    webhooks.post<{ Body: string }>(
      TWILIO_SMS_INBOUND_PATH,
      { onRequest: requireFormContentType },
      async (request, reply) => {
        rejectQuery(request.query);
        const signature = requireSignature(
          request.headers["x-twilio-signature"],
        );
        await dependencies.service.receiveInbound({
          rawBody: requireRawBody(request.body),
          signature,
          requestId: request.durbashRequestId,
          traceId: request.durbashTraceId,
        });
        return reply
          .status(200)
          .type("application/xml; charset=utf-8")
          .send(EMPTY_TWIML);
      },
    );

    webhooks.post<{
      Body: string;
      Params: { deliveryAttemptId: string };
    }>(
      `${TWILIO_SMS_STATUS_PATH}/:deliveryAttemptId`,
      {
        onRequest: requireFormContentType,
        schema: { params: DeliveryStatusParamsSchema },
      },
      async (request, reply) => {
        rejectQuery(request.query);
        const signature = requireSignature(
          request.headers["x-twilio-signature"],
        );
        await dependencies.service.receiveDeliveryStatus({
          deliveryAttemptId: request.params.deliveryAttemptId,
          rawBody: requireRawBody(request.body),
          signature,
          requestId: request.durbashRequestId,
          traceId: request.durbashTraceId,
        });
        return reply
          .status(200)
          .type("application/xml; charset=utf-8")
          .send(EMPTY_TWIML);
      },
    );

    done();
  });
}

function requireSignature(
  value: string | readonly string[] | undefined,
): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    throw applicationFailure({
      code: "CHANNEL_WEBHOOK_AUTHENTICATION_FAILED",
      category: "AUTHORIZATION",
      retryable: false,
      safeMessage: "Webhook authentication failed",
    });
  }
  return value;
}

function requireRawBody(value: unknown): string {
  if (typeof value !== "string") {
    throw applicationFailure({
      code: "CHANNEL_WEBHOOK_INVALID",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "The webhook request is invalid",
    });
  }
  return value;
}

function rejectQuery(value: unknown): void {
  if (
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).length > 0
  ) {
    throw applicationFailure({
      code: "QUERY_PARAMETERS_NOT_ALLOWED",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "Query parameters are not allowed",
    });
  }
}

async function requireFormContentType(request: {
  readonly headers: Readonly<Record<string, unknown>>;
}): Promise<void> {
  const value = request.headers["content-type"];
  if (
    typeof value !== "string" ||
    !/^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/iu.test(
      value,
    )
  ) {
    const failure = new Error("Unsupported Media Type") as Error & {
      statusCode: number;
    };
    failure.statusCode = 415;
    throw failure;
  }
}
