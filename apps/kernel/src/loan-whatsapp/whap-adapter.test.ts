import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { loadLoanWhatsappConfig } from "./config.js";
import { createWhapAdapter } from "./whap-adapter.js";

const config = loadLoanWhatsappConfig({
  LOAN_WHATSAPP_ENABLED: "true",
  LOAN_WHATSAPP_PROVIDER: "whap",
  WHAP_WEBHOOK_SECRET: "local-whap-test-secret-at-least-32-bytes",
  WHAP_ACCOUNTS_JSON: JSON.stringify([
    { accountId: "15550000000", workspaceId: "workspace-a" },
  ]),
})!;
const inbound = {
  accountId: "15550000000",
  sender: "15550000001",
  text: "Hello from simulator",
  providerMessageId: "wamid.test-1",
  occurredAt: "2026-09-25T12:00:00.000Z",
};

describe("Whap simulator adapter", () => {
  it("uses actual upstream injection route, with redirects forbidden and a deadline", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ success: true }));
    const adapter = createWhapAdapter(config, fetcher);
    await expect(adapter.simulateIncomingText(inbound)).resolves.toEqual({
      providerMessageId: inbound.providerMessageId,
    });
    expect(fetcher).toHaveBeenCalledWith(
      "http://127.0.0.1:3010/mock/simulate-message",
      {
        method: "POST",
        redirect: "error",
        signal: expect.any(AbortSignal) as unknown,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          from: inbound.sender,
          to: inbound.accountId,
          message: {
            id: inbound.providerMessageId,
            timestamp: "1790337600",
            type: "text",
            text: { body: inbound.text },
          },
        }),
      },
    );
  });

  it("sends only to the configured simulator and validates its returned ID", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ messages: [{ id: "wamid.outbound" }] }),
      );
    const adapter = createWhapAdapter(config, fetcher);
    await expect(
      adapter.sendText({
        accountId: inbound.accountId,
        recipient: inbound.sender,
        text: "Local reply",
      }),
    ).resolves.toEqual({ providerMessageId: "wamid.outbound" });
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      "http://127.0.0.1:3010/v22.0/15550000000/messages",
    );
  });

  it("checks local health", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ ok: true }));
    await expect(
      createWhapAdapter(config, fetcher).health(),
    ).resolves.toBeUndefined();
  });

  it("delivers actual document bytes only to the signed loopback media bridge", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ providerMessageId: "wamid.whap-ui.business.test" }),
      );
    const bytes = Buffer.from("%PDF-1.7\nSample customer handout");
    const adapter = createWhapAdapter(
      { ...config, documentBaseUrl: "http://127.0.0.1:3311" },
      fetcher,
    );
    await expect(
      adapter.sendDocument({
        accountId: inbound.accountId,
        recipient: inbound.sender,
        caption: "Your checklist",
        fileName: "checklist.pdf",
        mimeType: "application/pdf",
        bytes,
      }),
    ).resolves.toEqual({ providerMessageId: "wamid.whap-ui.business.test" });
    const [url, options] = fetcher.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:3311/internal/business-documents");
    expect(options?.redirect).toBe("error");
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(options?.body as string) as {
      data: string;
      recipient: string;
      caption: string;
    };
    expect(Buffer.from(body.data, "base64")).toEqual(bytes);
    expect(body.recipient).toBe(inbound.sender);
    expect(body.caption).toBe("Your checklist");
    const headers = options?.headers as Record<string, string>;
    expect(headers["x-durbash-document-signature"]).toBe(
      createHmac("sha256", config.webhookSecret)
        .update(
          `${headers["x-durbash-document-time"]}.${options?.body as string}`,
        )
        .digest("hex"),
    );
  });

  it("rejects missing/private document transport and malformed files before networking", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const input = {
      accountId: inbound.accountId,
      recipient: inbound.sender,
      caption: "",
      fileName: "checklist.pdf",
      mimeType: "application/pdf",
      bytes: new Uint8Array([1]),
    };
    await expect(
      createWhapAdapter(config, fetcher).sendDocument(input),
    ).rejects.toThrow("not configured");
    expect(() =>
      createWhapAdapter(
        { ...config, documentBaseUrl: "https://example.com" },
        fetcher,
      ),
    ).toThrow();
    const adapter = createWhapAdapter(
      { ...config, documentBaseUrl: "http://127.0.0.1:3311" },
      fetcher,
    );
    for (const patch of [
      { fileName: "../private.pdf" },
      { bytes: new Uint8Array() },
      { bytes: new Uint8Array(10 * 1024 * 1024 + 1) },
      { caption: "x".repeat(1025) },
      { accountId: "other-account" },
    ])
      await expect(
        adapter.sendDocument({ ...input, ...patch }),
      ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects public origins even when a config object bypasses the loader", () => {
    const fetcher = vi.fn<typeof fetch>();
    expect(() =>
      createWhapAdapter(
        { ...config, baseUrl: "https://graph.facebook.com" },
        fetcher,
      ),
    ).toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects unknown accounts, malformed identity/text/time before networking", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const adapter = createWhapAdapter(config, fetcher);
    for (const override of [
      { accountId: "other" },
      { sender: "+15550000001" },
      { text: "a".repeat(4097) },
      { occurredAt: "bad-date" },
      { providerMessageId: "bad\nID" },
    ]) {
      await expect(
        adapter.simulateIncomingText({ ...inbound, ...override }),
      ).rejects.toThrow();
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("bounds simulator responses and rejects invalid status/schema", async () => {
    for (const response of [
      new Response("too large ".repeat(7000)),
      new Response("invalid JSON"),
      new Response("unavailable", { status: 503 }),
      Response.json({ success: false }),
    ]) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response);
      await expect(
        createWhapAdapter(config, fetcher).simulateIncomingText(inbound),
      ).rejects.toThrow();
    }
  });

  it("reports transport errors without echoing upstream internals", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("sensitive transport context"));
    await expect(createWhapAdapter(config, fetcher).health()).rejects.toThrow(
      "Whap simulator request failed or timed out",
    );
  });
});
