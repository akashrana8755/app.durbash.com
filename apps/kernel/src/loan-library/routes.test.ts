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
import { installErrorHandler } from "../http/error-handler.js";
import { requirePermission } from "../http/authenticate.js";
import { registerLoanLibraryRoutes } from "./routes.js";
import type { LibraryFile } from "./contracts.js";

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
const document: LibraryFile = {
  id,
  name: "Checklist",
  product: "Home loan",
  purpose: "Customer handout",
  size: "1 KB",
  updatedAt: "2026-09-26T00:00:00Z",
  fileName: "checklist.pdf",
  mimeType: "application/pdf",
  byteSize: 12,
  sha256: "a".repeat(64),
  approvedForCustomerSharing: false,
  createdAt: "2026-09-26T00:00:00Z",
  downloadPath: `/api/v1/loan-workspace/library-documents/${id}/download`,
};
function fixture() {
  const app = Fastify({ logger: false });
  app.setValidatorCompiler(TypeBoxValidatorCompiler);
  app.decorateRequest("actor", null);
  installErrorHandler(app);
  const service = {
    list: vi.fn(async () => ({ documents: [document] })),
    upload: vi.fn(async () => ({ document })),
    approve: vi.fn(async () => ({ document })),
    download: vi.fn(async () => ({
      document,
      bytes: Buffer.from("shared bytes"),
    })),
  };
  registerLoanLibraryRoutes(app, {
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
        request.headers.authorization === "Bearer owner"
          ? actor
          : { ...actor, grantedPermissions: ["loan:read"] };
    },
  });
  return { app, service };
}
const base = "/api/v1/loan-workspace/library-documents";
const payload = {
  commandId: id,
  name: "Checklist",
  product: "Home loan",
  purpose: "Customer handout",
  fileName: "checklist.pdf",
  mimeType: "application/pdf",
  contentBase64: "dGVzdA==",
};
describe("private library HTTP boundary", () => {
  it("requires authentication and write permission for file upload and approval", async () => {
    const { app, service } = fixture();
    try {
      expect((await app.inject({ method: "GET", url: base })).statusCode).toBe(
        401,
      );
      expect(
        (
          await app.inject({
            method: "POST",
            url: base,
            payload,
            headers: { authorization: "Bearer reader" },
          })
        ).statusCode,
      ).toBe(403);
      expect(service.upload).not.toHaveBeenCalled();
      const result = await app.inject({
        method: "POST",
        url: base,
        payload,
        headers: { authorization: "Bearer owner" },
      });
      expect(result.statusCode).toBe(200);
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(service.upload).toHaveBeenCalledWith(actor, payload);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `${base}/${id}/approval`,
            payload: {
              approvedForCustomerSharing: true,
              expectedSha256: document.sha256,
            },
            headers: { authorization: "Bearer reader" },
          })
        ).statusCode,
      ).toBe(403);
    } finally {
      await app.close();
    }
  });
  it("rejects client-controlled approval/workspace/path on upload and requires a digest on approval", async () => {
    const { app, service } = fixture();
    try {
      for (const patch of [
        { approvedForCustomerSharing: true },
        { workspaceId: id },
        { storageKey: "/private/secret" },
        { mimeType: "text/html" },
      ]) {
        expect(
          (
            await app.inject({
              method: "POST",
              url: base,
              payload: { ...payload, ...patch },
              headers: { authorization: "Bearer owner" },
            })
          ).statusCode,
        ).toBe(400);
      }
      expect(service.upload).not.toHaveBeenCalled();
      expect(
        (
          await app.inject({
            method: "POST",
            url: `${base}/${id}/approval`,
            payload: { approvedForCustomerSharing: true },
            headers: { authorization: "Bearer owner" },
          })
        ).statusCode,
      ).toBe(400);
      expect(service.approve).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
  it("returns stored bytes only through authenticated non-cacheable attachment downloads", async () => {
    const { app, service } = fixture();
    try {
      const result = await app.inject({
        method: "GET",
        url: document.downloadPath,
        headers: { authorization: "Bearer reader" },
      });
      expect(result.statusCode).toBe(200);
      expect(result.body).toBe("shared bytes");
      expect(result.headers["content-disposition"]).toContain("attachment;");
      expect(result.headers["x-content-type-options"]).toBe("nosniff");
      expect(result.headers["content-security-policy"]).toBe("sandbox");
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(service.download).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});
