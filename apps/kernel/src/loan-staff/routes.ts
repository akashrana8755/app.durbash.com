import { randomBytes } from "node:crypto";
import { Type } from "@sinclair/typebox";
import type { FastifyInstance, preHandlerAsyncHookHandler } from "fastify";
import { requireActor } from "../http/request-context.js";
import type { LoanStaffAuthService } from "./service.js";
import type { LoanStaffRepository, StaffRole } from "./contracts.js";
import { hashStaffToken } from "./oidc.js";
import { applicationFailure } from "@durbash/shared";

const roleSchema = Type.Union([
  Type.Literal("OWNER"),
  Type.Literal("MANAGER"),
  Type.Literal("ADVISOR"),
]);
const idSchema = Type.Object(
  { principalId: Type.String({ format: "uuid" }) },
  { additionalProperties: false },
);
export function registerLoanStaffRoutes(
  app: FastifyInstance,
  dependencies: {
    service: LoanStaffAuthService;
    repository: LoanStaffRepository;
    authenticate: preHandlerAsyncHookHandler;
  },
): void {
  const { service, repository, authenticate } = dependencies;
  const mutation: preHandlerAsyncHookHandler = async (request) => {
    service.assertCsrf(
      request.headers.origin,
      typeof request.headers["x-durbash-csrf"] === "string"
        ? request.headers["x-durbash-csrf"]
        : undefined,
    );
  };
  app.addHook("onSend", async (request, reply, payload) => {
    if (
      request.routeOptions.url?.startsWith("/api/v1/loan-auth") ||
      request.routeOptions.url?.startsWith("/api/v1/loan-team")
    ) {
      reply.header("cache-control", "no-store");
      reply.header("referrer-policy", "no-referrer");
    }
    return payload;
  });
  app.get("/api/v1/loan-auth/config", () => ({ enabled: true }));
  app.post<{ Body: { invitationToken?: string } }>(
    "/api/v1/loan-auth/login",
    {
      preHandler: mutation,
      bodyLimit: 1024,
      schema: {
        body: Type.Object(
          {
            invitationToken: Type.Optional(
              Type.String({ pattern: "^[A-Za-z0-9_-]{43}$" }),
            ),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (request, reply) => {
      const result = await service.login(request.body.invitationToken);
      reply.header("set-cookie", result.cookie);
      return { authorizationUrl: result.authorizationUrl };
    },
  );
  app.get<{
    Querystring: {
      code?: string;
      state?: string;
      error?: string;
      error_description?: string;
      iss?: string;
    };
  }>(
    "/api/v1/loan-auth/callback",
    {
      schema: {
        querystring: Type.Object(
          {
            code: Type.Optional(Type.String({ maxLength: 4096 })),
            state: Type.Optional(Type.String({ maxLength: 100 })),
            error: Type.Optional(Type.String({ maxLength: 200 })),
            error_description: Type.Optional(Type.String({ maxLength: 1000 })),
            iss: Type.Optional(Type.String({ maxLength: 2048 })),
          },
          // OIDC providers may add session_state or other response extensions.
          // Ignore bounded extra strings; never use them as redirect/identity input.
          {
            additionalProperties: Type.String({ maxLength: 2048 }),
            maxProperties: 20,
          },
        ),
      },
    },
    async (request, reply) => {
      try {
        if (
          request.query.error ||
          !request.query.code ||
          !request.query.state ||
          (request.query.iss !== undefined &&
            request.query.iss !== service.config.issuer)
        )
          throw new Error("Invalid callback");
        const cookies = await service.callback(
          request.query.code,
          request.query.state,
          request.headers.cookie,
        );
        reply.header("set-cookie", [...cookies]);
        return reply.redirect(`${service.config.applicationOrigin}/`);
      } catch {
        return reply.redirect(
          `${service.config.applicationOrigin}/?login_error=sign_in_failed`,
        );
      }
    },
  );
  app.get(
    "/api/v1/loan-auth/session",
    { preHandler: authenticate },
    (request) => service.session(request.headers.cookie),
  );
  app.patch<{ Body: { displayName: string } }>(
    "/api/v1/loan-auth/profile",
    {
      bodyLimit: 2048,
      preValidation: async (request) => {
        if (
          request.body &&
          typeof request.body === "object" &&
          Object.keys(request.body).some((key) => key !== "displayName")
        )
          throw applicationFailure({
            code: "STAFF_PROFILE_INVALID",
            category: "VALIDATION",
            retryable: false,
            safeMessage: "Only your display name can be changed here.",
          });
      },
      preHandler: [authenticate, mutation],
      schema: {
        body: Type.Object(
          { displayName: Type.String({ minLength: 1, maxLength: 512 }) },
          { additionalProperties: false },
        ),
      },
    },
    async (request) => ({
      user: await repository.updateProfile(
        requireActor(request),
        request.body.displayName,
      ),
    }),
  );
  app.post(
    "/api/v1/loan-auth/logout",
    { preHandler: mutation },
    async (request, reply) => {
      reply.header("set-cookie", await service.logout(request.headers.cookie));
      return { ok: true };
    },
  );
  app.get(
    "/api/v1/loan-team/members",
    { preHandler: authenticate },
    async (request) => ({
      members: await repository.members(requireActor(request)),
    }),
  );
  app.get(
    "/api/v1/loan-team/invitations",
    { preHandler: authenticate },
    async (request) => ({
      invitations: await repository.invitations(requireActor(request)),
    }),
  );
  app.post<{ Body: { email: string; role: StaffRole } }>(
    "/api/v1/loan-team/invitations",
    {
      preHandler: [authenticate, mutation],
      schema: {
        body: Type.Object(
          {
            email: Type.String({ format: "email", maxLength: 254 }),
            role: roleSchema,
          },
          { additionalProperties: false },
        ),
      },
    },
    async (request) => {
      const token = randomBytes(32).toString("base64url");
      const invitation = await repository.invite(
        requireActor(request),
        request.body.email.trim().toLowerCase(),
        request.body.role,
        hashStaffToken(token),
      );
      return {
        invitation,
        invitationUrl: `${service.config.applicationOrigin}/#invite=${token}`,
      };
    },
  );
  app.post<{ Params: { id: string } }>(
    "/api/v1/loan-team/invitations/:id/revoke",
    {
      preHandler: [authenticate, mutation],
      schema: {
        params: Type.Object(
          { id: Type.String({ format: "uuid" }) },
          { additionalProperties: false },
        ),
      },
    },
    async (request) => {
      await repository.revokeInvitation(
        requireActor(request),
        request.params.id,
      );
      return { ok: true };
    },
  );
  app.patch<{
    Params: { principalId: string };
    Body: { role?: StaffRole; status?: "ACTIVE" | "SUSPENDED" };
  }>(
    "/api/v1/loan-team/members/:principalId",
    {
      preHandler: [authenticate, mutation],
      schema: {
        params: idSchema,
        body: Type.Object(
          {
            role: Type.Optional(roleSchema),
            status: Type.Optional(
              Type.Union([Type.Literal("ACTIVE"), Type.Literal("SUSPENDED")]),
            ),
          },
          { additionalProperties: false, minProperties: 1 },
        ),
      },
    },
    async (request) => ({
      member: await repository.updateMember(
        requireActor(request),
        request.params.principalId,
        request.body,
      ),
    }),
  );
  app.post<{ Params: { principalId: string } }>(
    "/api/v1/loan-team/members/:principalId/revoke-sessions",
    { preHandler: [authenticate, mutation], schema: { params: idSchema } },
    async (request) => {
      await repository.revokeSessions(
        requireActor(request),
        request.params.principalId,
      );
      return { ok: true };
    },
  );
  app.get(
    "/api/v1/loan-team/audit",
    { preHandler: authenticate },
    async (request) => ({
      events: await repository.audit(requireActor(request)),
    }),
  );
}
