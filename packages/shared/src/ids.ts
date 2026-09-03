import { validate as isUuid, v7 as uuidV7 } from "uuid";

import { brand, type Brand } from "./brand.js";
import { applicationFailure } from "./result.js";

export type WorkspaceId = Brand<string, "WorkspaceId">;
export type PrincipalId = Brand<string, "PrincipalId">;
export type AgentId = Brand<string, "AgentId">;
export type ContactId = Brand<string, "ContactId">;
export type OpportunityId = Brand<string, "OpportunityId">;
export type ConversationId = Brand<string, "ConversationId">;
export type MessageId = Brand<string, "MessageId">;
export type AgentRunId = Brand<string, "AgentRunId">;
export type AgentRunEventId = Brand<string, "AgentRunEventId">;
export type ModelInvocationId = Brand<string, "ModelInvocationId">;
export type ToolExecutionId = Brand<string, "ToolExecutionId">;
export type MemoryId = Brand<string, "MemoryId">;
export type MemoryCandidateId = Brand<string, "MemoryCandidateId">;
export type KnowledgeBaseId = Brand<string, "KnowledgeBaseId">;
export type KnowledgeSourceId = Brand<string, "KnowledgeSourceId">;
export type KnowledgeVersionId = Brand<string, "KnowledgeVersionId">;
export type KnowledgeChunkId = Brand<string, "KnowledgeChunkId">;
export type KnowledgeArtifactId = Brand<string, "KnowledgeArtifactId">;
export type KnowledgeIngestionId = Brand<string, "KnowledgeIngestionId">;
export type RetrievalRunId = Brand<string, "RetrievalRunId">;
export type ContextBuildId = Brand<string, "ContextBuildId">;
export type RequestId = Brand<string, "RequestId">;
export type TraceId = Brand<string, "TraceId">;
export type EventId = Brand<string, "EventId">;
export type JobId = Brand<string, "JobId">;

export interface IdGenerator {
  next(): string;
}

export class UuidV7Generator implements IdGenerator {
  next(): string {
    return uuidV7();
  }
}

function parseUuid<Name extends string>(
  value: string,
  name: Name,
): Brand<string, Name> {
  if (!isUuid(value)) {
    throw applicationFailure({
      code: "INVALID_IDENTIFIER",
      category: "VALIDATION",
      retryable: false,
      safeMessage: `${name} must be a UUID`,
    });
  }

  return brand<string, Name>(value.toLowerCase());
}

export const workspaceId = (value: string): WorkspaceId =>
  parseUuid(value, "WorkspaceId");
export const principalId = (value: string): PrincipalId =>
  parseUuid(value, "PrincipalId");
export const agentId = (value: string): AgentId => parseUuid(value, "AgentId");
export const contactId = (value: string): ContactId =>
  parseUuid(value, "ContactId");
export const opportunityId = (value: string): OpportunityId =>
  parseUuid(value, "OpportunityId");
export const conversationId = (value: string): ConversationId =>
  parseUuid(value, "ConversationId");
export const messageId = (value: string): MessageId =>
  parseUuid(value, "MessageId");
export const agentRunId = (value: string): AgentRunId =>
  parseUuid(value, "AgentRunId");
export const agentRunEventId = (value: string): AgentRunEventId =>
  parseUuid(value, "AgentRunEventId");
export const modelInvocationId = (value: string): ModelInvocationId =>
  parseUuid(value, "ModelInvocationId");
export const toolExecutionId = (value: string): ToolExecutionId =>
  parseUuid(value, "ToolExecutionId");
export const memoryId = (value: string): MemoryId =>
  parseUuid(value, "MemoryId");
export const memoryCandidateId = (value: string): MemoryCandidateId =>
  parseUuid(value, "MemoryCandidateId");
export const knowledgeBaseId = (value: string): KnowledgeBaseId =>
  parseUuid(value, "KnowledgeBaseId");
export const knowledgeSourceId = (value: string): KnowledgeSourceId =>
  parseUuid(value, "KnowledgeSourceId");
export const knowledgeVersionId = (value: string): KnowledgeVersionId =>
  parseUuid(value, "KnowledgeVersionId");
export const knowledgeChunkId = (value: string): KnowledgeChunkId =>
  parseUuid(value, "KnowledgeChunkId");
export const knowledgeArtifactId = (value: string): KnowledgeArtifactId =>
  parseUuid(value, "KnowledgeArtifactId");
export const knowledgeIngestionId = (value: string): KnowledgeIngestionId =>
  parseUuid(value, "KnowledgeIngestionId");
export const retrievalRunId = (value: string): RetrievalRunId =>
  parseUuid(value, "RetrievalRunId");
export const contextBuildId = (value: string): ContextBuildId =>
  parseUuid(value, "ContextBuildId");
export const requestId = (value: string): RequestId =>
  parseUuid(value, "RequestId");
export const traceId = (value: string): TraceId => parseUuid(value, "TraceId");
export const eventId = (value: string): EventId => parseUuid(value, "EventId");
export const jobId = (value: string): JobId => parseUuid(value, "JobId");
