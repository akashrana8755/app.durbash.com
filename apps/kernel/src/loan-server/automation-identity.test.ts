import { describe, expect, it, vi } from "vitest";
import {
  principalId,
  workspaceId,
  requestId,
  traceId,
  type ActorContext,
} from "@durbash/shared";
import { resolveLoanAutomationActor } from "./automation-identity.js";
import type { LoanServerConfig } from "./config.js";

const config: LoanServerConfig = {
  host: "127.0.0.1",
  port: 3000,
  databaseUrl: "postgres://unused",
  workspaceId: workspaceId("00000000-0000-7000-8000-000000000001"),
  principalId: principalId("00000000-0000-7000-8000-000000000101"),
  automationPrincipalId: principalId("00000000-0000-7000-8000-000000000103"),
  staffEnabled: true,
};
const request = requestId("00000000-0000-7000-8000-000000000201");
const trace = traceId("00000000-0000-7000-8000-000000000301");
const actor: ActorContext = {
  requestId: request,
  traceId: trace,
  workspaceId: config.workspaceId,
  principalId: config.automationPrincipalId!,
  principalType: "SERVICE",
  membershipRole: "SERVICE",
  authenticationMethod: "WEBHOOK",
  grantedPermissions: ["loan:read", "loan:write", "knowledge:read"],
  permissionsVersion: 1,
};
describe("independent loan automation identity", () => {
  it("resolves the service identity for every job instead of using a staff session", async () => {
    const execute = vi.fn(async () => actor);
    expect(
      await resolveLoanAutomationActor(
        config,
        { execute },
        request,
        trace,
        "WEBHOOK",
      ),
    ).toBe(actor);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        principalId: config.automationPrincipalId,
        principalType: "SERVICE",
      }),
    );
  });
  it("fails closed on missing or revoked service membership", async () => {
    const missing = { ...config };
    delete missing.automationPrincipalId;
    const execute = vi.fn(async () => actor);
    await expect(
      resolveLoanAutomationActor(
        missing,
        { execute },
        request,
        trace,
        "WEBHOOK",
      ),
    ).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
    await expect(
      resolveLoanAutomationActor(
        config,
        { execute: async () => ({ ...actor, grantedPermissions: [] }) },
        request,
        trace,
        "API_KEY",
      ),
    ).rejects.toThrow();
    await expect(
      resolveLoanAutomationActor(
        config,
        {
          execute: async () => {
            throw new Error("revoked");
          },
        },
        request,
        trace,
        "API_KEY",
      ),
    ).rejects.toThrow("revoked");
  });
});
