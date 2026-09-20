import {
  agentId,
  agentRunId,
  conversationId,
  messageId,
} from "@durbash/shared";
import { describe, expect, it } from "vitest";

import {
  assertConversationStatusTransition,
  decideAgentExecution,
  normalizeMessageText,
  validateConversationChannelIdentity,
  validateMessageDraft,
} from "./conversation-rules.js";

describe("conversation rules", () => {
  it("allows only active autopilot AI or hybrid conversations", () => {
    expect(
      decideAgentExecution({
        status: "OPEN",
        ownership: "AI",
        automationMode: "AUTOPILOT",
      }),
    ).toEqual({ allowed: true });
    expect(
      decideAgentExecution({
        status: "OPEN",
        ownership: "HUMAN",
        automationMode: "AUTOPILOT",
      }),
    ).toEqual({ allowed: false, reason: "HUMAN_OWNED" });
    expect(
      decideAgentExecution({
        status: "OPEN",
        ownership: "HYBRID",
        automationMode: "ASSIST",
      }),
    ).toEqual({ allowed: false, reason: "ASSIST_MODE_REQUIRES_HUMAN" });
  });

  it("normalizes bounded text", () => {
    expect(normalizeMessageText("  Hello\r\nAmit  ")).toBe("Hello\nAmit");
    expect(() => normalizeMessageText("   ")).toThrowError(
      expect.objectContaining({ code: "CONVERSATION_INVALID_MESSAGE_TEXT" }),
    );
  });

  it("requires complete SMS identity and keeps local conversations unbound", () => {
    expect(
      validateConversationChannelIdentity({
        channel: "SMS",
        channelBindingId: "018f3d5e-7b8a-7000-8000-000000000020",
        contactChannelAddressId: "018f3d5e-7b8a-7000-8000-000000000021",
        channelThreadKey: "sms-thread-1",
      }),
    ).toMatchObject({ channel: "SMS", channelThreadKey: "sms-thread-1" });
    expect(() =>
      validateConversationChannelIdentity({
        channel: "SMS",
        channelBindingId: "018f3d5e-7b8a-7000-8000-000000000020",
        contactChannelAddressId: null,
        channelThreadKey: "sms-thread-1",
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "CONVERSATION_INVALID_CHANNEL_BINDING",
      }),
    );
    expect(() =>
      validateConversationChannelIdentity({
        channel: "LOCAL",
        channelBindingId: "018f3d5e-7b8a-7000-8000-000000000020",
        contactChannelAddressId: null,
        channelThreadKey: null,
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "CONVERSATION_INVALID_CHANNEL_BINDING",
      }),
    );
  });

  it("requires an agent-run reference for agent output", () => {
    expect(() =>
      validateMessageDraft({
        conversationId: conversationId("018f3d5e-7b8a-7000-8000-000000000001"),
        messageId: messageId("018f3d5e-7b8a-7000-8000-000000000002"),
        direction: "OUTBOUND",
        senderType: "AGENT",
        senderPrincipalId: null,
        senderAgentId: agentId("018f3d5e-7b8a-7000-8000-000000000010"),
        bodyText: "Hello",
        channelMessageKey: null,
        producerAgentRunId: null,
        persistenceStatus: "PERSISTED",
        deliveryStatus: null,
        providerMessageId: null,
      }),
    ).toThrowError(
      expect.objectContaining({ code: "CONVERSATION_INVALID_MESSAGE" }),
    );

    expect(
      validateMessageDraft({
        conversationId: conversationId("018f3d5e-7b8a-7000-8000-000000000001"),
        messageId: messageId("018f3d5e-7b8a-7000-8000-000000000002"),
        direction: "OUTBOUND",
        senderType: "AGENT",
        senderPrincipalId: null,
        senderAgentId: agentId("018f3d5e-7b8a-7000-8000-000000000010"),
        bodyText: " Hello ",
        channelMessageKey: null,
        producerAgentRunId: agentRunId("018f3d5e-7b8a-7000-8000-000000000003"),
        persistenceStatus: "PERSISTED",
        deliveryStatus: null,
        providerMessageId: null,
      }).bodyText,
    ).toBe("Hello");
  });

  it("keeps persistence and provider delivery state independent", () => {
    const draft = validateMessageDraft({
      conversationId: conversationId("018f3d5e-7b8a-7000-8000-000000000001"),
      messageId: messageId("018f3d5e-7b8a-7000-8000-000000000002"),
      direction: "OUTBOUND",
      senderType: "AGENT",
      senderPrincipalId: null,
      senderAgentId: agentId("018f3d5e-7b8a-7000-8000-000000000010"),
      bodyText: "Hello by SMS",
      channelMessageKey: null,
      producerAgentRunId: agentRunId("018f3d5e-7b8a-7000-8000-000000000003"),
      persistenceStatus: "PERSISTED",
      deliveryStatus: "PENDING",
      providerMessageId: null,
    });

    expect(draft.persistenceStatus).toBe("PERSISTED");
    expect(draft.deliveryStatus).toBe("PENDING");
    expect(() =>
      validateMessageDraft({
        ...draft,
        deliveryStatus: "SENT",
        providerMessageId: null,
      }),
    ).toThrowError(
      expect.objectContaining({ code: "CONVERSATION_INVALID_MESSAGE" }),
    );
  });

  it("rejects reopening an archived conversation", () => {
    expect(() =>
      assertConversationStatusTransition("ARCHIVED", "OPEN"),
    ).toThrowError(
      expect.objectContaining({
        code: "CONVERSATION_INVALID_STATUS_TRANSITION",
      }),
    );
  });

  it("keeps shared agent identifiers type-compatible", () => {
    expect(agentId("018f3d5e-7b8a-7000-8000-000000000010")).toBe(
      "018f3d5e-7b8a-7000-8000-000000000010",
    );
  });
});
