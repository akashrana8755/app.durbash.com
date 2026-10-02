import { createHmac } from "node:crypto";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import {
  registerCloudWebhookRoutes,
  verifyCloudWhatsappWebhook,
  type CloudWebhookConnection,
} from "./webhook.js";

const connection: CloudWebhookConnection = {
  connectionId: "d948a424-2b6a-4dfb-9c09-10ad36f144b8",
  phoneNumberId: "123456789",
  wabaId: "987654321",
  appSecret: "test-cloud-app-secret-long-enough",
  verifyToken: "test-cloud-verify-token-never-log",
};
const message = {
  from: "15551234567",
  id: "wamid.inbound",
  timestamp: "1790337600",
  type: "text",
  text: { body: "Hello 💬" },
};
const receipt = {
  id: "wamid.outbound",
  recipient_id: "15551234567",
  timestamp: "1790337600",
  status: "delivered",
};
function envelope(
  value: Record<string, unknown> = { messages: [message] },
  phoneNumberId = connection.phoneNumberId,
  wabaId = connection.wabaId,
) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: wabaId,
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: phoneNumberId },
              ...value,
            },
          },
        ],
      },
    ],
  };
}
function signed(value: unknown) {
  const rawBody = Buffer.from(
    typeof value === "string" ? value : JSON.stringify(value),
  );
  return {
    rawBody,
    signature: `sha256=${createHmac("sha256", connection.appSecret).update(rawBody).digest("hex")}`,
    connection,
  };
}
const path = `/webhooks/loan-whatsapp/cloud/${connection.connectionId}`;
function templateEnvelope(
  wabaId = connection.wabaId,
  templateId: string | number = "123456789",
) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: wabaId,
        time: 1790337600,
        changes: [
          {
            field: "message_template_status_update",
            value: {
              message_template_id: templateId,
              message_template_name: "home_loan",
              message_template_language: "en_US",
              event: "APPROVED",
              reason: "secret provider detail",
            },
          },
        ],
      },
    ],
  };
}

