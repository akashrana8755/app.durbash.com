import { Type } from "@sinclair/typebox";
import { UuidSchema } from "@durbash/contracts";
import type {
  FastifyInstance,
  preHandlerAsyncHookHandler,
  preHandlerHookHandler,
} from "fastify";
import { requireActor } from "../http/request-context.js";
import type {
  AssignPendingLoanAttachment,
  LoanDocumentHttpService,
  LoanDocumentExtractionHttpService,
  RetryLoanDocumentExtraction,
} from "./contracts.js";

export function registerLoanDocumentRoutes(
  app: FastifyInstance,
  dependencies: {
    service: LoanDocumentHttpService;
    extractionService?: LoanDocumentExtractionHttpService;
    authenticate: preHandlerAsyncHookHandler;
    requireRead: preHandlerHookHandler;
    requireWrite?: preHandlerHookHandler;
  },
): void {
  const preHandler = [dependencies.authenticate, dependencies.requireRead];
  const closed = { additionalProperties: false } as const;
  if (dependencies.extractionService !== undefined) {
    const extractionService = dependencies.extractionService;
    app.post<{
      Params: { attachmentId: string };
      Body: RetryLoanDocumentExtraction;
    }>(
      "/api/v1/loan-documents/:attachmentId/extraction/retry",
      {
        preHandler: [
          dependencies.authenticate,
          dependencies.requireWrite ?? dependencies.requireRead,
        ],
        bodyLimit: 4096,
        schema: {
          params: Type.Object({ attachmentId: UuidSchema }, closed),
          querystring: Type.Object({}, closed),
          body: Type.Object(
            {
              commandId: UuidSchema,
              expectedSha256: Type.Optional(
                Type.String({ pattern: "^[a-f0-9]{64}$" }),
              ),
            },
            closed,
          ),
        },
      },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        return extractionService.retry(
          requireActor(request),
          request.params.attachmentId,
          request.body,
        );
      },
    );
  }
  app.get<{ Params: { contactId: string } }>(
    "/api/v1/loan-documents/contacts/:contactId",
    {
      preHandler,
      schema: {
        params: Type.Object(
          { contactId: Type.String({ minLength: 1, maxLength: 256 }) },
          closed,
        ),
        querystring: Type.Object({}, closed),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.listForContact(
        requireActor(request),
        request.params.contactId,
      );
    },
  );
  app.post<{
    Params: { attachmentId: string };
    Body: AssignPendingLoanAttachment;
  }>(
    "/api/v1/loan-documents/:attachmentId/assign",
    {
      preHandler: [
        dependencies.authenticate,
        dependencies.requireWrite ?? dependencies.requireRead,
      ],
      bodyLimit: 4096,
      schema: {
        params: Type.Object({ attachmentId: UuidSchema }, closed),
        querystring: Type.Object({}, closed),
        body: Type.Object(
          {
            commandId: UuidSchema,
            expectedBindingVersion: Type.String({
              pattern: "^[1-9][0-9]{0,18}$",
            }),
            reason: Type.String({ minLength: 1, maxLength: 1000 }),
          },
          closed,
        ),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.assignPending(
        requireActor(request),
        request.params.attachmentId,
        request.body,
      );
    },
  );
  app.get<{ Params: { leadId: string } }>(
    "/api/v1/loan-documents/leads/:leadId",
    {
      preHandler,
      schema: {
        params: Type.Object(
          { leadId: Type.String({ minLength: 1, maxLength: 256 }) },
          closed,
        ),
        querystring: Type.Object({}, closed),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return {
        attachments: await dependencies.service.listForLead(
          requireActor(request),
          request.params.leadId,
        ),
      };
    },
  );
  app.get<{ Params: { attachmentId: string } }>(
    "/api/v1/loan-documents/:attachmentId/download",
    {
      preHandler,
      schema: {
        params: Type.Object({ attachmentId: UuidSchema }, closed),
        querystring: Type.Object({}, closed),
      },
    },
    async (request, reply) => {
      const { attachment, bytes } = await dependencies.service.download(
        requireActor(request),
        request.params.attachmentId,
      );
      const fallback = attachment.fileName.replace(/[^a-zA-Z0-9._-]/gu, "_");
      const encoded = encodeURIComponent(attachment.fileName).replace(
        /[!'()*]/gu,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      return reply
        .headers({
          "cache-control": "no-store",
          "content-type": "application/octet-stream",
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox",
          "content-disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
        })
        .send(Buffer.from(bytes));
    },
  );
}
