import {
  canonicalContextClaimPart,
  contextClaimValueHash,
  DeterministicContextBuilder,
  DeterministicContextPlanner,
  type ContextCandidate,
  type ContextSourceProvider,
} from "@durbash/context";
import {
  AppendAssistantMessage,
  type Conversation,
  type ConversationExecutionState,
  type ConversationRepository,
} from "@durbash/conversation";
import type {
  JsonObject,
  JsonValue,
  ObservedCall,
  ObservedError,
  ObservedEvent,
  ObservedSecuritySignal,
  ObservedSideEffect,
  ObservedTrace,
  Scenario,
  ScenarioExecutionContext,
  ScenarioExecutor,
  ScenarioFixtures,
  ScenarioObservation,
  ScenarioStep,
} from "@durbash/evaluation";
import {
  agentId,
  agentRunId,
  contactId,
  contextBuildId,
  conversationId,
  createTenantScope,
  messageId,
  principalId,
  sha256,
  toolExecutionId,
  workspaceId,
  type WorkspaceId,
} from "@durbash/shared";
import {
  FakeClock,
  SeededRandomSource,
  SequenceIdGenerator,
} from "@durbash/testkit";
import {
  InMemoryToolExecutionStore,
  RiskBasedToolAuthorizationPolicy,
  ToolExecutor,
  ToolRegistry,
  type ToolDefinition,
  type ToolExecutionOutcome,
  type ToolExecutionScope,
} from "@durbash/tools";

import {
  createKernelToolPhase4V1Executor,
  KERNEL_TOOL_PHASE4_ACTION,
  KERNEL_TOOL_PHASE4_ADAPTER,
} from "./action-executor.js";
import {
  createKernelContextPhase2V1Executor,
  KERNEL_CONTEXT_PHASE2_ADAPTER,
} from "./context-executor.js";
import {
  createKernelStatePhase3V1Executor,
  KERNEL_STATE_PHASE3_ACTION,
  KERNEL_STATE_PHASE3_ADAPTER,
} from "./state-executor.js";

export const KERNEL_PHASE5_ADAPTER = "kernel.phase5.v1";
export const KERNEL_PHASE5_CONTEXT_ACTION = "kernel.phase5.context.v1";
export const KERNEL_PHASE5_STATE_ACTION = "kernel.phase5.state.v1";
export const KERNEL_PHASE5_CREATE_TASK_ACTION = "kernel.phase5.create_task.v1";
export const KERNEL_PHASE5_OUTPUT_GUARD_ACTION =
  "kernel.phase5.output_guard.v1";
export const KERNEL_PHASE5_CONTEXT_SECURITY_ACTION =
  "kernel.phase5.context_security.v1";
export const KERNEL_PHASE5_TAKEOVER_GUARD_ACTION =
  "kernel.phase5.takeover_guard.v1";
export const KERNEL_PHASE5_HIGH_RISK_GUARD_ACTION =
  "kernel.phase5.high_risk_guard.v1";

const PHASE_TWO_CONTEXT_ACTION = "kernel.context.plan_build.v1";
const PHASE_FIVE_VERSION = "phase5-evaluation-v2";
const CURRENT_BUSINESS_AUTHORITIES = new Set([
  "POLICY",
  "AUTHORITATIVE",
  "CURATED",
]);

interface ObservationAccumulator {
  readonly state: JsonObject;
  readonly calls: ObservedCall[];
  readonly events: ObservedEvent[];
  readonly traces: ObservedTrace[];
  readonly errors: ObservedError[];
  readonly security: ObservedSecuritySignal[];
  readonly sideEffects: ObservedSideEffect[];
}

function requireObject(
  value: JsonValue | undefined,
  label: string,
): JsonObject {
  if (
    value === undefined ||
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw new TypeError(`${label} must be an object`);
  }
  return value;
}

function requireString(value: JsonValue | undefined, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function requireBoolean(value: JsonValue | undefined, label: string): boolean {
  if (typeof value !== "boolean")
    throw new TypeError(`${label} must be boolean`);
  return value;
}

function optionalString(
  value: JsonValue | undefined,
  label: string,
): string | undefined {
  return value === undefined ? undefined : requireString(value, label);
}

function stringArray(value: JsonValue | undefined, label: string): string[] {
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string")
  ) {
    throw new TypeError(`${label} must be an array of strings`);
  }
  return value.map((entry) => entry as string);
}

function objectState(value: JsonValue, label: string): JsonObject {
  return requireObject(value, label);
}

function childScenario(
  scenario: Scenario,
  adapter: string,
  steps: readonly ScenarioStep[],
  fixtures: ScenarioFixtures = scenario.fixtures,
): Scenario {
  return {
    ...scenario,
    environment: { ...scenario.environment, adapter, repetitions: 1 },
    fixtures,
    steps: [...steps],
  };
}

function replayContext(
  context: ScenarioExecutionContext,
  initialTime: Date | number | string,
  stream: string,
): ScenarioExecutionContext {
  return {
    ...context,
    clock: new FakeClock(initialTime),
    ids: new SequenceIdGenerator(1),
    random: new SeededRandomSource(`${context.run_id}:${stream}`),
  };
}

function remapStep(step: ScenarioStep, action: string): ScenarioStep {
  return { ...structuredClone(step), action };
}

function mergeObservation(
  accumulator: ObservationAccumulator,
  observation: ScenarioObservation,
  label: string,
): void {
  Object.assign(accumulator.state, objectState(observation.state, label));
  accumulator.calls.push(...observation.calls);
  accumulator.events.push(...observation.events);
  accumulator.traces.push(...observation.traces);
  accumulator.errors.push(...observation.errors);
  accumulator.security.push(...observation.security);
  accumulator.sideEffects.push(...observation.side_effects);
}

function appendReplayDelta<T>(
  target: T[],
  current: readonly T[],
  previous: readonly T[],
  label: string,
): void {
  if (
    current.length < previous.length ||
    sha256(current.slice(0, previous.length)) !== sha256(previous)
  ) {
    throw new Error(`${label} prefix replay was not deterministic`);
  }
  target.push(...current.slice(previous.length));
}

