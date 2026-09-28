import { Type } from "@sinclair/typebox";
import type { FastifyInstance, preHandlerAsyncHookHandler } from "fastify";
import { requireActor } from "../http/request-context.js";
import type {
  LoanAiProviderCandidate,
  LoanAiProviderService,
} from "./contracts.js";
const candidateSchema = Type.Object(
  {
    revision: Type.Integer({ minimum: 0, maximum: 2147483646 }),
    conversationModel: Type.String({ minLength: 1, maxLength: 100 }),
    documentModel: Type.String({ minLength: 1, maxLength: 100 }),
    apiKey: Type.Optional(
      Type.String({ minLength: 20, maxLength: 4096, pattern: "^\\S+$" }),
    ),
  },
  { additionalProperties: false },
);
export function registerLoanAiProviderRoutes(
  app: FastifyInstance,
  deps: {
    service: LoanAiProviderService;
    authenticate: preHandlerAsyncHookHandler;
  },
): void {
  app.get(
    "/api/v1/loan-ai-provider",
    { preHandler: [deps.authenticate] },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return deps.service.get(requireActor(request));
    },
  );
  app.put<{ Body: LoanAiProviderCandidate }>(
    "/api/v1/loan-ai-provider",
    {
      bodyLimit: 8192,
      preHandler: [deps.authenticate],
      schema: { body: candidateSchema },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return deps.service.save(requireActor(request), request.body);
    },
  );
  app.post<{ Body: LoanAiProviderCandidate }>(
    "/api/v1/loan-ai-provider/test",
    {
      bodyLimit: 8192,
      preHandler: [deps.authenticate],
      schema: { body: candidateSchema },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      request.raw.socket?.setTimeout?.(45_000);
      return deps.service.test(requireActor(request), request.body);
    },
  );
}
