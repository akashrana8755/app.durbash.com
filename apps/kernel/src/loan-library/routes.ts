import { Type } from "@sinclair/typebox";
import { LoanProductSchema, UuidSchema } from "@durbash/contracts";
import type {
  FastifyInstance,
  preHandlerAsyncHookHandler,
  preHandlerHookHandler,
} from "fastify";
import { requireActor } from "../http/request-context.js";
import {
  MAX_LIBRARY_BASE64_LENGTH,
  type LoanLibraryHttpService,
  type UploadLibraryDocument,
} from "./contracts.js";

export function registerLoanLibraryRoutes(
  app: FastifyInstance,
  dependencies: {
    service: LoanLibraryHttpService;
    authenticate: preHandlerAsyncHookHandler;
    requireRead: preHandlerHookHandler;
    requireWrite: preHandlerHookHandler;
  },
): void {
  const base = "/api/v1/loan-workspace/library-documents";
  const closed = { additionalProperties: false } as const;
  const empty = Type.Object({}, closed);
  const params = Type.Object(
    { documentId: Type.String({ minLength: 1, maxLength: 256 }) },
    closed,
  );
  const read = [dependencies.authenticate, dependencies.requireRead];
  const write = [dependencies.authenticate, dependencies.requireWrite];
  app.get(
    base,
    { preHandler: read, schema: { querystring: empty } },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.list(requireActor(request));
    },
  );
  app.post<{ Body: UploadLibraryDocument }>(
    base,
    {
      preHandler: write,
      bodyLimit: MAX_LIBRARY_BASE64_LENGTH + 8192,
      schema: {
        querystring: empty,
        body: Type.Object(
          {
            commandId: UuidSchema,
            documentId: Type.Optional(
              Type.String({ minLength: 1, maxLength: 256 }),
            ),
            name: Type.String({ minLength: 1, maxLength: 256 }),
            product: Type.Union([
              LoanProductSchema,
              Type.Literal("All products"),
            ]),
            purpose: Type.Union([
              Type.Literal("Agent reference"),
              Type.Literal("Customer handout"),
            ]),
            fileName: Type.String({ minLength: 1, maxLength: 180 }),
            mimeType: Type.Union([
              Type.Literal("application/pdf"),
              Type.Literal("image/png"),
              Type.Literal("image/jpeg"),
              Type.Literal("text/plain"),
            ]),
            contentBase64: Type.String({
              minLength: 4,
              maxLength: MAX_LIBRARY_BASE64_LENGTH,
            }),
          },
          closed,
        ),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.upload(requireActor(request), request.body);
    },
  );
  app.post<{
    Params: { documentId: string };
    Body: { approvedForCustomerSharing: boolean; expectedSha256: string };
  }>(
    `${base}/:documentId/approval`,
    {
      preHandler: write,
      bodyLimit: 4096,
      schema: {
        params,
        querystring: empty,
        body: Type.Object(
          {
            approvedForCustomerSharing: Type.Boolean(),
            expectedSha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
          },
          closed,
        ),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return dependencies.service.approve(
        requireActor(request),
        request.params.documentId,
        request.body,
      );
    },
  );
  app.get<{ Params: { documentId: string } }>(
    `${base}/:documentId/download`,
    { preHandler: read, schema: { params, querystring: empty } },
    async (request, reply) => {
      const { document, bytes } = await dependencies.service.download(
        requireActor(request),
        request.params.documentId,
      );
      const fallback = document.fileName.replace(/[^a-zA-Z0-9._-]/gu, "_");
      const encoded = encodeURIComponent(document.fileName).replace(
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