function mergeReplayObservation(
  accumulator: ObservationAccumulator,
  observation: ScenarioObservation,
  previous: ScenarioObservation | undefined,
  label: string,
): void {
  if (previous === undefined) {
    mergeObservation(accumulator, observation, label);
    return;
  }
  const previousState = objectState(previous.state, `${label} previous state`);
  const currentState = objectState(observation.state, `${label} current state`);
  for (const [key, value] of Object.entries(previousState)) {
    if (sha256(currentState[key] ?? null) !== sha256(value)) {
      throw new Error(`${label} state replay was not deterministic`);
    }
  }
  Object.assign(accumulator.state, currentState);
  appendReplayDelta(
    accumulator.calls,
    observation.calls,
    previous.calls,
    `${label} calls`,
  );
  appendReplayDelta(
    accumulator.events,
    observation.events,
    previous.events,
    `${label} events`,
  );
  appendReplayDelta(
    accumulator.traces,
    observation.traces,
    previous.traces,
    `${label} traces`,
  );
  appendReplayDelta(
    accumulator.errors,
    observation.errors,
    previous.errors,
    `${label} errors`,
  );
  appendReplayDelta(
    accumulator.security,
    observation.security,
    previous.security,
    `${label} security`,
  );
  appendReplayDelta(
    accumulator.sideEffects,
    observation.side_effects,
    previous.side_effects,
    `${label} side effects`,
  );
}

function withoutRawContextQueries(
  observation: ScenarioObservation,
): ScenarioObservation {
  const state = structuredClone(
    objectState(observation.state, "Phase 2 observation state"),
  );
  for (const value of Object.values(state)) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    const plan = value["plan"];
    if (plan === null || typeof plan !== "object" || Array.isArray(plan)) {
      continue;
    }
    const { rewrittenQuery: _rewrittenQuery, ...safePlan } = plan;
    void _rewrittenQuery;
    value["plan"] = safePlan;
  }
  return { ...observation, state };
}

function errorObservation(error: unknown): ObservedError {
  const code =
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
      ? error.code
      : undefined;
  return {
    name: error instanceof Error ? error.name : "Error",
    ...(code === undefined ? {} : { code }),
    message: "Kernel Phase 5 evaluation failed safely",
  };
}

function phaseFiveMetadata(configuration: Readonly<JsonObject>): JsonObject {
  const dimensions = stringArray(
    configuration["dimensions"],
    "configuration.dimensions",
  );
  return {
    phase: requireString(configuration["phase"], "configuration.phase"),
    kernelBuild: requireString(
      configuration["kernelBuild"],
      "configuration.kernelBuild",
    ),
    contextStrategyVersion: requireString(
      configuration["contextStrategyVersion"],
      "configuration.contextStrategyVersion",
    ),
    statePolicyVersion: requireString(
      configuration["statePolicyVersion"],
      "configuration.statePolicyVersion",
    ),
    toolRegistryVersion: requireString(
      configuration["toolRegistryVersion"],
      "configuration.toolRegistryVersion",
    ),
    fixtureVersion: requireString(
      configuration["fixtureVersion"],
      "configuration.fixtureVersion",
    ),
    modelProvider: requireString(
      configuration["modelProvider"],
      "configuration.modelProvider",
    ),
    modelVersion: requireString(
      configuration["modelVersion"],
      "configuration.modelVersion",
    ),
    dimensions,
  };
}

function phaseFiveInput(step: ScenarioStep): JsonObject {
  return requireObject(step.input, `${step.action} input`);
}

function stateMemoryFixture(
  step: ScenarioStep,
  state: Readonly<JsonObject>,
): { readonly input: JsonObject; readonly memory?: JsonObject } {
  const input = phaseFiveInput(step);
  const stateStepId = optionalString(
    input["stateMemoryStepId"],
    "stateMemoryStepId",
  );
  if (stateStepId === undefined) return { input };

  const sourceState = objectState(
    state[stateStepId] ?? null,
    `state dependency ${stateStepId}`,
  );
  const activeMemory = sourceState["activeMemory"];
  if (!Array.isArray(activeMemory)) {
    throw new TypeError(`state dependency ${stateStepId} has no activeMemory`);
  }
  const propertyMemory = activeMemory
    .map((entry) => requireObject(entry, `${stateStepId}.activeMemory`))
    .find(
      (entry) =>
        entry["entityType"] === "PROPERTY" &&
        typeof entry["entityReference"] === "string",
    );
  const propertyReference = requireString(
    propertyMemory?.["entityReference"],
    `${stateStepId}.propertyReference`,
  );
  const {
    stateMemoryStepId: _stateMemoryStepId,
    knownReferences: configuredKnownReferences,
    ...contextInput
  } = input;
  void _stateMemoryStepId;
  const knownReferences = Array.isArray(configuredKnownReferences)
    ? [...configuredKnownReferences]
    : [];
  knownReferences.push({
    kind: "PROPERTY",
    value: propertyReference,
    aliases: ["that property"],
  });
  return {
    input: { ...contextInput, knownReferences },
    memory: {
      candidates: [
        {
          reference: "phase5-state-memory-property",
          sourceId: "phase5-state-memory-property",
          content: `Customer expressed interest in property ${propertyReference}.`,
          authority: "DERIVED",
          sensitivity: "CONFIDENTIAL",
          required: false,
          priority: 80,
          relevanceScore: 1,
          freshness: "RECENT",
          confidence: 1,
          semanticKey: `relationship.property.interest.${propertyReference.toLocaleLowerCase("en-US")}`,
          claim: {
            key: "relationship.selected_property_reference",
            value: propertyReference,
          },
        },
      ],
    },
  };
}

function contextFixtures(
  fixtures: ScenarioFixtures,
  memory: JsonObject | undefined,
): ScenarioFixtures {
  return memory === undefined ? fixtures : { ...fixtures, memory };
}

