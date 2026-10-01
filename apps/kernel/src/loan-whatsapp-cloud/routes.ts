import { Type } from "@sinclair/typebox";
import type { FastifyInstance, preHandlerAsyncHookHandler } from "fastify";
import { requireActor } from "../http/request-context.js";
import type {
  LoanWhatsappCloudActivation,
  LoanWhatsappCloudCandidate,
  LoanWhatsappCloudRevision,
  LoanWhatsappCloudReplacement,
  LoanWhatsappCloudService,
  LoanWhatsappCloudTestMessage,
} from "./contracts.js";
import { CLOUD_WHATSAPP_MANAGEMENT_TIMEOUT_MS } from "./timeouts.js";
const revision = Type.Integer({ minimum: 0, maximum: 2147483646 });
const revisionSchema = Type.Object(
  { revision },
  { additionalProperties: false },
);
const identifier = Type.String({
  minLength: 1,
  maxLength: 32,
  pattern: "^[0-9]+$",
});
const secret = Type.Optional(
  Type.String({ minLength: 16, maxLength: 4096, pattern: "^\\S+$" }),
);
const candidateSchema = Type.Object(
  {
    revision,
    phoneNumberId: identifier,
    wabaId: identifier,
    appId: identifier,
    accessToken: secret,
    appSecret: secret,
  },
  { additionalProperties: false },
);
const replacementSchema = Type.Object(
  {
    revision,
    connectionId: Type.String({ format: "uuid" }),
    phoneNumberId: identifier,
    wabaId: identifier,
    appId: identifier,
    accessToken: Type.String({
      minLength: 16,
      maxLength: 4096,
      pattern: "^\\S+$",
    }),
    appSecret: secret,
  },
  { additionalProperties: false },
);
const activationSchema = Type.Object(
  {
    revision,
    campaignIds: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
      minItems: 1,
      maxItems: 100,
      uniqueItems: true,
    }),
  },
  { additionalProperties: false },
);
const testSchema = Type.Object(
  {
    revision,
    recipient: Type.String({ pattern: "^[1-9][0-9]{6,14}$" }),
    templateName: Type.String({
      minLength: 1,
      maxLength: 512,
      pattern: "^[a-z0-9_]+$",
    }),
    language: Type.String({
      minLength: 2,
      maxLength: 20,
      pattern: "^[a-z]{2,3}(?:_[A-Z]{2})?$",
    }),
  },
  { additionalProperties: false },
);
export function registerLoanWhatsappCloudRoutes(
  app: FastifyInstance,
  deps: {
    service: LoanWhatsappCloudService;
    authenticate: preHandlerAsyncHookHandler;
  },
): void {
  const url = "/api/v1/loan-whatsapp-cloud";
  const options = { preHandler: [deps.authenticate] };
  const providerOptions = {
    preHandler: [
      deps.authenticate,
      async (request: Parameters<preHandlerAsyncHookHandler>[0]) => {
        // Applied only after authentication. Fastify restores its normal timeout
        // when a keep-alive socket returns to the server after this response.
        request.raw.socket.setTimeout(CLOUD_WHATSAPP_MANAGEMENT_TIMEOUT_MS);
      },
    ],
  };
  app.post<{ Body: LoanWhatsappCloudRevision & { templateId: string } }>(
    `${url}/templates/import`,
    {
      ...providerOptions,
      bodyLimit: 2048,
      schema: {
        body: Type.Object(
          {
            revision,
            templateId: Type.String({
              minLength: 1,
              maxLength: 123,
              pattern: "^[a-zA-Z0-9_-]+$",
            }),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return deps.service.importTemplate(requireActor(request), request.body);
    },
  );
  app.get(`${url}/templates`, providerOptions, async (request, reply) => {
    reply.header("cache-control", "no-store");
    return deps.service.templates(requireActor(request));
  });
  app.get(url, options, async (request, reply) => {
    reply.header("cache-control", "no-store");
    return deps.service.get(requireActor(request));
  });
  app.post<{ Body: LoanWhatsappCloudReplacement }>(
    `${url}/replace`,
    { ...options, bodyLimit: 12_288, schema: { body: replacementSchema } },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return deps.service.replace(requireActor(request), request.body);
    },
  );
  app.put<{ Body: LoanWhatsappCloudCandidate }>(
    url,
    { ...options, bodyLimit: 12_288, schema: { body: candidateSchema } },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return deps.service.save(requireActor(request), request.body);
    },
  );
  app.post<{ Body: LoanWhatsappCloudRevision }>(
    `${url}/validate`,
    { ...providerOptions, schema: { body: revisionSchema } },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return deps.service.validate(requireActor(request), request.body);
    },
  );
  app.post<{ Body: LoanWhatsappCloudTestMessage }>(
    `${url}/test-message`,
    { ...providerOptions, bodyLimit: 4096, schema: { body: testSchema } },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return deps.service.sendTest(requireActor(request), request.body);
    },
  );
  app.post<{ Body: LoanWhatsappCloudActivation }>(
    `${url}/activate`,
    { ...options, bodyLimit: 16384, schema: { body: activationSchema } },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return deps.service.activate(requireActor(request), request.body);
    },
  );
  app.post<{ Body: LoanWhatsappCloudRevision }>(
    `${url}/deactivate`,
    { ...options, schema: { body: revisionSchema } },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return deps.service.deactivate(requireActor(request), request.body);
    },
  );
  app.post(`${url}/verify-token`, options, async (request, reply) => {
    reply.header("cache-control", "no-store");
    return deps.service.revealVerifyToken(requireActor(request));
  });
}
