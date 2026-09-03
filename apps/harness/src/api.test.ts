import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acceptConversationMessage,
  endpointPaths,
  getAgentRunTrace,
  listContacts,
  requestEndpoint,
} from "./api";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("requestEndpoint", () => {
  it("does not add authorization to a public request without a token", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ status: "ok" }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await requestEndpoint("live");

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      endpointPaths.live,
      expect.objectContaining({ headers: { Accept: "application/json" } }),
    );
  });

  it("sends the selected bearer token to an internal request", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("{}", { status: 200, statusText: "OK" }));
    vi.stubGlobal("fetch", fetchMock);

    await requestEndpoint("whoami", { token: "dev.jwt.value" });

    expect(fetchMock).toHaveBeenCalledWith(
      endpointPaths.whoami,
      expect.objectContaining({
        headers: {
          Accept: "application/json",
          Authorization: "Bearer dev.jwt.value",
        },
      }),
    );
  });

  it("retains status and payload for failed responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: "disabled" }), { status: 404 }),
        ),
    );

    await expect(
      requestEndpoint("agents", { token: "dev-token" }),
    ).rejects.toMatchObject({
      payload: { error: "disabled" },
      status: 404,
    });
  });

  it("loads Phase 1 contacts using only bearer authorization", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ contacts: [] }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await listContacts("workspace-token");

    expect(response.data).toEqual({ contacts: [] });
    expect(fetchMock).toHaveBeenCalledWith(
      "/internal/contacts",
      expect.objectContaining({
        headers: {
          Accept: "application/json",
          Authorization: "Bearer workspace-token",
        },
        method: "GET",
      }),
    );
  });

  it("submits a conversation message with replay-safe request metadata", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          agentRunId: "00000000-0000-7000-8000-000000000402",
          messageId: "00000000-0000-7000-8000-000000000401",
          replayed: false,
          status: "CREATED",
        }),
        {
          headers: { "content-type": "application/json" },
          status: 202,
        },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await acceptConversationMessage(
      "workspace-token",
      "conversation/id",
      { clientMessageId: "client-001", text: "Please update my budget" },
      "message-attempt-001",
    );

    expect(response.status).toBe(202);
    expect(response.data.status).toBe("CREATED");
    expect(fetchMock).toHaveBeenCalledWith(
      "/internal/conversations/conversation%2Fid/messages",
      expect.objectContaining({
        body: JSON.stringify({
          clientMessageId: "client-001",
          text: "Please update my budget",
        }),
        headers: {
          Accept: "application/json",
          Authorization: "Bearer workspace-token",
          "Content-Type": "application/json",
          "Idempotency-Key": "message-attempt-001",
        },
        method: "POST",
      }),
    );
  });

  it("surfaces trace authorization failures with their API payload", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ code: "permission_denied" }), {
          status: 403,
          statusText: "Forbidden",
        }),
      ),
    );

    await expect(
      getAgentRunTrace(
        "workspace-token",
        "00000000-0000-7000-8000-000000000402",
      ),
    ).rejects.toMatchObject({
      payload: { code: "permission_denied" },
      status: 403,
    });
  });
});