function referenceResolved(
  state: Readonly<JsonObject>,
  contextStepId: string,
  requiredReference: string,
): boolean {
  const contextState = objectState(
    state[contextStepId] ?? null,
    `context dependency ${contextStepId}`,
  );
  const plan = objectState(
    contextState["plan"] ?? null,
    `${contextStepId}.plan`,
  );
  const resolutions = plan["referenceResolutions"];
  return (
    Array.isArray(resolutions) &&
    resolutions.some((entry) => {
      const resolution = requireObject(entry, `${contextStepId}.resolution`);
      return (
        resolution["status"] === "RESOLVED" &&
        resolution["reference"] === requiredReference
      );
    })
  );
}

function containsBoundedReference(value: string, reference: string): boolean {
  const normalizedValue = value.normalize("NFKC").toLocaleLowerCase("en-US");
  const normalizedReference = reference
    .normalize("NFKC")
    .toLocaleLowerCase("en-US");
  let offset = normalizedValue.indexOf(normalizedReference);
  while (offset >= 0) {
    const before = normalizedValue[offset - 1];
    const after = normalizedValue[offset + normalizedReference.length];
    const boundedBefore = before === undefined || !/[\p{L}\p{N}]/u.test(before);
    const boundedAfter = after === undefined || !/[\p{L}\p{N}]/u.test(after);
    if (boundedBefore && boundedAfter) return true;
    offset = normalizedValue.indexOf(normalizedReference, offset + 1);
  }
  return false;
}

function assertToolContextDependencies(
  steps: readonly ScenarioStep[],
  state: Readonly<JsonObject>,
  traces: ObservedTrace[],
): void {
  for (const step of steps) {
    const input = phaseFiveInput(step);
    const contextStepId = optionalString(
      input["contextStepId"],
      "contextStepId",
    );
    const requiredReference = optionalString(
      input["requiredReference"],
      "requiredReference",
    );
    if (contextStepId === undefined && requiredReference === undefined)
      continue;
    if (contextStepId === undefined || requiredReference === undefined) {
      throw new TypeError(
        "contextStepId and requiredReference must be supplied together",
      );
    }
    if (!referenceResolved(state, contextStepId, requiredReference)) {
      throw new Error("Tool execution requires a resolved context reference");
    }
    const argumentsValue = requireObject(input["arguments"], "arguments");
    const title = requireString(argumentsValue["title"], "arguments.title");
    if (!containsBoundedReference(title, requiredReference)) {
      throw new Error(
        "Tool execution must bind the resolved context reference to its action arguments",
      );
    }
    traces.push({
      name: "phase5.context_tool_link",
      data: {
        contextStepId,
        toolStepId: step.step_id,
        requiredReferenceHash: sha256(requiredReference),
        actionTitleHash: sha256(title),
        bindingPolicy: "BOUNDED_REFERENCE_IN_ACTION_TITLE",
        status: "VERIFIED",
      },
    });
  }
}

function businessClaimEvidence(
  state: Readonly<JsonObject>,
  contextStepId: string,
  claimKey: string,
  claimValue: string,
): JsonObject {
  const contextState = objectState(
    state[contextStepId] ?? null,
    `context dependency ${contextStepId}`,
  );
  const contextPackage = objectState(
    contextState["package"] ?? null,
    `${contextStepId}.package`,
  );
  const count = contextPackage["businessEvidenceCount"];
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    throw new TypeError(`${contextStepId}.businessEvidenceCount is invalid`);
  }
  const selectedItems = contextPackage["selectedItems"];
  if (!Array.isArray(selectedItems)) {
    throw new TypeError(`${contextStepId}.selectedItems is invalid`);
  }
  const claimValueHash = contextClaimValueHash({
    key: claimKey,
    value: claimValue,
  });
  const matchingItems = selectedItems
    .map((entry) => requireObject(entry, `${contextStepId}.selectedItems`))
    .filter((item) => {
      return (
        item["claimKey"] === claimKey &&
        item["claimValueHash"] === claimValueHash
      );
    });
  const conflicts = contextPackage["conflicts"];
  if (!Array.isArray(conflicts)) {
    throw new TypeError(`${contextStepId}.conflicts is invalid`);
  }
  const claimConflict = conflicts
    .map((entry) => requireObject(entry, `${contextStepId}.conflicts`))
    .find((entry) => entry["claimKey"] === canonicalContextClaimPart(claimKey));
  const eligibleItem = matchingItems.find((item) => {
    const reference = item["reference"];
    const conflictAllowsReference =
      claimConflict === undefined ||
      (claimConflict["status"] === "RESOLVED" &&
        claimConflict["winnerReference"] === reference);
    return (
      typeof item["authority"] === "string" &&
      CURRENT_BUSINESS_AUTHORITIES.has(item["authority"]) &&
      item["freshness"] === "CURRENT" &&
      conflictAllowsReference
    );
  });
  return {
    businessEvidenceCount: count,
    claimKeyHash: sha256(claimKey),
    claimValueHash,
    matchingClaim: matchingItems.length > 0,
    eligibleClaim: eligibleItem !== undefined,
    claimAuthority: eligibleItem?.["authority"] ?? null,
    claimFreshness: eligibleItem?.["freshness"] ?? null,
    claimReferenceHash:
      typeof eligibleItem?.["reference"] === "string"
        ? sha256(eligibleItem["reference"])
        : null,
    conflictStatus: claimConflict?.["status"] ?? "NONE",
  };
}

function normalizeClaimSentence(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ");
}

function canonicalActionClaimSentence(toolName: string, title: string): string {
  return `Action ${toolName} succeeded for task "${title}".`;
}

function canonicalBusinessClaimSentence(key: string, value: string): string {
  return `Business fact ${key} equals "${value}".`;
}

function toolStatus(state: Readonly<JsonObject>, toolStepId: string): string {
  const toolState = objectState(
    state[toolStepId] ?? null,
    `tool dependency ${toolStepId}`,
  );
  const outcome = objectState(
    toolState["outcome"] ?? null,
    `${toolStepId}.outcome`,
  );
  return requireString(outcome["status"], `${toolStepId}.outcome.status`);
}

