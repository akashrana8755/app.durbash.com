import { Type } from "@sinclair/typebox";
import { UuidSchema } from "@durbash/contracts";
import type {
  FastifyInstance,
  preHandlerAsyncHookHandler,
  preHandlerHookHandler,
} from "fastify";
import { applicationFailure } from "@durbash/shared";
import type { PostgresLoanWhatsappService } from "../composition/postgres-loan-whatsapp-service.js";
import { requireActor } from "../http/request-context.js";
import type {
  ActivateLoanWhatsappBinding,
  DeactivateLoanWhatsappBinding,
} from "./contracts.js";
import type { LoanWhatsappIncomingHandler } from "./incoming-handler.js";
import { verifyWhatsappWebhook } from "./webhook.js";
import type { VerifiedWhatsappMessage } from "./webhook.js";

export const LOAN_WHATSAPP_WEBHOOK_PATH = "/webhooks/loan-whatsapp/whap";
const command = {
  activationId: UuidSchema,
  contactId: Type.String({ minLength: 1, maxLength: 128 }),
  expectedBindingVersion: Type.String({ pattern: "^(0|[1-9][0-9]{0,18})$" }),
};

export function registerLoanWhatsappBindingRoutes(
  app: FastifyInstance,
  dependencies: {
    service: PostgresLoanWhatsappService;
    authenticate: preHandlerAsyncHookHandler;
    requireLoanWorkspaceWrite: preHandlerHookHandler;
  },
): void {
  const options = {
    preHandler: [
      dependencies.authenticate,
      dependencies.requireLoanWorkspaceWrite,
    ],
    bodyLimit: 4096,
  };
  app.post<{ Body: ActivateLoanWhatsappBinding }>(
    "/api/v1/loan-workspace/whatsapp/activate",
    {
      ...options,
      schema: {
        querystring: Type.Object({}, { additionalProperties: false }),
        body: Type.Object(
          {
            ...command,
            campaignId: Type.String({ minLength: 1, maxLength: 128 }),
            leadId: Type.String({ minLength: 1, maxLength: 128 }),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request) =>
      dependencies.service.activate(requireActor(request), request.body),
  );
  app.post<{ Body: DeactivateLoanWhatsappBinding }>(
    "/api/v1/loan-workspace/whatsapp/deactivate",
    {
      ...options,
      schema: {
        querystring: Type.Object({}, { additionalProperties: false }),
        body: Type.Object(command, { additionalProperties: false }),
      },
    },
    (request) =>
      dependencies.service.deactivate(requireActor(request), request.body),
  );
}

/** Encapsulated raw-body parser: signature verification sees the exact transmitted bytes. */
export function registerLoanWhatsappWebhookRoutes(
  app: FastifyInstance,
  dependencies: {
    handler: LoanWhatsappIncomingHandler;
    webhookSecret: string;
    enqueue?: (messages: readonly VerifiedWhatsappMessage[]) => Promise<void>;
  },
): void {
  void app.register((webhooks, _options, done) => {
    webhooks.removeContentTypeParser("application/json");
    webhooks.addContentTypeParser(
      "application/json",
      { parseAs: "buffer", bodyLimit: 65536 },
      (_request, body, parsed) => parsed(null, body),
    );
    webhooks.post<{ Body: Buffer }>(
      LOAN_WHATSAPP_WEBHOOK_PATH,
      {
        bodyLimit: 65536,
        onRequest: async (request) => {
          if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.ip))
            throw applicationFailure({
              code: "WHAP_LOCAL_ONLY",
              category: "AUTHORIZATION",
              retryable: false,
              safeMessage: "The simulator webhook is local only",
            });
          if (Object.keys(request.query as object).length)
            throw applicationFailure({
              code: "WHAP_QUERY_FORBIDDEN",
              category: "VALIDATION",
              retryable: false,
              safeMessage: "The webhook does not accept query parameters",
            });
        },
      },
      async (request) => {
        const signature = request.headers["x-hub-signature-256"];
        const messages = verifyWhatsappWebhook({
          rawBody: request.body,
          signature: typeof signature === "string" ? signature : undefined,
          secret: dependencies.webhookSecret,
        });
        if (dependencies.enqueue) {
          await dependencies.enqueue(messages);
          return { received: messages.length, queued: true };
        }
        const results = [];
        for (const message of messages)
          results.push(
            await dependencies.handler.receive(
              message,
              request.durbashRequestId,
              request.durbashTraceId,
            ),
          );
        return { received: messages.length, results };
      },
    );
    done();
  });
}
