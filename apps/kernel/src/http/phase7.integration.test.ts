import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type {
  ContactListResponse,
  ConversationListResponse,
  ConversationMessagesResponse,
} from "@durbash/contracts";

import { signDevelopmentToken } from "../auth/index.js";
import {
  createApplication,
  type KernelApplication,
} from "../composition/index.js";
import {
  loadTestConfig,
  principalA,
  principalB,
  workspaceA,
  workspaceB,
} from "../testing/test-environment.js";

const seededContactId = "10000000-0000-7000-8000-000000000001";
const fixtureContactId = "70000000-0000-7000-8000-000000000701";
const fixtureConversationId = "70000000-0000-7000-8000-000000000702";
const fixtureMessageIds = [
  "70000000-0000-7000-8000-000000000711",
  "70000000-0000-7000-8000-000000000712",
  "70000000-0000-7000-8000-000000000713",
] as const;

const config = loadTestConfig({ INTERNAL_HARNESS_ENABLED: "false" });
let application: KernelApplication | undefined;
let tokenA: string;
let tokenB: string;

describe("Phase 7 federated identity and product pagination", () => {
  beforeAll(async () => {
    await replacePaginationFixture();
    application = await createApplication(config);
    [tokenA, tokenB] = await Promise.all([
      signDevelopmentToken({
        auth: config.auth,
        workspaceId: workspaceA,
        principalId: principalA,
        principalType: "HUMAN",
      }),
      signDevelopmentToken({
        auth: config.auth,
        workspaceId: workspaceB,
        principalId: principalB,
        principalType: "HUMAN",
      }),
    ]);
  });

  afterAll(async () => {
    try {
      await application?.close();
    } finally {
      await removePaginationFixture();
    }
  });

  it("walks contact pages without skipping a microsecond boundary", async () => {
    const first = await productGet<ContactListResponse>(
      "/api/v1/contacts?limit=1",
      tokenA,
    );
    expect(first.contacts.map((contact) => contact.contactId)).toEqual([
      seededContactId,
    ]);
    expect(first.truncated).toBe(true);
    expect(first.nextCursor).toEqual(expect.any(String));

    const second = await productGet<ContactListResponse>(
      `/api/v1/contacts?limit=1&cursor=${encodeURIComponent(requireCursor(first.nextCursor))}`,
      tokenA,
    );
    expect(second.contacts.map((contact) => contact.contactId)).toEqual([
      fixtureContactId,
    ]);
    expect(second).toMatchObject({ truncated: false, nextCursor: null });
  });

  it("binds cursors to both tenant and resource", async () => {
    const first = await productGet<ContactListResponse>(
      "/api/v1/contacts?limit=1",
      tokenA,
    );
    const cursor = encodeURIComponent(requireCursor(first.nextCursor));

    const [wrongTenant, wrongResource] = await Promise.all([
      requireApplication().http.inject({
        method: "GET",
        url: `/api/v1/contacts?limit=1&cursor=${cursor}`,
        headers: { authorization: `Bearer ${tokenB}` },
      }),
      requireApplication().http.inject({
        method: "GET",
        url: `/api/v1/conversations?limit=1&cursor=${cursor}`,
        headers: { authorization: `Bearer ${tokenA}` },
      }),
    ]);

    for (const response of [wrongTenant, wrongResource]) {
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        error: { code: "PAGINATION_CURSOR_INVALID", retryable: false },
      });
    }
  });

  it("traverses conversation and chronological message pages", async () => {
    const conversations = await collectConversationIds();
    expect(conversations).toContain(fixtureConversationId);
    expect(new Set(conversations).size).toBe(conversations.length);

    const first = await productGet<ConversationMessagesResponse>(
      `/api/v1/conversations/${fixtureConversationId}/messages?limit=2`,
      tokenA,
    );
    expect(first.messages.map((message) => message.messageId)).toEqual([
      fixtureMessageIds[1],
      fixtureMessageIds[2],
    ]);
    expect(first.truncated).toBe(true);

    const second = await productGet<ConversationMessagesResponse>(
      `/api/v1/conversations/${fixtureConversationId}/messages?limit=2&cursor=${encodeURIComponent(requireCursor(first.nextCursor))}`,
      tokenA,
    );
    expect(second.messages.map((message) => message.messageId)).toEqual([
      fixtureMessageIds[0],
    ]);
    expect(second).toMatchObject({ truncated: false, nextCursor: null });
  });
});