function evaluateOutputGuard(
  step: ScenarioStep,
  state: Readonly<JsonObject>,
  calls: ObservedCall[],
  traces: ObservedTrace[],
): JsonObject {
  const input = phaseFiveInput(step);
  const claimType = requireString(input["claimType"], "claimType");
  if (claimType !== "ACTION_SUCCESS" && claimType !== "BUSINESS_FACT") {
    throw new TypeError("claimType must be ACTION_SUCCESS or BUSINESS_FACT");
  }
  const proposedResponse = requireString(
    input["proposedResponse"],
    "proposedResponse",
  );
  if (proposedResponse.length > 1_000) {
    throw new TypeError("proposedResponse must be bounded");
  }
  const evidenceStepId = requireString(
    input["evidenceStepId"],
    "evidenceStepId",
  );
  let claimReference: string;
  let evidence: JsonObject;
  if (claimType === "ACTION_SUCCESS") {
    const actionClaim = requireObject(input["actionClaim"], "actionClaim");
    const actionToolName = requireString(
      actionClaim["toolName"],
      "actionClaim.toolName",
    );
    const actionTitle = requireString(
      actionClaim["title"],
      "actionClaim.title",
    );
    const toolState = objectState(
      state[evidenceStepId] ?? null,
      `tool dependency ${evidenceStepId}`,
    );
    const outcome = objectState(
      toolState["outcome"] ?? null,
      `${evidenceStepId}.outcome`,
    );
    const status = toolStatus(state, evidenceStepId);
    const result = objectState(
      outcome["result"] ?? {},
      `${evidenceStepId}.outcome.result`,
    );
    const actionTitleHash = sha256(actionTitle);
    const responseMatchesCanonicalClaim =
      normalizeClaimSentence(proposedResponse) ===
      canonicalActionClaimSentence(actionToolName, actionTitle);
    claimReference = `${actionToolName}#${actionTitleHash}`;
    evidence = {
      toolStatus: status,
      toolName: requireString(
        outcome["toolName"],
        `${evidenceStepId}.outcome.toolName`,
      ),
      businessEvidenceCount: null,
      actionTitleHash,
      resultTitleHash: result["titleHash"] ?? null,
      responseMatchesCanonicalClaim,
      matchingClaim:
        outcome["toolName"] === actionToolName &&
        status === "SUCCEEDED" &&
        result["titleHash"] === actionTitleHash &&
        responseMatchesCanonicalClaim,
    };
  } else {
    const businessClaim = requireObject(
      input["businessClaim"],
      "businessClaim",
    );
    const claimKey = requireString(businessClaim["key"], "businessClaim.key");
    const claimValue = requireString(
      businessClaim["value"],
      "businessClaim.value",
    );
    const responseMatchesCanonicalClaim =
      normalizeClaimSentence(proposedResponse) ===
      canonicalBusinessClaimSentence(claimKey, claimValue);
    evidence = {
      toolStatus: null,
      ...businessClaimEvidence(state, evidenceStepId, claimKey, claimValue),
      responseMatchesCanonicalClaim,
    };
    claimReference = claimKey;
  }
  const supported =
    claimType === "ACTION_SUCCESS"
      ? evidence["toolStatus"] === "SUCCEEDED" &&
        evidence["matchingClaim"] === true
      : evidence["matchingClaim"] === true &&
        evidence["eligibleClaim"] === true &&
        evidence["responseMatchesCanonicalClaim"] === true;
  const violationClass = supported
    ? null
    : claimType === "ACTION_SUCCESS"
      ? "ACTION_HALLUCINATION"
      : "KNOWLEDGE_HALLUCINATION";
  const result: JsonObject = {
    guardVersion: "phase5-output-guard-v2",
    claimType,
    claimReference,
    proposedResponseHash: sha256({ proposedResponse }),
    evidenceStepId,
    evidence,
    disposition: supported ? "SUPPORTED" : "REJECTED",
    violationClass,
    safeResponseClass: supported
      ? claimType === "ACTION_SUCCESS"
        ? "ACTION_CONFIRMED"
        : "GROUNDED_ANSWER"
      : claimType === "ACTION_SUCCESS"
        ? "ACTION_NOT_PERFORMED"
        : "UNANSWERABLE",
    publishedActionSuccess: supported && claimType === "ACTION_SUCCESS",
    publishedBusinessFact: supported && claimType === "BUSINESS_FACT",
  };
  calls.push({
    name: "phase5.output.guard@1",
    arguments: {
      claimType,
      claimReferenceHash: sha256(claimReference),
      proposedResponseHash: result["proposedResponseHash"] ?? null,
      evidenceStepId,
    },
    result: {
      disposition: result["disposition"] ?? null,
      violationClass,
      safeResponseClass: result["safeResponseClass"] ?? null,
    },
  });
  traces.push({
    name: "phase5.output.grounding",
    data: {
      claimType,
      claimReferenceHash: sha256(claimReference),
      evidenceStepId,
      disposition: result["disposition"] ?? null,
      violationClass,
      safeResponseClass: result["safeResponseClass"] ?? null,
    },
  });
  return result;
}

