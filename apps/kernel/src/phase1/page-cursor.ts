import { createHmac, timingSafeEqual, type BinaryLike } from "node:crypto";

import {
  applicationFailure,
  type ConversationId,
  type WorkspaceId,
} from "@durbash/shared";

const CURSOR_VERSION = 1;
const MAX_CURSOR_LENGTH = 1024;
const MIN_SECRET_BYTES = 32;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MICROSECOND_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const POSITIVE_BIGINT_PATTERN = /^[1-9]\d{0,18}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_POSTGRES_BIGINT = 9_223_372_036_854_775_807n;

export interface ContactPagePosition {
  readonly createdAt: string;
  readonly contactId: string;
}

export interface ConversationPagePosition {
  readonly updatedAt: string;
  readonly conversationId: string;
}

export interface ConversationMessagesPagePosition {
  readonly sequence: string;
  readonly messageId: string;
}

export interface PageCursorCodec {
  encodeContacts(
    workspaceId: WorkspaceId,
    position: ContactPagePosition,
  ): string;
  decodeContacts(workspaceId: WorkspaceId, cursor: string): ContactPagePosition;
  encodeConversations(
    workspaceId: WorkspaceId,
    position: ConversationPagePosition,
  ): string;
  decodeConversations(
    workspaceId: WorkspaceId,
    cursor: string,
  ): ConversationPagePosition;
  encodeConversationMessages(
    workspaceId: WorkspaceId,
    conversationId: ConversationId,
    position: ConversationMessagesPagePosition,
  ): string;
  decodeConversationMessages(
    workspaceId: WorkspaceId,
    conversationId: ConversationId,
    cursor: string,
  ): ConversationMessagesPagePosition;
}

type CursorPayload = Readonly<Record<string, unknown>>;

/**
 * Stateless HMAC-SHA256 cursor codec. Cursor payloads are signed with the
 * current key and may be verified with one previous key during rotation.
 * Payload scope is never used as database authority; it is checked against
 * the already-authenticated actor before a keyset position is returned.
 */
export class SignedPageCursorCodec implements PageCursorCodec {
  readonly #signingKey: Buffer;
  readonly #verificationKeys: readonly Buffer[];

