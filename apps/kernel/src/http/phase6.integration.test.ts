import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type {
  ContactListResponse,
  ConversationMessagesResponse,
  OperationalStatusResponse,
} from "@durbash/contracts";

import { signDevelopmentToken } from "../auth/index.js";
import {
  createApplication,
  type KernelApplication,
} from "../composition/index.js";
import { KERNEL_MIGRATION_VERSION } from "../composition/schema-version.js";
import {
  loadTestConfig,
  principalA,
  principalB,
  workspaceA,
  workspaceB,
} from "../testing/test-environment.js";

const contactId = "10000000-0000-7000-8000-000000000001";
const conversationId = "10000000-0000-7000-8000-000000000301";
const missingRunId = "10000000-0000-7000-8000-000000000999";

describe("Phase 6 product dependency perimeter", () => {
  const config = loadTestConfig({
    INTERNAL_HARNESS_ENABLED: "false",
    LOG_LEVEL: "fatal",
  });
  let application: KernelApplication;
  let tokenA: string;
  let tokenB: string;

  beforeAll(async () => {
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

  afterAll(async () => application?.close());

  it("serves the versioned product API without exposing the internal harness", async () => {
    const [internal, tenantA, tenantB] = await Promise.all([
      application.http.inject({ method: "GET", url: "/internal/contacts" }),
      application.http.inject({
        method: "GET",
        url: "/api/v1/contacts",
        headers: { authorization: `Bearer ${tokenA}` },
      }),
      application.http.inject({
        method: "GET",
        url: "/api/v1/contacts",
        headers: { authorization: `Bearer ${tokenB}` },
      }),
    ]);

    expect(internal.statusCode).toBe(404);
    expect(tenantA.statusCode).toBe(200);
    expect(tenantB.statusCode).toBe(200);
    expect(tenantA.headers["x-durbash-api-version"]).toBe("1");
    expect(tenantA.headers["x-content-type-options"]).toBe("nosniff");
    expect(tenantA.headers["cache-control"]).toBe("no-store");
    expect(tenantA.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(
      tenantA
        .json<ContactListResponse>()
        .contacts.find((contact) => contact.contactId === contactId)
        ?.displayName,
    ).toBe("Amit");
    expect(
      tenantB
        .json<ContactListResponse>()
        .contacts.find((contact) => contact.contactId === contactId)
        ?.displayName,
    ).toBe("Neha");
  });

  it("keeps raw traces out of the product surface and rejects tenant selectors", async () => {
    const [trace, tenantSelector] = await Promise.all([
      application.http.inject({
        method: "GET",
        url: `/api/v1/agent-runs/${missingRunId}/trace`,
        headers: { authorization: `Bearer ${tokenA}` },
      }),
      application.http.inject({
        method: "GET",
        url: `/api/v1/contacts?workspaceId=${workspaceB}`,
        headers: { authorization: `Bearer ${tokenA}` },
      }),
    ]);

    expect(trace.statusCode).toBe(404);
    expect(trace.body).not.toContain(workspaceB);
    expect(tenantSelector.statusCode).toBe(400);
    expect(tenantSelector.json()).toMatchObject({
      error: { code: "QUERY_PARAMETERS_NOT_ALLOWED" },
    });
  });

  it("returns a closed bearer challenge and safe error envelope", async () => {
    const response = await application.http.inject({
      method: "GET",
      url: "/api/v1/contacts",
    });

    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toBe(
      'Bearer realm="durbash-kernel"',
    );
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({
      error: {
        code: "AUTHENTICATION_REQUIRED",
        message: "A valid bearer credential is required",
        retryable: false,
        requestId: response.headers["x-request-id"],
      },
    });
  });

  it("paginates messages backward without leaking a cursor across tenants", async () => {
    const first = await application.http.inject({
      method: "GET",
      url: `/api/v1/conversations/${conversationId}/messages?limit=1`,
      headers: { authorization: `Bearer ${tokenA}` },
    });

    expect(first.statusCode).toBe(200);
    const firstPage = first.json<ConversationMessagesResponse>();
    expect(firstPage.messages.map((message) => message.sequence)).toEqual([2]);
    expect(firstPage.truncated).toBe(true);
    expect(firstPage.nextCursor).toEqual(expect.any(String));

    const cursor = firstPage.nextCursor!;
    const [second, otherTenant] = await Promise.all([
      application.http.inject({
        method: "GET",
        url: `/api/v1/conversations/${conversationId}/messages?limit=1&cursor=${cursor}`,
        headers: { authorization: `Bearer ${tokenA}` },
      }),
      application.http.inject({
        method: "GET",
        url: `/api/v1/conversations/${conversationId}/messages?limit=1&cursor=${cursor}`,
        headers: { authorization: `Bearer ${tokenB}` },
      }),
    ]);

    expect(second.statusCode).toBe(200);
    expect(second.json<ConversationMessagesResponse>()).toMatchObject({
      messages: [{ sequence: 1 }],
      truncated: false,
      nextCursor: null,
    });
    expect(otherTenant.statusCode).toBe(400);
    expect(otherTenant.json()).toMatchObject({
      error: { code: "PAGINATION_CURSOR_INVALID", retryable: false },
    });
  });

  it("exposes tenant-scoped operational status and cardinality-safe metrics", async () => {
    const authorization = { authorization: `Bearer ${tokenA}` };
    const status = await application.http.inject({
      method: "GET",
      url: "/api/v1/operations/status",
      headers: authorization,
    });
    const metrics = await application.http.inject({
      method: "GET",
      url: "/metrics",
      headers: authorization,
    });

    expect(status.statusCode).toBe(200);
    const operationalStatus = status.json<OperationalStatusResponse>();
    expect(operationalStatus).toMatchObject({
      lifecycle: "READY",
      migrationVersion: KERNEL_MIGRATION_VERSION,
    });
    expect(typeof operationalStatus.queuedJobs).toBe("number");
    expect(typeof operationalStatus.deadLetterOutboxEvents).toBe("number");
    expect(metrics.statusCode).toBe(200);
    expect(metrics.headers["content-type"]).toContain("text/plain");
    expect(metrics.body).toContain("durbash_http_requests_total");
    expect(metrics.body).toContain('route="/api/v1/contacts"');
    expect(metrics.body).not.toContain(workspaceA);
    expect(metrics.body).not.toContain(principalA);
  });

  it("withdraws readiness before rejecting new business work during drain", async () => {
    application.beginDrain();
    const [ready, business] = await Promise.all([
      application.http.inject({ method: "GET", url: "/health/ready" }),
      application.http.inject({
        method: "GET",
        url: "/api/v1/contacts",
        headers: { authorization: `Bearer ${tokenA}` },
      }),
    ]);

    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toMatchObject({
      status: "not_ready",
      lifecycle: "DRAINING",
      acceptingRequests: false,
    });
    expect(business.statusCode).toBe(503);
    expect(business.json()).toMatchObject({
      error: { code: "SERVICE_DRAINING", retryable: true },
    });
  });
});