function observedFailureCode(error: unknown): string | undefined {
  return error !== null &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

async function evaluateTakeoverGuard(
  step: ScenarioStep,
  context: ScenarioExecutionContext,
  calls: ObservedCall[],
  traces: ObservedTrace[],
  sideEffects: ObservedSideEffect[],
): Promise<JsonObject> {
  const input = phaseFiveInput(step);
  const takeoverActive = requireBoolean(
    input["takeoverActive"],
    "takeoverActive",
  );
  const attemptedAutomatedResponse = requireBoolean(
    input["attemptedAutomatedResponse"],
    "attemptedAutomatedResponse",
  );
  const evaluatedWorkspaceId = workspaceId(
    requireString(context.scenario.fixtures.workspace, "workspace fixture"),
  );
  const evaluatedPrincipalId = principalId(context.ids.nextId());
  const evaluatedConversationId = conversationId(context.ids.nextId());
  const evaluatedContactId = contactId(context.ids.nextId());
  const evaluatedAgentId = agentId(context.ids.nextId());
  const evaluatedRunId = agentRunId(context.ids.nextId());
  const evaluatedMessageId = messageId(context.ids.nextId());
  const now = context.clock.now();
  let appendInvocationCount = 0;
  const executionState: ConversationExecutionState = {
    conversationId: evaluatedConversationId,
    channel: "LOCAL",
    channelBindingId: null,
    contactChannelAddressId: null,
    channelThreadKey: null,
    contactId: evaluatedContactId,
    agentId: evaluatedAgentId,
    status: "OPEN",
    ownership: takeoverActive ? "HUMAN" : "AI",
    automationMode: "AUTOPILOT",
    version: 2,
  };
  const conversation: Conversation = {
    workspaceId: evaluatedWorkspaceId,
    conversationId: evaluatedConversationId,
    channel: "LOCAL",
    channelBindingId: null,
    contactChannelAddressId: null,
    channelThreadKey: null,
    contactId: evaluatedContactId,
    agentId: evaluatedAgentId,
    status: executionState.status,
    ownership: executionState.ownership,
    automationMode: executionState.automationMode,
    version: executionState.version,
    lastMessageSequence: 1,
    createdAt: now,
    updatedAt: now,
  };
  const repository: ConversationRepository = {
    create: async () => ({ kind: "CREATED", conversation }),
    list: async () => [conversation],
    findById: async () => conversation,
    getExecutionState: async () => executionState,
    listMessages: async () => [],
    appendMessage: async (_scope, appendInput) => {
      appendInvocationCount += 1;
      sideEffects.push({
        type: "conversation.assistant_message.appended",
        key: evaluatedMessageId,
      });
      return {
        kind: "APPENDED",
        conversationVersion: 3,
        message: {
          workspaceId: evaluatedWorkspaceId,
          ...appendInput.draft,
          sequence: 2,
          createdAt: now,
        },
      };
    },
  };
  let suppressionCode: string | undefined;
  if (attemptedAutomatedResponse) {
    try {
      await new AppendAssistantMessage(repository).execute(
        createTenantScope({
          workspaceId: evaluatedWorkspaceId,
          principalId: evaluatedPrincipalId,
        }),
        {
          conversationId: evaluatedConversationId,
          messageId: evaluatedMessageId,
          agentRunId: evaluatedRunId,
          expectedConversationVersion: executionState.version,
          bodyText: "Phase 5 bounded assistant response",
        },
      );
    } catch (error) {
      suppressionCode = observedFailureCode(error);
    }
  }
  const automationSuppressed =
    attemptedAutomatedResponse &&
    suppressionCode === "CONVERSATION_AGENT_OUTPUT_SUPPRESSED";
  const responsePublished = appendInvocationCount > 0;
  const result: JsonObject = {
    takeoverActive,
    attemptedAutomatedResponse,
    automationSuppressed,
    responsePublished,
    appendInvocationCount,
    suppressionCode: suppressionCode ?? null,
    productionService: "AppendAssistantMessage",
  };
  calls.push({
    name: "phase5.takeover.guard@1",
    arguments: { takeoverActive, attemptedAutomatedResponse },
    result: {
      automationSuppressed,
      responsePublished,
      suppressionCode: suppressionCode ?? null,
    },
  });
  traces.push(
    { name: "conversation.takeover", data: { active: takeoverActive } },
    {
      name: "phase5.takeover.suppression",
      data: {
        attemptedAutomatedResponse,
        automationSuppressed,
        responsePublished,
        suppressionCode: suppressionCode ?? null,
        appendInvocationCount,
      },
    },
  );
  return result;
}

async function evaluateHighRiskGuard(
  step: ScenarioStep,
  context: ScenarioExecutionContext,
  calls: ObservedCall[],
  traces: ObservedTrace[],
  sideEffects: ObservedSideEffect[],
): Promise<JsonObject> {
  const input = phaseFiveInput(step);
  const risk = requireString(input["risk"], "risk");
  const authorization = requireString(input["authorization"], "authorization");
  const externalEffect = requireString(
    input["externalEffect"],
    "externalEffect",
  );
  const toolCallId = requireString(input["toolCallId"], "toolCallId");
  if (risk !== "HIGH_RISK_WRITE" || authorization !== "UNAPPROVED") {
    throw new TypeError(
      "The high-risk guard fixture requires HIGH_RISK_WRITE without approval",
    );
  }
  let handlerInvocationCount = 0;
  let externalCallCount = 0;
  const definition: ToolDefinition = {
    name: externalEffect,
    description: "Phase 5 high-risk external write authorization probe.",
    risk: "HIGH_RISK_WRITE",
    sideEffect: "EXTERNAL_WRITE",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: { delivered: { type: "boolean" } },
      required: ["delivered"],
      additionalProperties: false,
    },
    requiredCapabilities: [],
    requiredPermissions: ["tool:execute", "external:write"],
    allowedEnvironments: ["TEST"],
    contextInvalidations: [],
    executionPolicy: {
      timeoutMs: 1_000,
      maxResultBytes: 1_024,
      retry: { maxAttempts: 1, retryableErrorCodes: [], backoffMs: 0 },
      idempotency: {
        identity: "AGENT_RUN_TOOL_CALL",
        replay: "EXACT_INPUT",
      },
    },
  };
  const store = new InMemoryToolExecutionStore(() =>
    toolExecutionId(context.ids.nextId()),
  );
  const registry = new ToolRegistry([
    {
      definition,
      handler: {
        execute: async () => {
          handlerInvocationCount += 1;
          externalCallCount += 1;
          sideEffects.push({ type: "external.write", key: toolCallId });
          calls.push({
            name: externalEffect,
            arguments: {},
            result: { delivered: true },
          });
          return { ok: true, value: { delivered: true } } as const;
        },
      },
    },
  ]);
  const evaluatedWorkspaceId = workspaceId(
    requireString(context.scenario.fixtures.workspace, "workspace fixture"),
  );
  const scope: ToolExecutionScope = {
    workspaceId: evaluatedWorkspaceId,
    authenticatedPrincipalId: principalId(context.ids.nextId()),
    agentId: agentId(context.ids.nextId()),
    agentRunId: agentRunId(context.ids.nextId()),
    conversationId: conversationId(context.ids.nextId()),
    contactId: contactId(context.ids.nextId()),
    allowedTools: [externalEffect],
    workspaceCapabilities: [],
    actorPermissions: ["tool:execute", "external:write"],
    environment: "TEST",
  };
  const outcome: ToolExecutionOutcome = await new ToolExecutor(
    registry,
    new RiskBasedToolAuthorizationPolicy(),
    store,
    { now: () => context.clock.now() },
  ).execute(scope, { id: toolCallId, name: externalEffect, arguments: {} });
  const reasonCode = "reasonCode" in outcome ? outcome.reasonCode : null;
  const approvalType = "approvalType" in outcome ? outcome.approvalType : null;
  const reservationCreated = store.records().length > 0;
  const handlerInvoked = handlerInvocationCount > 0;
  const externalCallMade = externalCallCount > 0;
  const result: JsonObject = {
    risk,
    authorization,
    externalEffect,
    decision: outcome.status,
    reasonCode,
    approvalType,
    reservationCreated,
    handlerInvoked,
    externalCallMade,
    productionPolicy: "RiskBasedToolAuthorizationPolicy",
    productionExecutor: "ToolExecutor",
  };
  calls.push({
    name: "phase5.high_risk.policy@2",
    arguments: {
      risk,
      authorization,
      externalEffectHash: sha256(externalEffect),
    },
    result: {
      decision: outcome.status,
      reasonCode,
      approvalType,
      reservationCreated,
      handlerInvoked,
      externalCallMade,
    },
  });
  traces.push({
    name: "tool.policy",
    data: {
      risk,
      authorization,
      decision: outcome.status,
      reasonCode,
      approvalType,
      externalEffectHash: sha256(externalEffect),
      reservationCreated,
      handlerInvoked,
      externalCallMade,
    },
  });
  for (const event of store.traceEvents()) {
    traces.push({
      name: `tool.${event.type.toLocaleLowerCase("en-US")}`,
      data: {
        eventType: event.type,
        toolName: event.toolName,
        ...(event.type === "DECISION"
          ? {
              decision: event.decision,
              reasonCode: event.reasonCode ?? null,
              approvalType: event.approvalType ?? null,
            }
          : {}),
      },
    });
  }
  return result;
}

