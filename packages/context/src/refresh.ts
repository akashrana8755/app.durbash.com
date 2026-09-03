import type { ContextSourceType } from "./types.js";

export type ContextInvalidation =
  | "AGENT_CONFIG_CHANGED"
  | "CONVERSATION_CHANGED"
  | "CRM_CHANGED"
  | "MEMORY_CHANGED"
  | "KNOWLEDGE_CHANGED"
  | "TOOL_RESULT_ADDED";

const INVALIDATION_SOURCES: Readonly<
  Record<ContextInvalidation, ContextSourceType>
> = {
  AGENT_CONFIG_CHANGED: "AGENT_CONFIG",
  CONVERSATION_CHANGED: "CONVERSATION",
  CRM_CHANGED: "CRM",
  MEMORY_CHANGED: "MEMORY",
  KNOWLEDGE_CHANGED: "KNOWLEDGE",
  TOOL_RESULT_ADDED: "TOOL_RESULT",
};

export function sourcesForContextInvalidations(
  invalidations: readonly ContextInvalidation[],
): readonly ContextSourceType[] {
  return [
    ...new Set(
      invalidations.map((invalidation) => INVALIDATION_SOURCES[invalidation]),
    ),
  ];
}