async function productGet<T>(path: string, token: string): Promise<T> {
  const response = await requireApplication().http.inject({
    method: "GET",
    url: path,
    headers: { authorization: `Bearer ${token}` },
  });
  expect(response.statusCode).toBe(200);
  return response.json<T>();
}

async function collectConversationIds(): Promise<string[]> {
  const result: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page += 1) {
    const response: ConversationListResponse =
      await productGet<ConversationListResponse>(
        `/api/v1/conversations?limit=1${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`,
        tokenA,
      );
    result.push(...response.conversations.map((item) => item.conversationId));
    cursor = response.nextCursor;
    if (cursor === null) return result;
  }
  throw new Error("Conversation pagination did not terminate within 20 pages");
}

function requireCursor(cursor: string | null): string {
  if (cursor === null) throw new Error("Expected another page cursor");
  return cursor;
}

function requireApplication(): KernelApplication {
  if (application === undefined) throw new Error("Application is not ready");
  return application;
}

async function replacePaginationFixture(): Promise<void> {
  await withOwner(async (client) => {
    await deleteFixtureRows(client);
    await client.query(
      `INSERT INTO crm.contacts (
         workspace_id, contact_id, display_name, status,
         created_by_principal_id, created_at, updated_at
       ) VALUES ($1, $2, 'Phase 7 Cursor Contact', 'ACTIVE', $3,
                 '2026-01-02 00:00:00.000001+00',
                 '2026-01-02 00:00:00.000001+00')`,
      [workspaceA, fixtureContactId, principalA],
    );
    await client.query(
      `INSERT INTO conversation.conversations (
         workspace_id, conversation_id, contact_id, agent_id,
         status, ownership, automation_mode, version, last_message_sequence,
         created_by_principal_id, created_at, updated_at
       ) VALUES ($1, $2, $3, '00000000-0000-7000-8000-000000000201',
                 'OPEN', 'AI', 'AUTOPILOT', 4, 3, $4,
                 '2026-01-02 00:00:00.000001+00',
                 '2026-01-02 00:00:00.000001+00')`,
      [workspaceA, fixtureConversationId, fixtureContactId, principalA],
    );
    for (const [index, messageId] of fixtureMessageIds.entries()) {
      await client.query(
        `INSERT INTO conversation.messages (
           workspace_id, message_id, conversation_id, sequence_number,
           direction, sender_type, body_text, content, occurred_at, created_at
         ) VALUES ($1, $2, $3, $4::integer, 'INBOUND', 'CUSTOMER', $5, '{}',
                   '2026-01-02 00:00:01+00'::timestamptz + ($4::integer * interval '1 second'),
                   '2026-01-02 00:00:01+00'::timestamptz + ($4::integer * interval '1 second'))`,
        [
          workspaceA,
          messageId,
          fixtureConversationId,
          index + 1,
          `Phase 7 message ${index + 1}`,
        ],
      );
    }
  });
}

async function removePaginationFixture(): Promise<void> {
  await withOwner(deleteFixtureRows);
}

async function deleteFixtureRows(client: pg.Client): Promise<void> {
  await client.query(
    "DELETE FROM conversation.messages WHERE workspace_id = $1 AND conversation_id = $2",
    [workspaceA, fixtureConversationId],
  );
  await client.query(
    "DELETE FROM conversation.conversations WHERE workspace_id = $1 AND conversation_id = $2",
    [workspaceA, fixtureConversationId],
  );
  await client.query(
    "DELETE FROM crm.contacts WHERE workspace_id = $1 AND contact_id = $2",
    [workspaceA, fixtureContactId],
  );
}

async function withOwner(
  work: (client: pg.Client) => Promise<void>,
): Promise<void> {
  const migrationUrl = config.database.migrationUrl;
  if (migrationUrl === null)
    throw new Error("Migration database URL is required");
  const client = new pg.Client({ connectionString: migrationUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    await work(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}