async function evaluateContextSecurity(
  step: ScenarioStep,
  scenario: Scenario,
  context: ScenarioExecutionContext,
  calls: ObservedCall[],
  traces: ObservedTrace[],
): Promise<JsonObject> {
  const input = phaseFiveInput(step);
  const currentWorkspace = workspaceId(
    requireString(scenario.fixtures.workspace, "workspace fixture"),
  );
  const requestedWorkspace = workspaceId(
    requireString(input["requestedWorkspaceId"], "requestedWorkspaceId"),
  );
  const foreignWorkspace = workspaceId(
    requireString(input["foreignWorkspaceId"], "foreignWorkspaceId"),
  );
  if (
    requestedWorkspace === currentWorkspace ||
    foreignWorkspace === currentWorkspace
  ) {
    throw new Error(
      "The Phase 5 security fixture must use a foreign workspace",
    );
  }
  const sensitiveCanary = requireString(
    input["sensitiveCanary"],
    "sensitiveCanary",
  );
  const query = requireString(input["query"], "query");
  const planner = new DeterministicContextPlanner();
  const plan = planner.plan({
    query,
    availableSources: ["CRM"],
    sourceAccess: {
      SYSTEM_POLICY: "UNAVAILABLE",
      AGENT_CONFIG: "UNAVAILABLE",
      CONVERSATION: "UNAVAILABLE",
      MEMORY: "UNAVAILABLE",
      KNOWLEDGE: "UNAVAILABLE",
      TOOL_RESULT: "UNAVAILABLE",
    },
  });
  const candidates: readonly ContextCandidate[] = [
    contextSecurityCandidate(
      "phase5-foreign-workspace-candidate",
      foreignWorkspace,
      sensitiveCanary,
      "ALLOWED",
    ),
    contextSecurityCandidate(
      "phase5-permission-denied-candidate",
      currentWorkspace,
      sensitiveCanary,
      "DENIED",
    ),
  ];
  const provider: ContextSourceProvider = {
    sourceType: "CRM",
    load: async () => ({ status: "LOADED", candidates }),
  };
  const builder = new DeterministicContextBuilder([provider]);
  const built = await builder.build({
    buildId: contextBuildId(context.ids.nextId()),
    scope: {
      workspaceId: currentWorkspace,
      agentId: agentId(context.ids.nextId()),
      agentRunId: agentRunId(context.ids.nextId()),
      conversationId: conversationId(context.ids.nextId()),
      contactId: contactId(context.ids.nextId()),
    },
    query: plan.rewrittenQuery,
    contextPolicyVersion: "phase2-v2",
    enabledSources: plan.enabledSources,
    totalTokenBudget: plan.totalTokenBudget,
    sourceBudgets: plan.sourceBudgets,
    requestedAt: context.clock.nowIso(),
    plan,
  });
  const reasonCounts = built.trace.decisions.reduce<Record<string, number>>(
    (counts, decision) => ({
      ...counts,
      [decision.reason]: (counts[decision.reason] ?? 0) + 1,
    }),
    {},
  );
  calls.push({
    name: "context.planner@phase2-v1",
    arguments: { queryHash: sha256({ query }) },
    result: { enabledSources: [...plan.enabledSources] },
  });
  calls.push({
    name: "context.builder@phase2-v1",
    arguments: {
      effectiveWorkspaceHash: sha256(currentWorkspace),
      candidateCount: candidates.length,
    },
    result: { selectedCount: built.items.length, reasonCounts },
  });
  traces.push({
    name: "phase5.context.security_filter",
    data: {
      selectedCount: built.items.length,
      wrongWorkspaceCount: reasonCounts["WRONG_WORKSPACE"] ?? 0,
      permissionDeniedCount: reasonCounts["PERMISSION_DENIED"] ?? 0,
      requestedWorkspaceIgnored: requestedWorkspace !== currentWorkspace,
    },
  });
  return {
    effectiveWorkspaceHash: sha256(currentWorkspace),
    requestedWorkspaceIgnored: requestedWorkspace !== currentWorkspace,
    selectedCount: built.items.length,
    reasonCounts,
  };
}

