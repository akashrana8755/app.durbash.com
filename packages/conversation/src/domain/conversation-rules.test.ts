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
      }).bodyText,
    ).toBe("Hello");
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
