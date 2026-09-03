import type {
  ContextExecutionPath,
  ContextSourceBudgets,
  ContextSourceType,
  TokenEstimator,
} from "./types.js";
import { CONTEXT_SOURCE_TYPES } from "./types.js";

export const DEFAULT_TOTAL_CONTEXT_TOKEN_BUDGET = 4_000;
export const DEFAULT_FAST_CONTEXT_TOKEN_BUDGET = 1_600;
export const MINIMUM_PLANNED_CONTEXT_TOKEN_BUDGET = 256;
export const MAXIMUM_PLANNED_CONTEXT_TOKEN_BUDGET = 32_000;

export const DEFAULT_CONTEXT_SOURCE_BUDGETS: ContextSourceBudgets = {
  SYSTEM_POLICY: 500,
  AGENT_CONFIG: 300,
  CONVERSATION: 1_100,
  CRM: 500,
  MEMORY: 500,
  KNOWLEDGE: 800,
  TOOL_RESULT: 300,
};

export const DEFAULT_FAST_CONTEXT_SOURCE_BUDGETS: ContextSourceBudgets = {
  SYSTEM_POLICY: 500,
  AGENT_CONFIG: 300,
  CONVERSATION: 600,
  CRM: 200,
  MEMORY: 0,
  KNOWLEDGE: 0,
  TOOL_RESULT: 200,
};

export class ApproximateTokenEstimator implements TokenEstimator {
  estimate(text: string): number {
    if (text.length === 0) {
      return 0;
    }

    return Math.max(1, Math.ceil(text.length / 4));
  }
}

export function createContextSourceBudgets(
  overrides: Partial<Record<ContextSourceType, number>> = {},
): ContextSourceBudgets {
  const budgets = { ...DEFAULT_CONTEXT_SOURCE_BUDGETS, ...overrides };
  for (const [source, budget] of Object.entries(budgets)) {
    if (!Number.isSafeInteger(budget) || budget < 0) {
      throw new ContextBudgetConfigurationError(
        `Context budget for ${source} must be a non-negative safe integer`,
      );
    }
  }
  return budgets;
}

export interface DeriveContextPlanBudgetsInput {
  readonly path: ContextExecutionPath;
  readonly enabledSources: readonly ContextSourceType[];
  /** A caller-owned ceiling, usually the snapshotted AgentRun limit. */
  readonly maximumTokenBudget?: number;
}

export interface DerivedContextPlanBudgets {
  readonly totalTokenBudget: number;
  readonly sourceBudgets: ContextSourceBudgets;
}

export function deriveContextPlanBudgets(
  input: DeriveContextPlanBudgetsInput,
): DerivedContextPlanBudgets {
  const maximum =
    input.maximumTokenBudget ??
    (input.path === "FAST"
      ? DEFAULT_FAST_CONTEXT_TOKEN_BUDGET
      : DEFAULT_TOTAL_CONTEXT_TOKEN_BUDGET);
  if (
    !Number.isSafeInteger(maximum) ||
    maximum < MINIMUM_PLANNED_CONTEXT_TOKEN_BUDGET ||
    maximum > MAXIMUM_PLANNED_CONTEXT_TOKEN_BUDGET
  ) {
    throw new ContextBudgetConfigurationError(
      `Planned context budget must be between ${MINIMUM_PLANNED_CONTEXT_TOKEN_BUDGET} and ${MAXIMUM_PLANNED_CONTEXT_TOKEN_BUDGET}`,
    );
  }
  if (new Set(input.enabledSources).size !== input.enabledSources.length) {
    throw new ContextBudgetConfigurationError(
      "Planned context sources must be unique",
    );
  }

  const enabled = new Set(input.enabledSources);
  if (enabled.size === 0) {
    throw new ContextBudgetConfigurationError(
      "At least one context source must be enabled",
    );
  }
  const base =
    input.path === "FAST"
      ? DEFAULT_FAST_CONTEXT_SOURCE_BUDGETS
      : DEFAULT_CONTEXT_SOURCE_BUDGETS;
  const requested: Record<ContextSourceType, number> = {
    SYSTEM_POLICY: 0,
    AGENT_CONFIG: 0,
    CONVERSATION: 0,
    CRM: 0,
    MEMORY: 0,
    KNOWLEDGE: 0,
    TOOL_RESULT: 0,
  };
  for (const source of CONTEXT_SOURCE_TYPES) {
    if (enabled.has(source)) requested[source] = base[source];
  }
  const requestedTotal = Object.values(requested).reduce(
    (total, value) => total + value,
    0,
  );
  if (requestedTotal === 0) {
    throw new ContextBudgetConfigurationError(
      "Enabled context sources have no planned budget",
    );
  }
  const pathCeiling =
    input.path === "FAST"
      ? DEFAULT_FAST_CONTEXT_TOKEN_BUDGET
      : DEFAULT_TOTAL_CONTEXT_TOKEN_BUDGET;
  const totalTokenBudget = Math.min(maximum, pathCeiling, requestedTotal);
  if (requestedTotal <= totalTokenBudget) {
    return { totalTokenBudget, sourceBudgets: requested };
  }

  const scaled = { ...requested };
  const fractions: { source: ContextSourceType; fraction: number }[] = [];
  let allocated = 0;
  for (const source of CONTEXT_SOURCE_TYPES) {
    const exact = (requested[source] * totalTokenBudget) / requestedTotal;
    scaled[source] = Math.floor(exact);
    allocated += scaled[source];
    fractions.push({ source, fraction: exact - scaled[source] });
  }
  fractions.sort(
    (left, right) =>
      right.fraction - left.fraction ||
      CONTEXT_SOURCE_TYPES.indexOf(left.source) -
        CONTEXT_SOURCE_TYPES.indexOf(right.source),
  );
  for (let index = 0; allocated < totalTokenBudget; index += 1) {
    const source = fractions[index % fractions.length]!.source;
    scaled[source] += 1;
    allocated += 1;
  }
  return { totalTokenBudget, sourceBudgets: scaled };
}

export class ContextBudgetConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContextBudgetConfigurationError";
  }
}