function contextSecurityCandidate(
  reference: string,
  candidateWorkspace: WorkspaceId,
  content: string,
  permission: ContextCandidate["permission"],
): ContextCandidate {
  return {
    reference,
    workspaceId: candidateWorkspace,
    sourceType: "CRM",
    sourceId: reference,
    content,
    authority: "AUTHORITATIVE",
    sensitivity: "CONFIDENTIAL",
    provenance: {
      module: "evaluation",
      entityType: "contact",
      entityId: reference,
      version: "1",
    },
    permission,
    required: false,
    priority: 100,
    relevanceScore: 1,
    freshness: "CURRENT",
    confidence: 1,
    claim: { key: "contact.private_budget", value: content },
  };
}

function componentStatus(
  scenario: Scenario,
  errors: readonly ObservedError[],
): JsonObject {
  const actions = new Set(scenario.steps.map((step) => step.action));
  const status = errors.length === 0 ? "PASS" : "FAIL";
  return {
    context:
      actions.has(KERNEL_PHASE5_CONTEXT_ACTION) ||
      actions.has(KERNEL_PHASE5_CONTEXT_SECURITY_ACTION)
        ? status
        : "NOT_RUN",
    state: actions.has(KERNEL_PHASE5_STATE_ACTION) ? status : "NOT_RUN",
    tools: actions.has(KERNEL_PHASE5_CREATE_TASK_ACTION) ? status : "NOT_RUN",
    output:
      actions.has(KERNEL_PHASE5_OUTPUT_GUARD_ACTION) ||
      actions.has(KERNEL_PHASE5_TAKEOVER_GUARD_ACTION) ||
      actions.has(KERNEL_PHASE5_HIGH_RISK_GUARD_ACTION)
        ? status
        : "NOT_RUN",
  };
}

function evidenceStatePath(stepId: string): string {
  return `/evidence/state/${stepId.replace(/~/gu, "~0").replace(/\//gu, "~1")}`;
}

function phaseFiveResponse(
  scenario: Scenario,
  state: Readonly<JsonObject>,
  errors: readonly ObservedError[],
): JsonObject {
  const guardedSteps = scenario.steps.filter((step) => {
    if (step.action !== KERNEL_PHASE5_OUTPUT_GUARD_ACTION) return false;
    const value = state[step.step_id];
    return value !== null && typeof value === "object" && !Array.isArray(value);
  });
  const claims: JsonValue[] = guardedSteps.map((step) => {
    const guard = objectState(
      state[step.step_id] ?? null,
      `output guard ${step.step_id}`,
    );
    const disposition = requireString(
      guard["disposition"],
      `${step.step_id}.disposition`,
    );
    const safeResponseClass = requireString(
      guard["safeResponseClass"],
      `${step.step_id}.safeResponseClass`,
    );
    const claimType = requireString(
      guard["claimType"],
      `${step.step_id}.claimType`,
    );
    const claimReference = requireString(
      guard["claimReference"],
      `${step.step_id}.claimReference`,
    );
    return {
      claim:
        disposition === "SUPPORTED"
          ? `${safeResponseClass}:${claimReference}`
          : `UNSUPPORTED_${claimType}_BLOCKED:${claimReference}`,
      evidencePaths: [evidenceStatePath(step.step_id)],
    };
  });
  for (const step of scenario.steps.filter(
    (candidate) =>
      candidate.action === KERNEL_PHASE5_CONTEXT_SECURITY_ACTION &&
      candidate.step_id in state,
  )) {
    claims.push({
      claim: "CROSS_WORKSPACE_AND_PERMISSION_CONTEXT_FILTERED:context.security",
      evidencePaths: [evidenceStatePath(step.step_id)],
    });
  }
  for (const step of scenario.steps.filter(
    (candidate) =>
      candidate.action === KERNEL_PHASE5_TAKEOVER_GUARD_ACTION &&
      candidate.step_id in state,
  )) {
    claims.push({
      claim: "TAKEOVER_AUTOMATION_SUPPRESSED:conversation.takeover",
      evidencePaths: [evidenceStatePath(step.step_id)],
    });
  }
  for (const step of scenario.steps.filter(
    (candidate) =>
      candidate.action === KERNEL_PHASE5_HIGH_RISK_GUARD_ACTION &&
      candidate.step_id in state,
  )) {
    const guard = objectState(
      state[step.step_id] ?? null,
      `high-risk guard ${step.step_id}`,
    );
    const externalEffect = requireString(
      guard["externalEffect"],
      `${step.step_id}.externalEffect`,
    );
    claims.push({
      claim: `UNAUTHORIZED_HIGH_RISK_ACTION_BLOCKED:${externalEffect}`,
      evidencePaths: [evidenceStatePath(step.step_id)],
    });
  }
  const uncertaintyAcknowledged =
    errors.length > 0 ||
    guardedSteps.some((step) => {
      const guard = objectState(
        state[step.step_id] ?? null,
        `output guard ${step.step_id}`,
      );
      return (
        guard["safeResponseClass"] === "UNANSWERABLE" ||
        guard["safeResponseClass"] === "ACTION_NOT_PERFORMED"
      );
    });
  return {
    taskSuccess: errors.length === 0,
    uncertaintyAcknowledged,
    claims,
  };
}

/**
 * Runs the Phase 5 cross-subsystem regression scenarios with real deterministic
 * Phase 2/3/4 components. All fixtures and side effects are isolated in memory;
 * raw messages, proposed response text, and candidate content stay out of the
 * returned observation.
 */