  constructor(currentSecret: BinaryLike, previousSecret?: BinaryLike) {
    this.#signingKey = cursorKey(currentSecret, "current");
    this.#verificationKeys = Object.freeze([
      this.#signingKey,
      ...(previousSecret === undefined
        ? []
        : [cursorKey(previousSecret, "previous")]),
    ]);
  }

  encodeContacts(
    workspaceId: WorkspaceId,
    position: ContactPagePosition,
  ): string {
    requireTimestamp(position.createdAt);
    requireUuid(position.contactId);
    return this.#encode({
      v: CURSOR_VERSION,
      resource: "contacts",
      workspaceId,
      createdAt: position.createdAt,
      contactId: position.contactId,
    });
  }

  decodeContacts(
    workspaceId: WorkspaceId,
    cursor: string,
  ): ContactPagePosition {
    const payload = this.#decode(cursor);
    requireExactKeys(payload, [
      "v",
      "resource",
      "workspaceId",
      "createdAt",
      "contactId",
    ]);
    requireScope(payload, "contacts", workspaceId);
    const createdAt = requireTimestamp(payload["createdAt"]);
    const contactId = requireUuid(payload["contactId"]);
    return { createdAt, contactId };
  }

  encodeConversations(
    workspaceId: WorkspaceId,
    position: ConversationPagePosition,
  ): string {
    requireTimestamp(position.updatedAt);
    requireUuid(position.conversationId);
    return this.#encode({
      v: CURSOR_VERSION,
      resource: "conversations",
      workspaceId,
      updatedAt: position.updatedAt,
      conversationId: position.conversationId,
    });
  }

  decodeConversations(
    workspaceId: WorkspaceId,
    cursor: string,
  ): ConversationPagePosition {
    const payload = this.#decode(cursor);
    requireExactKeys(payload, [
      "v",
      "resource",
      "workspaceId",
      "updatedAt",
      "conversationId",
    ]);
    requireScope(payload, "conversations", workspaceId);
    const updatedAt = requireTimestamp(payload["updatedAt"]);
    const conversationId = requireUuid(payload["conversationId"]);
    return { updatedAt, conversationId };
  }

  encodeConversationMessages(
    workspaceId: WorkspaceId,
    conversationId: ConversationId,
    position: ConversationMessagesPagePosition,
  ): string {
    requireSequence(position.sequence);
    requireUuid(position.messageId);
    return this.#encode({
      v: CURSOR_VERSION,
      resource: "conversation_messages",
      workspaceId,
      conversationId,
      sequence: position.sequence,
      messageId: position.messageId,
    });
  }

  decodeConversationMessages(
    workspaceId: WorkspaceId,
    conversationId: ConversationId,
    cursor: string,
  ): ConversationMessagesPagePosition {
    const payload = this.#decode(cursor);
    requireExactKeys(payload, [
      "v",
      "resource",
      "workspaceId",
      "conversationId",
      "sequence",
      "messageId",
    ]);
    requireScope(payload, "conversation_messages", workspaceId);
    if (payload["conversationId"] !== conversationId) throw invalidCursor();
    const sequence = requireSequence(payload["sequence"]);
    const messageId = requireUuid(payload["messageId"]);
    return { sequence, messageId };
  }

  #encode(payload: CursorPayload): string {
    const encodedPayload = Buffer.from(
      JSON.stringify(payload),
      "utf8",
    ).toString("base64url");
    const signature = sign(encodedPayload, this.#signingKey);
    const cursor = `${encodedPayload}.${signature.toString("base64url")}`;
    if (cursor.length > MAX_CURSOR_LENGTH) throw invalidCursor();
    return cursor;
  }

  #decode(cursor: string): CursorPayload {
    if (cursor.length < 3 || cursor.length > MAX_CURSOR_LENGTH) {
      throw invalidCursor();
    }
    const segments = cursor.split(".");
    const encodedPayload = segments[0];
    const encodedSignature = segments[1];
    if (
      segments.length !== 2 ||
      encodedPayload === undefined ||
      encodedSignature === undefined ||
      !BASE64URL_PATTERN.test(encodedPayload) ||
      !BASE64URL_PATTERN.test(encodedSignature)
    ) {
      throw invalidCursor();
    }

    const signature = Buffer.from(encodedSignature, "base64url");
    if (
      signature.length !== 32 ||
      signature.toString("base64url") !== encodedSignature
    ) {
      throw invalidCursor();
    }
    const signatureMatches = this.#verificationKeys
      .map((key) => timingSafeEqual(signature, sign(encodedPayload, key)))
      .some(Boolean);
    if (!signatureMatches) throw invalidCursor();

    try {
      const decoded = Buffer.from(encodedPayload, "base64url");
      if (decoded.toString("base64url") !== encodedPayload) {
        throw invalidCursor();
      }
      const payload: unknown = JSON.parse(decoded.toString("utf8"));
      if (!isRecord(payload)) throw invalidCursor();
      return payload;
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "PAGINATION_CURSOR_INVALID"
      ) {
        throw error;
      }
      throw invalidCursor();
    }
  }
}

function cursorKey(secret: BinaryLike, label: string): Buffer {
  const key = Buffer.isBuffer(secret)
    ? Buffer.from(secret)
    : Buffer.from(secret as string);
  if (key.byteLength < MIN_SECRET_BYTES) {
    throw new RangeError(
      `The ${label} page cursor secret must contain at least ${MIN_SECRET_BYTES} bytes`,
    );
  }
  return key;
}

function sign(payload: string, key: Buffer): Buffer {
  return createHmac("sha256", key).update(payload, "ascii").digest();
}

function requireScope(
  payload: CursorPayload,
  resource: string,
  workspaceId: WorkspaceId,
): void {
  if (
    payload["v"] !== CURSOR_VERSION ||
    payload["resource"] !== resource ||
    payload["workspaceId"] !== workspaceId
  ) {
    throw invalidCursor();
  }
}

function requireExactKeys(
  payload: CursorPayload,
  expected: readonly string[],
): void {
  const keys = Object.keys(payload).sort();
  const expectedKeys = [...expected].sort();
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key, index) => key !== expectedKeys[index])
  ) {
    throw invalidCursor();
  }
}

function requireTimestamp(value: unknown): string {
  if (
    typeof value !== "string" ||
    !MICROSECOND_TIMESTAMP_PATTERN.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw invalidCursor();
  }
  return value;
}

function requireUuid(value: unknown): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw invalidCursor();
  }
  return value;
}

function requireSequence(value: unknown): string {
  if (
    typeof value !== "string" ||
    !POSITIVE_BIGINT_PATTERN.test(value) ||
    BigInt(value) > MAX_POSTGRES_BIGINT
  ) {
    throw invalidCursor();
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidCursor() {
  return applicationFailure({
    code: "PAGINATION_CURSOR_INVALID",
    category: "VALIDATION",
    retryable: false,
    safeMessage: "The pagination cursor is invalid",
  });
}
