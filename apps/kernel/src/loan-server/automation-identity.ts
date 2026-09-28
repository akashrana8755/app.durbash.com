import type {
  ActorContext,
  RequestId,
  TraceId,
  VerifiedIdentity,
} from "@durbash/shared";
import type { ResolveActor } from "@durbash/iam";
import type { LoanServerConfig } from "./config.js";

/** Staff sessions must never own unattended campaign work. */
export async function resolveLoanAutomationActor(
  config: LoanServerConfig,
  resolver: Pick<ResolveActor, "execute">,
  requestId: RequestId,
  traceId: TraceId,
  method: "WEBHOOK" | "API_KEY",
): Promise<ActorContext> {
  if (config.staffEnabled && !config.automationPrincipalId)
    throw new Error(
      "Staff-enabled automation requires LOAN_AUTOMATION_PRINCIPAL_ID",
    );
  const identity: VerifiedIdentity = {
    requestId,
    traceId,
    workspaceId: config.workspaceId,
    principalId: config.automationPrincipalId ?? config.principalId,
    principalType: config.automationPrincipalId ? "SERVICE" : "HUMAN",
    authenticationMethod: method,
  };
  const actor = await resolver.execute(identity);
  if (
    config.automationPrincipalId &&
    (actor.membershipRole !== "SERVICE" ||
      !["loan:read", "loan:write", "knowledge:read"].every((permission) =>
        actor.grantedPermissions.includes(permission),
      ))
  )
    throw new Error("The loan automation service membership is invalid");
  return actor;
}