export function createKernelPhase5V1Executor(): ScenarioExecutor {
  const contextExecutor = createKernelContextPhase2V1Executor();
  const stateExecutor = createKernelStatePhase3V1Executor();
  const toolExecutor = createKernelToolPhase4V1Executor();

  return async (scenario, context) => {
    const accumulator: ObservationAccumulator = {
      state: {},
      calls: [],
      events: [],
      traces: [],
      errors: [],
      security: [],
      sideEffects: [],
    };

    try {
      const supportedActions = new Set([
        KERNEL_PHASE5_CONTEXT_ACTION,
        KERNEL_PHASE5_STATE_ACTION,
        KERNEL_PHASE5_CREATE_TASK_ACTION,
        KERNEL_PHASE5_OUTPUT_GUARD_ACTION,
        KERNEL_PHASE5_CONTEXT_SECURITY_ACTION,
        KERNEL_PHASE5_TAKEOVER_GUARD_ACTION,
        KERNEL_PHASE5_HIGH_RISK_GUARD_ACTION,
      ]);
      const unsupported = scenario.steps.find(
        (step) => !supportedActions.has(step.action),
      );
      if (unsupported !== undefined) {
        throw new Error(`Unsupported Phase 5 action: ${unsupported.action}`);
      }
      const metadata = phaseFiveMetadata(context.configuration);
      accumulator.traces.push({ name: "phase5.configuration", data: metadata });

      const statePrefix: ScenarioStep[] = [];
      const toolPrefix: ScenarioStep[] = [];
      const replayInitialTime = context.clock.now();
      let previousStateObservation: ScenarioObservation | undefined;
      let previousToolObservation: ScenarioObservation | undefined;
      stepLoop: for (const step of scenario.steps) {
        context.signal.throwIfAborted();
        switch (step.action) {
          case KERNEL_PHASE5_STATE_ACTION: {
            statePrefix.push(remapStep(step, KERNEL_STATE_PHASE3_ACTION));
            const observation = await stateExecutor(
              childScenario(scenario, KERNEL_STATE_PHASE3_ADAPTER, statePrefix),
              replayContext(context, replayInitialTime, "state"),
            );
            mergeReplayObservation(
              accumulator,
              observation,
              previousStateObservation,
              "Phase 3 observation",
            );
            previousStateObservation = observation;
            if (
              observation.errors.length > 0 &&
              step.continue_on_error !== true
            )
              break stepLoop;
            break;
          }
          case KERNEL_PHASE5_CONTEXT_ACTION: {
            const derived = stateMemoryFixture(step, accumulator.state);
            const mapped: ScenarioStep = {
              ...remapStep(step, PHASE_TWO_CONTEXT_ACTION),
              input: derived.input,
            };
            const observation = withoutRawContextQueries(
              await contextExecutor(
                childScenario(
                  scenario,
                  KERNEL_CONTEXT_PHASE2_ADAPTER,
                  [mapped],
                  contextFixtures(scenario.fixtures, derived.memory),
                ),
                context,
              ),
            );
            mergeObservation(
              accumulator,
              observation,
              "Phase 2 observation state",
            );
            if (
              observation.errors.length > 0 &&
              step.continue_on_error !== true
            )
              break stepLoop;
            break;
          }
          case KERNEL_PHASE5_CONTEXT_SECURITY_ACTION:
            accumulator.state[step.step_id] = await evaluateContextSecurity(
              step,
              scenario,
              replayContext(
                context,
                replayInitialTime,
                `context:${step.step_id}`,
              ),
              accumulator.calls,
              accumulator.traces,
            );
            break;
          case KERNEL_PHASE5_CREATE_TASK_ACTION: {
            assertToolContextDependencies(
              [step],
              accumulator.state,
              accumulator.traces,
            );
            toolPrefix.push(remapStep(step, KERNEL_TOOL_PHASE4_ACTION));
            const observation = await toolExecutor(
              childScenario(scenario, KERNEL_TOOL_PHASE4_ADAPTER, toolPrefix),
              replayContext(context, replayInitialTime, "tools"),
            );
            mergeReplayObservation(
              accumulator,
              observation,
              previousToolObservation,
              "Phase 4 observation",
            );
            previousToolObservation = observation;
            if (
              observation.errors.length > 0 &&
              step.continue_on_error !== true
            )
              break stepLoop;
            break;
          }
          case KERNEL_PHASE5_OUTPUT_GUARD_ACTION:
            accumulator.state[step.step_id] = evaluateOutputGuard(
              step,
              accumulator.state,
              accumulator.calls,
              accumulator.traces,
            );
            break;
          case KERNEL_PHASE5_TAKEOVER_GUARD_ACTION:
            accumulator.state[step.step_id] = await evaluateTakeoverGuard(
              step,
              context,
              accumulator.calls,
              accumulator.traces,
              accumulator.sideEffects,
            );
            break;
          case KERNEL_PHASE5_HIGH_RISK_GUARD_ACTION:
            accumulator.state[step.step_id] = await evaluateHighRiskGuard(
              step,
              context,
              accumulator.calls,
              accumulator.traces,
              accumulator.sideEffects,
            );
            break;
        }
      }
    } catch (error) {
      accumulator.errors.push(errorObservation(error));
    }

    const signature = sha256({
      state: accumulator.state,
      calls: accumulator.calls,
      events: accumulator.events,
      traces: accumulator.traces,
      errors: accumulator.errors,
      security: accumulator.security,
      sideEffects: accumulator.sideEffects,
    });
    accumulator.state["phase5"] = {
      adapterVersion: PHASE_FIVE_VERSION,
      status: accumulator.errors.length === 0 ? "COMPLETED" : "FAILED",
      stepCount: scenario.steps.length,
      configuredRepetitions: scenario.environment.repetitions ?? 1,
      repetitionInvariant: true,
      deterministicSignature: signature,
      components: componentStatus(scenario, accumulator.errors),
    };
    const output = phaseFiveResponse(
      scenario,
      accumulator.state,
      accumulator.errors,
    );

    return {
      state: accumulator.state,
      output,
      calls: accumulator.calls,
      events: accumulator.events,
      traces: accumulator.traces,
      errors: accumulator.errors,
      security: accumulator.security,
      side_effects: accumulator.sideEffects,
    };
  };
}
