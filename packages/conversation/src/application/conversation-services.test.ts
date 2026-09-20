import {
  agentId,
  agentRunId,
  contactId,
  conversationId,
  createTenantScope,
  messageId,
  principalId,
  workspaceId,
  type TenantScope,
} from "@durbash/shared";
import { expect, it } from "vitest";

import type {
  Conversation,
  ConversationExecutionState,
} from "../domain/conversation.js";
import { AppendAssistantMessage } from "./conversation-services.js";
import type { ConversationRepository } from "./ports/conversation-repository.js";

const WORKSPACE_ID = workspaceId("018f3d5e-7b8a-7000-8000-000000000001");
const CONVERSATION_ID = conversationId("018f3d5e-7b8a-7000-8000-000000000002");
const CONTACT_ID = contactId("018f3d5e-7b8a-7000-8000-000000000003");
const AGENT_ID = agentId("018f3d5e-7b8a-7000-8000-000000000004");
const RUN_ID = agentRunId("018f3d5e-7b8a-7000-8000-000000000005");
const MESSAGE_ID = messageId("018f3d5e-7b8a-7000-8000-000000000006");
const NOW = new Date("2026-08-31T12:00:00.000Z");

function scope(): TenantScope {
  return createTenantScope({
    workspaceId: WORKSPACE_ID,
    principalId: principalId("018f3d5e-7b8a-7000-8000-000000000012"),
  });
}

function conversation(): Conversation {
  return {
    workspaceId: WORKSPACE_ID,
    conversationId: CONVERSATION_ID,
    channel: "LOCAL",
    channelBindingId: null,
    contactChannelAddressId: null,
    channelThreadKey: null,
    contactId: CONTACT_ID,
    agentId: AGENT_ID,
    status: "OPEN",
    ownership: "AI",
    automationMode: "AUTOPILOT",
    version: 2,
    lastMessageSequence: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function executionState(
  overrides: Partial<ConversationExecutionState> = {},
): ConversationExecutionState {
  return {
    conversationId: CONVERSATION_ID,
    channel: "LOCAL",
    channelBindingId: null,
    contactChannelAddressId: null,
    channelThreadKey: null,
    contactId: CONTACT_ID,
    agentId: AGENT_ID,
    status: "OPEN",
    ownership: "AI",
    automationMode: "AUTOPILOT",
    version: 2,
    ...overrides,
  };
}

function repository(state: ConversationExecutionState): ConversationRepository {
  return {
    create: async () => ({ kind: "CREATED", conversation: conversation() }),
    list: async () => [conversation()],
    findById: async () => conversation(),
    getExecutionState: async () => state,
    listMessages: async () => [],
    appendMessage: async (_scope, input) => ({
      kind: "APPENDED",
      conversationVersion: 3,
      message: {
        workspaceId: WORKSPACE_ID,
        ...input.draft,
        sequence: 2,
        createdAt: NOW,
      },
    }),
  };
}

it("rechecks execution ownership before appending agent output", async () => {
  const service = new AppendAssistantMessage(repository(executionState()));
  const result = await service.execute(scope(), {
    conversationId: CONVERSATION_ID,
    messageId: MESSAGE_ID,
    agentRunId: RUN_ID,
    expectedConversationVersion: 2,
    bodyText: "  Sunday at 10:00 or 14:00 is available.  ",
  });

  expect(result.kind).toBe("APPENDED");
  if (result.kind === "APPENDED") {
    expect(result.message.bodyText).toBe(
      "Sunday at 10:00 or 14:00 is available.",
    );
  }
});

it("suppresses an agent response after human takeover", async () => {
  const service = new AppendAssistantMessage(
    repository(executionState({ ownership: "HUMAN" })),
  );

  await expect(
    service.execute(scope(), {
      conversationId: CONVERSATION_ID,
      messageId: MESSAGE_ID,
      agentRunId: RUN_ID,
      expectedConversationVersion: 2,
      bodyText: "This must not be sent",
    }),
  ).rejects.toMatchObject({ code: "CONVERSATION_AGENT_OUTPUT_SUPPRESSED" });
});