describe("Cloud webhook verification", () => {
  it("authenticates template status events by WABA without requiring message phone metadata", () => {
    const result = verifyCloudWhatsappWebhook(signed(templateEnvelope()));
    expect(result.messages).toEqual([]);
    expect(result.statuses).toEqual([]);
    expect(result.templateStatuses).toEqual([
      expect.objectContaining({
        connectionId: connection.connectionId,
        wabaId: connection.wabaId,
        providerTemplateId: "123456789",
        event: "APPROVED",
      }),
    ]);
    expect(JSON.stringify(result)).not.toContain("secret provider detail");
    expect(() =>
      verifyCloudWhatsappWebhook(signed(templateEnvelope("987654320"))),
    ).toThrow(expect.objectContaining({ statusCode: 400 }));
    expect(() =>
      verifyCloudWhatsappWebhook(
        signed(
          templateEnvelope(connection.wabaId, Number.MAX_SAFE_INTEGER + 1),
        ),
      ),
    ).toThrow(expect.objectContaining({ statusCode: 400 }));
    expect(() =>
      verifyCloudWhatsappWebhook({
        ...signed(templateEnvelope()),
        signature: "sha256=" + "0".repeat(64),
      }),
    ).toThrow(expect.objectContaining({ statusCode: 401 }));
  });
  it("verifies exact bytes and remaps the provider phone to a server-controlled account", () => {
    const input = signed(
      JSON.stringify(envelope()).replace("💬", "\\ud83d\\udcac"),
    );
    const parsed = verifyCloudWhatsappWebhook(input);
    expect(parsed.messages).toEqual([
      expect.objectContaining({
        accountId: `meta:${connection.connectionId}`,
        providerMessageId: message.id,
        sender: message.from,
        text: message.text.body,
      }),
    ]);
    expect(parsed.statuses).toEqual([]);
    expect(() =>
      verifyCloudWhatsappWebhook({
        ...input,
        rawBody: Buffer.from(JSON.stringify(envelope(), null, 2)),
      }),
    ).toThrow(expect.objectContaining({ statusCode: 401 }));
  });

  it.each([
    envelope({ messages: [message] }, "111111111"),
    envelope({ messages: [message] }, connection.phoneNumberId, "999999999"),
    envelope({ statuses: [receipt] }, "111111111"),
  ])("rejects signed payloads from another phone or business %#", (payload) => {
    expect(() => verifyCloudWhatsappWebhook(signed(payload))).toThrow(
      expect.objectContaining({ statusCode: 400 }),
    );
  });

  it("keeps receipts separate and retains only safe failure codes", () => {
    const statuses = ["sent", "delivered", "read", "failed"].map((status) => ({
      ...receipt,
      status,
      errors: [
        {
          code: 131047,
          message: "secret content",
          error_data: { details: "secret" },
        },
      ],
    }));
    const result = verifyCloudWhatsappWebhook(signed(envelope({ statuses })));
    expect(result.messages).toHaveLength(0);
    expect(result.statuses.map((status) => status.status)).toEqual([
      "sent",
      "delivered",
      "read",
      "failed",
    ]);
    expect(result.statuses[0]).toMatchObject({
      accountId: `meta:${connection.connectionId}`,
      errorCodes: [131047],
      providerMessageId: receipt.id,
      recipient: receipt.recipient_id,
    });
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("skips unsupported message types while retaining supported messages and receipts", () => {
    const result = verifyCloudWhatsappWebhook(
      signed(
        envelope({
          messages: [{ ...message, type: "reaction" }, message],
          statuses: [receipt],
        }),
      ),
    );
    expect(result.messages).toHaveLength(1);
    expect(result.statuses).toHaveLength(1);
  });

  it("rejects malformed and excessive status events", () => {
    for (const statuses of [
      [{ ...receipt, recipient_id: "bad" }],
      [{ ...receipt, status: "unknown" }],
      Array.from({ length: 21 }, () => receipt),
    ])
      expect(() =>
        verifyCloudWhatsappWebhook(signed(envelope({ statuses }))),
      ).toThrow();
  });

  it("does not trust tenant/account fields supplied in the webhook", () => {
    const parsed = verifyCloudWhatsappWebhook(
      signed(
        envelope({
          messages: [{ ...message, accountId: "evil", workspaceId: "other" }],
        }),
      ),
    );
    expect(parsed.messages[0]?.accountId).toBe(
      `meta:${connection.connectionId}`,
    );
    expect(parsed.messages[0]).not.toHaveProperty("workspaceId");
  });
});

describe("Cloud webhook HTTP boundary", () => {
  function appFor(
    overrides: Partial<Parameters<typeof registerCloudWebhookRoutes>[1]> = {},
  ) {
    const app = Fastify();
    const dependencies = {
      resolveConnection: vi.fn(async () => connection),
      onMessages: vi.fn(async () => {}),
      onStatuses: vi.fn(async () => {}),
      onTemplateStatuses: vi.fn(async () => {}),
      onVerified: vi.fn(async () => {}),
      ...overrides,
    };
    registerCloudWebhookRoutes(app, dependencies);
    return { app, dependencies };
  }
  it("acknowledges template updates only after durable event storage", async () => {
    const { app, dependencies } = appFor();
    try {
      const input = signed(templateEnvelope());
      const response = await app.inject({
        method: "POST",
        url: path,
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": input.signature,
        },
        payload: input.rawBody,
      });
      expect(response.statusCode).toBe(200);
      expect(dependencies.onTemplateStatuses).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ providerTemplateId: "123456789" }),
        ]),
        connection,
        expect.any(Object),
      );
      vi.mocked(dependencies.onTemplateStatuses).mockRejectedValueOnce(
        new Error("storage secret"),
      );
      const failed = await app.inject({
        method: "POST",
        url: path,
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": input.signature,
        },
        payload: input.rawBody,
      });
      expect(failed.statusCode).toBe(503);
      expect(failed.body).not.toContain("storage secret");
    } finally {
      await app.close();
    }
  });

  it("returns the plain challenge only for the configured verify token", async () => {
    const { app, dependencies } = appFor();
    try {
      const success = await app.inject({
        method: "GET",
        url: path,
        query: {
          "hub.mode": "subscribe",
          "hub.verify_token": connection.verifyToken,
          "hub.challenge": "123456",
        },
      });
      expect(success.statusCode).toBe(200);
      expect(success.body).toBe("123456");
      expect(success.headers["content-type"]).toContain("text/plain");
      expect(dependencies.onVerified).toHaveBeenCalledWith(connection);
      const failed = await app.inject({
        method: "GET",
        url: path,
        query: {
          "hub.mode": "subscribe",
          "hub.verify_token": "wrong",
          "hub.challenge": "123456",
        },
      });
      expect(failed.statusCode).toBe(403);
      expect(dependencies.onVerified).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("waits for durable message admission and receipt persistence before ACK", async () => {
    let release: (() => void) | undefined;
    const admitted = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: (() => void) | undefined;
    const admittedStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { app, dependencies } = appFor({
      onMessages: vi.fn(async () => {
        started?.();
        await admitted;
      }),
    });
    try {
      const input = signed(
        envelope({ messages: [message], statuses: [receipt] }),
      );
      let completed = false;
      const response = app
        .inject({
          method: "POST",
          url: path,
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": input.signature,
          },
          payload: input.rawBody,
        })
        .then((result) => {
          completed = true;
          return result;
        });
      await admittedStarted;
      expect(completed).toBe(false);
      expect(dependencies.onStatuses).not.toHaveBeenCalled();
      release?.();
      expect((await response).statusCode).toBe(200);
      expect(dependencies.onStatuses).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ status: "delivered" }),
        ]),
        connection,
        expect.any(Object),
      );
    } finally {
      release?.();
      await app.close();
    }
  });

  it("does not ACK a failed durable admission or expose internal exception content", async () => {
    const { app } = appFor({
      onMessages: async () => {
        throw new Error(connection.appSecret);
      },
    });
    try {
      const input = signed(envelope());
      const result = await app.inject({
        method: "POST",
        url: path,
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": input.signature,
        },
        payload: input.rawBody,
      });
      expect(result.statusCode).toBe(503);
      expect(result.body).not.toContain(connection.appSecret);
    } finally {
      await app.close();
    }
  });

  it("rejects invalid signatures and oversized bodies without invoking callbacks", async () => {
    const { app, dependencies } = appFor();
    try {
      const input = signed(envelope());
      const bad = await app.inject({
        method: "POST",
        url: path,
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": "sha256=" + "0".repeat(64),
        },
        payload: input.rawBody,
      });
      expect(bad.statusCode).toBe(401);
      const huge = await app.inject({
        method: "POST",
        url: path,
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": input.signature,
        },
        payload: "x".repeat(65537),
      });
      expect(huge.statusCode).toBe(413);
      expect(dependencies.onMessages).not.toHaveBeenCalled();
      expect(dependencies.onStatuses).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("rejects an unknown connection before accepting its challenge or body", async () => {
    const { app } = appFor({ resolveConnection: async () => null });
    try {
      expect((await app.inject({ method: "GET", url: path })).statusCode).toBe(
        404,
      );
      expect(
        (
          await app.inject({
            method: "POST",
            url: path,
            headers: { "content-type": "application/json" },
            payload: "{}",
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await app.close();
    }
  });
});
