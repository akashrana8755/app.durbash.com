import { describe, expect, it } from "vitest";

import { conversationId, workspaceId } from "@durbash/shared";

import { SignedPageCursorCodec } from "./page-cursor.js";

const WORKSPACE_A = workspaceId("00000000-0000-7000-8000-000000000001");
const WORKSPACE_B = workspaceId("00000000-0000-7000-8000-000000000002");
const CONVERSATION_A = conversationId("00000000-0000-7000-8000-000000000003");
const CONVERSATION_B = conversationId("00000000-0000-7000-8000-000000000004");
const CONTACT = "00000000-0000-7000-8000-000000000005";
const MESSAGE = "00000000-0000-7000-8000-000000000006";
const CURRENT_SECRET = "current-page-cursor-secret-32-bytes-minimum";
const PREVIOUS_SECRET = "previous-page-cursor-secret-32-bytes-minimum";

describe("SignedPageCursorCodec", () => {
  it("round-trips deterministic tenant- and resource-bound positions", () => {
    const codec = new SignedPageCursorCodec(CURRENT_SECRET);
    const position = {
      createdAt: "2026-09-02T12:34:56.123456Z",
      contactId: CONTACT,
    };

    const cursor = codec.encodeContacts(WORKSPACE_A, position);

    expect(codec.encodeContacts(WORKSPACE_A, position)).toBe(cursor);
    expect(codec.decodeContacts(WORKSPACE_A, cursor)).toEqual(position);
    expect(() => codec.decodeContacts(WORKSPACE_B, cursor)).toThrowError(
      expect.objectContaining({ code: "PAGINATION_CURSOR_INVALID" }),
    );
    expect(() => codec.decodeConversations(WORKSPACE_A, cursor)).toThrowError(
      expect.objectContaining({ code: "PAGINATION_CURSOR_INVALID" }),
    );
  });

  it("round-trips conversation and message keyset positions", () => {
    const codec = new SignedPageCursorCodec(CURRENT_SECRET);
    const conversationPosition = {
      updatedAt: "2026-09-02T13:00:00.000001Z",
      conversationId: CONVERSATION_A,
    };
    const messagePosition = {
      sequence: "9007199254740993",
      messageId: MESSAGE,
    };

    const conversationCursor = codec.encodeConversations(
      WORKSPACE_A,
      conversationPosition,
    );
    const messageCursor = codec.encodeConversationMessages(
      WORKSPACE_A,
      CONVERSATION_A,
      messagePosition,
    );

    expect(codec.decodeConversations(WORKSPACE_A, conversationCursor)).toEqual(
      conversationPosition,
    );
    expect(
      codec.decodeConversationMessages(
        WORKSPACE_A,
        CONVERSATION_A,
        messageCursor,
      ),
    ).toEqual(messagePosition);
    expect(() =>
      codec.decodeConversationMessages(
        WORKSPACE_A,
        CONVERSATION_B,
        messageCursor,
      ),
    ).toThrowError(
      expect.objectContaining({ code: "PAGINATION_CURSOR_INVALID" }),
    );
  });

  it("accepts the previous key during rotation but signs with the current key", () => {
    const previousCodec = new SignedPageCursorCodec(PREVIOUS_SECRET);
    const rotatingCodec = new SignedPageCursorCodec(
      CURRENT_SECRET,
      PREVIOUS_SECRET,
    );
    const currentOnlyCodec = new SignedPageCursorCodec(CURRENT_SECRET);
    const position = {
      createdAt: "2026-09-02T12:34:56.123456Z",
      contactId: CONTACT,
    };

    const oldCursor = previousCodec.encodeContacts(WORKSPACE_A, position);
    const newCursor = rotatingCodec.encodeContacts(WORKSPACE_A, position);

    expect(rotatingCodec.decodeContacts(WORKSPACE_A, oldCursor)).toEqual(
      position,
    );
    expect(currentOnlyCodec.decodeContacts(WORKSPACE_A, newCursor)).toEqual(
      position,
    );
    expect(() =>
      currentOnlyCodec.decodeContacts(WORKSPACE_A, oldCursor),
    ).toThrow(expect.objectContaining({ code: "PAGINATION_CURSOR_INVALID" }));
  });

  it("fails closed for tampering, malformed tokens, and the wrong signing key", () => {
    const codec = new SignedPageCursorCodec(CURRENT_SECRET);
    const wrongCodec = new SignedPageCursorCodec(
      "different-page-cursor-secret-32-bytes-minimum",
    );
    const cursor = codec.encodeContacts(WORKSPACE_A, {
      createdAt: "2026-09-02T12:34:56.123456Z",
      contactId: CONTACT,
    });
    const tampered = `${cursor.slice(0, -1)}${cursor.endsWith("A") ? "B" : "A"}`;

    for (const candidate of [
      tampered,
      "not-a-cursor",
      `a.${"a".repeat(1024)}`,
    ]) {
      expect(() => codec.decodeContacts(WORKSPACE_A, candidate)).toThrowError(
        expect.objectContaining({ code: "PAGINATION_CURSOR_INVALID" }),
      );
    }
    expect(() => wrongCodec.decodeContacts(WORKSPACE_A, cursor)).toThrowError(
      expect.objectContaining({ code: "PAGINATION_CURSOR_INVALID" }),
    );
  });

  it("rejects undersized current and previous secrets", () => {
    expect(() => new SignedPageCursorCodec("too-short")).toThrow(RangeError);
    expect(
      () => new SignedPageCursorCodec(CURRENT_SECRET, "too-short"),
    ).toThrow(RangeError);
  });
});
