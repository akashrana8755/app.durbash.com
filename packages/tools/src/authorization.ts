import type {
  ToolAuthorizationDecision,
  ToolAuthorizationPolicy,
  ToolDefinition,
  ToolExecutionScope,
  ToolRisk,
} from "./types.js";

export interface RiskPolicyConfiguration {
  readonly execute: readonly ToolRisk[];
  readonly requireUserConfirmation: readonly ToolRisk[];
  readonly requireHumanApproval: readonly ToolRisk[];
}

export const PHASE_ONE_RISK_POLICY: RiskPolicyConfiguration = {
  execute: ["READ", "LOW_RISK_WRITE"],
  requireUserConfirmation: [],
  requireHumanApproval: ["MEDIUM_RISK_WRITE", "HIGH_RISK_WRITE"],
};

export class RiskBasedToolAuthorizationPolicy implements ToolAuthorizationPolicy {
  readonly #configuration: RiskPolicyConfiguration;

  constructor(configuration: RiskPolicyConfiguration = PHASE_ONE_RISK_POLICY) {
    this.#configuration = structuredClone(configuration);
  }

  decide(
    _scope: ToolExecutionScope,
    definition: ToolDefinition,
  ): ToolAuthorizationDecision {
    if (this.#configuration.execute.includes(definition.risk)) {
      return { decision: "EXECUTE" };
    }
    if (this.#configuration.requireUserConfirmation.includes(definition.risk)) {
      return {
        decision: "REQUIRE_USER_CONFIRMATION",
        reasonCode: "TOOL_REQUIRES_USER_CONFIRMATION",
      };
    }
    if (this.#configuration.requireHumanApproval.includes(definition.risk)) {
      return {
        decision: "REQUIRE_HUMAN_APPROVAL",
        reasonCode: "TOOL_REQUIRES_HUMAN_APPROVAL",
      };
    }
    return { decision: "DENY", reasonCode: "TOOL_RISK_DENIED" };
  }
}
