import { Type } from "@sinclair/typebox";
import type {
  FastifyInstance,
  preHandlerAsyncHookHandler,
  preHandlerHookHandler,
} from "fastify";
import { UuidSchema } from "@durbash/contracts";
import { requireActor } from "../http/request-context.js";
import {
  LoanStaffLeadPatchSchema,
  type LoanStaffLeadPatch,
  type PostgresLoanStaffAccessService,
} from "../composition/postgres-loan-staff-access-service.js";
export function registerLoanStaffAccessRoutes(
  app: FastifyInstance,
  deps: {
    service: PostgresLoanStaffAccessService;
    authenticate: preHandlerAsyncHookHandler;
    requireRead: preHandlerHookHandler;
    requireWrite: preHandlerHookHandler;
  },
): void {
  const params = Type.Object(
    { leadId: Type.String({ minLength: 1, maxLength: 128 }) },
    { additionalProperties: false },
  );
  app.get(
    "/api/v1/loan-staff/assignments",
    { preHandler: [deps.authenticate, deps.requireRead] },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return deps.service.listAssignments(requireActor(request));
    },
  );
  app.put<{ Params: { leadId: string }; Body: { principalId: string | null } }>(
    "/api/v1/loan-staff/leads/:leadId/assignment",
    {
      preHandler: [deps.authenticate, deps.requireWrite],
      schema: {
        params,
        body: Type.Object(
          { principalId: Type.Union([UuidSchema, Type.Null()]) },
          { additionalProperties: false },
        ),
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return deps.service.assign(
        requireActor(request),
        request.params.leadId,
        request.body.principalId,
      );
    },
  );
  app.patch<{ Params: { leadId: string }; Body: LoanStaffLeadPatch }>(
    "/api/v1/loan-staff/leads/:leadId",
    {
      preHandler: [deps.authenticate, deps.requireWrite],
      schema: { params, body: LoanStaffLeadPatchSchema },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return deps.service.patchLead(
        requireActor(request),
        request.params.leadId,
        request.body,
      );
    },
  );
}
