import Fastify from "fastify";
import { TypeBoxValidatorCompiler } from "@fastify/type-provider-typebox";
import { describe, expect, it, vi } from "vitest";
import {
  applicationFailure,
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
} from "@durbash/shared";
import { requirePermission } from "../http/authenticate.js";
import { installErrorHandler } from "../http/error-handler.js";
import { registerLoanDocumentRoutes } from "./routes.js";
import type { LoanAttachment, LoanExtractionMetadata } from "./contracts.js";

const id = "00000000-0000-7000-8000-000000000011";
const actor: ActorContext = {
  workspaceId: workspaceId(id),
  principalId: principalId(id),
  requestId: requestId(id),
  traceId: traceId(id),
  membershipRole: "OWNER",
  principalType: "HUMAN",
  authenticationMethod: "API_KEY",
  permissionsVersion: 1,
  grantedPermissions: ["loan:read", "loan:write"],
};
const attachment: LoanAttachment = {
  id,
  sourceMessageId: "message",
  fileName: "salary.pdf",
  mimeType: "application/pdf",
  status: "READY",
  documentType: null,
  checklistItem: null,
  leadId: "lead",
  campaignId: "campaign",
  byteSize: 10,
  verified: false,
  extractionStatus: "UNSUPPORTED",
};

describe("private loan document HTTP routes", () => {
  it("authenticates retry, requires write permission and passes only the closed hash-guarded command", async () => {
    const app = Fastify({ logger: false });
    app.setValidatorCompiler(TypeBoxValidatorCompiler);
    app.decorateRequest("actor", null);
    installErrorHandler(app);
    const metadata: LoanExtractionMetadata = {
      status: "QUEUED",
      provider: "native-pdf-openai",
      providerVersion: "recipe-v1",
      sha256: "a".repeat(64),
      attempts: 1,
      retryable: false,
      errorCode: null,
      preview: "",
      completedAt: null,
      pages: [],
      fields: [],
      warnings: [],
    };
    const retry = vi.fn(async () => ({ extraction: metadata }));
    registerLoanDocumentRoutes(app, {
      service: {
        listForContact: vi.fn(async () => ({
          attachments: [attachment],
          activeBinding: null,
        })),
        listForLead: vi.fn(async () => [attachment]),
        assignPending: vi.fn(async () => attachment),
        download: vi.fn(async () => ({
          attachment,
          bytes: Buffer.from("test"),
        })),
      },
      extractionService: { retry },
      requireRead: requirePermission("loan:read"),
      requireWrite: requirePermission("loan:write"),
      authenticate: async (request) => {
        if (!request.headers.authorization)
          throw applicationFailure({
            code: "AUTHENTICATION_REQUIRED",
            category: "AUTHENTICATION",
            retryable: false,
            safeMessage: "Authentication required",
          });
        request.actor =
          request.headers.authorization === "Bearer owner"
            ? actor
            : { ...actor, grantedPermissions: ["loan:read"] };
      },
    });
    const url = `/api/v1/loan-documents/${id}/extraction/retry`;
    const payload = { commandId: id, expectedSha256: "a".repeat(64) };
    try {
      expect(
        (await app.inject({ method: "POST", url, payload })).statusCode,
      ).toBe(401);
      expect(
        (
          await app.inject({
            method: "POST",
            url,
            payload,
            headers: { authorization: "Bearer reader" },
          })
        ).statusCode,
      ).toBe(403);
      for (const invalid of [
        { ...payload, leadId: "other" },
        { ...payload, expectedSha256: "invalid" },
        { expectedSha256: payload.expectedSha256 },
      ]) {
        expect(
          (
            await app.inject({
              method: "POST",
              url,
              payload: invalid,
              headers: { authorization: "Bearer owner" },
            })
          ).statusCode,
        ).toBe(400);
      }
      expect(retry).not.toHaveBeenCalled();
      const response = await app.inject({
        method: "POST",
        url,
        payload,
        headers: { authorization: "Bearer owner" },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toEqual({ extraction: metadata });
      expect(retry).toHaveBeenCalledWith(actor, id, payload);
    } finally {
      await app.close();
    }
  });

  it("requires authentication/read permission and returns forced private downloads", async () => {
    const app = Fastify({ logger: false });
    app.setValidatorCompiler(TypeBoxValidatorCompiler);
    app.decorateRequest("actor", null);
    installErrorHandler(app);
    const service = {
      listForContact: vi.fn(async () => ({
        attachments: [attachment],
        activeBinding: null,
      })),
      assignPending: vi.fn(async () => attachment),
      listForLead: vi.fn(async () => [attachment]),
      download: vi.fn(async () => ({
        attachment,
        bytes: Buffer.from("private bytes"),
      })),
    };
    registerLoanDocumentRoutes(app, {
      service,
      requireRead: requirePermission("loan:read"),
      requireWrite: requirePermission("loan:write"),
      authenticate: async (request) => {
        if (!request.headers.authorization)
          throw applicationFailure({
            code: "AUTHENTICATION_REQUIRED",
            category: "AUTHENTICATION",
            retryable: false,
            safeMessage: "Authentication required",
          });
        request.actor =
          request.headers.authorization === "Bearer read"
            ? actor
            : { ...actor, grantedPermissions: [] };
      },
    });
    try {
      expect(
        (
          await app.inject({
            method: "GET",
            url: `/api/v1/loan-documents/${id}/download`,
          })
        ).statusCode,
      ).toBe(401);
      expect(
        (
          await app.inject({
            method: "GET",
            url: `/api/v1/loan-documents/${id}/download`,
            headers: { authorization: "Bearer denied" },
          })
        ).statusCode,
      ).toBe(403);
      expect(service.download).not.toHaveBeenCalled();
      const downloaded = await app.inject({
        method: "GET",
        url: `/api/v1/loan-documents/${id}/download`,
        headers: { authorization: "Bearer read" },
      });
      expect(downloaded.statusCode).toBe(200);
      expect(downloaded.body).toBe("private bytes");
      expect(downloaded.headers["content-type"]).toBe(
        "application/octet-stream",
      );
      expect(downloaded.headers["content-disposition"]).toContain(
        "attachment;",
      );
      expect(downloaded.headers["cache-control"]).toBe("no-store");
      expect(downloaded.headers["x-content-type-options"]).toBe("nosniff");
      const listed = await app.inject({
        method: "GET",
        url: "/api/v1/loan-documents/leads/lead",
        headers: { authorization: "Bearer read" },
      });
      expect(listed.json()).toEqual({ attachments: [attachment] });
      expect(service.listForLead).toHaveBeenCalledWith(actor, "lead");
      const contacts = await app.inject({
        method: "GET",
        url: "/api/v1/loan-documents/contacts/contact",
        headers: { authorization: "Bearer read" },
      });
      expect(contacts.json()).toEqual({
        attachments: [attachment],
        activeBinding: null,
      });
      const command = {
        commandId: id,
        expectedBindingVersion: "1",
        reason: "Customer confirmed this lead",
      };
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/v1/loan-documents/${id}/assign`,
            headers: { authorization: "Bearer read" },
            payload: { ...command, leadId: "foreign-lead" },
          })
        ).statusCode,
      ).toBe(400);
      expect(service.assignPending).not.toHaveBeenCalled();
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/v1/loan-documents/${id}/assign`,
            headers: { authorization: "Bearer read" },
            payload: command,
          })
        ).statusCode,
      ).toBe(200);
      expect(service.assignPending).toHaveBeenCalledWith(actor, id, command);
      expect(
        (
          await app.inject({
            method: "GET",
            url: `/api/v1/loan-documents/${id}/download?workspaceId=other`,
            headers: { authorization: "Bearer read" },
          })
        ).statusCode,
      ).toBe(400);
    } finally {
      await app.close();
    }
  });
});
