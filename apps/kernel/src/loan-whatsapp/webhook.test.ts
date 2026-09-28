import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";

import { verifyWhatsappWebhook } from "./webhook.js";

const secret = "local-whap-test-secret-at-least-32-bytes";
const message = {
  from: "15550000001",
  id: "wamid.inbound-1",
  timestamp: "1790337600",
  type: "text",
  text: { body: "I need a loan 💬" },
};

function envelope(messages: unknown[] = [message]) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "business",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: "15550000000" },
              contacts: [{ wa_id: "15559999999" }],
              messages,
            },
          },
        ],
      },
    ],
  };
}

function signed(payload: unknown) {
  const rawBody = Buffer.from(
    typeof payload === "string" ? payload : JSON.stringify(payload),
  );
  return {
    rawBody,
    secret,
    signature: `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`,
  };
}

describe("Whap webhook boundary", () => {
  it("accepts signed native PDF and image references without trusting URLs or paths", () => {
    const pdf = {
      ...message,
      type: "document",
      document: {
        id: "media-1",
        mime_type: "application/pdf",
        filename: "../../salary.pdf",
        caption: "My salary slip",
        sha256: "a".repeat(64),
        link: "https://untrusted.invalid/file",
      },
    };
    const parsed = verifyWhatsappWebhook(signed(envelope([pdf])))[0]!;
    expect(parsed.text).toBe("My salary slip");
    expect(parsed.media).toEqual({
      id: "media-1",
      mimeType: "application/pdf",
      fileName: "salary.pdf",
      sha256: "a".repeat(64),
    });
    const image = verifyWhatsappWebhook(
      signed(
        envelope([
          {
            ...message,
            type: "image",
            image: { id: "media-2", mime_type: "image/png" },
          },
        ]),
      ),
    )[0]!;
    expect(image.text).toBe("[Document received: image.png]");
    expect(image.media?.mimeType).toBe("image/png");
    expect(
      verifyWhatsappWebhook(
        signed(
          envelope([
            { ...pdf, document: { ...pdf.document, id: "media-changed" } },
          ]),
        ),
      )[0]?.payloadHash,
    ).not.toBe(parsed.payloadHash);
    expect(() =>
      verifyWhatsappWebhook(
        signed(
          envelope([
            {
              ...pdf,
              document: {
                ...pdf.document,
                mime_type: "application/javascript",
              },
            },
          ]),
        ),
      ),
    ).toThrow("MIME type");
  });
  it("authenticates original bytes and derives sender from message.from", () => {
    const escaped = JSON.stringify(envelope()).replace("💬", "\\ud83d\\udcac");
    expect(verifyWhatsappWebhook(signed(escaped))).toEqual([
      expect.objectContaining({
        accountId: "15550000000",
        providerMessageId: "wamid.inbound-1",
        sender: "15550000001",
        text: "I need a loan 💬",
        occurredAt: new Date(1790337600 * 1000).toISOString(),
        payloadHash: expect.stringMatching(/^[a-f0-9]{64}$/u) as unknown,
      }),
    ]);
  });

  it("hashes stable per-message semantics and includes quoted provider identity", () => {
    const single = verifyWhatsappWebhook(signed(envelope()))[0];
    const batch = verifyWhatsappWebhook(
      signed(envelope([{ ...message, id: "wamid.other" }, message])),
    )[1];
    const pretty = verifyWhatsappWebhook(
      signed(JSON.stringify(envelope(), null, 2)),
    )[0];
    const quoted = verifyWhatsappWebhook(
      signed(envelope([{ ...message, context: { id: "wamid.old-campaign" } }])),
    )[0];
    expect(single?.payloadHash).toBe(batch?.payloadHash);
    expect(single?.payloadHash).toBe(pretty?.payloadHash);
    expect(quoted?.quotedProviderMessageId).toBe("wamid.old-campaign");
    expect(single?.payloadHash).not.toBe(quoted?.payloadHash);
  });

  it("rejects missing, malformed, wrong-key and body-tampered signatures before parsing", () => {
    const input = signed(envelope());
    for (const signature of [
      undefined,
      "sha256=short",
      "sha256=" + "0".repeat(64),
    ]) {
      expect(() => verifyWhatsappWebhook({ ...input, signature })).toThrow(
        expect.objectContaining({ statusCode: 401 }),
      );
    }
    expect(() =>
      verifyWhatsappWebhook({ ...input, rawBody: Buffer.from("not-json") }),
    ).toThrow(expect.objectContaining({ statusCode: 401 }));
    expect(() =>
      verifyWhatsappWebhook({ ...input, secret: "a".repeat(32) }),
    ).toThrow(expect.objectContaining({ statusCode: 401 }));
    expect(() => verifyWhatsappWebhook({ ...input, secret: "short" })).toThrow(
      RangeError,
    );
  });

  it("enforces the raw byte bound before parsing or signature calculation", () => {
    expect(() => verifyWhatsappWebhook(signed(" ".repeat(65_537)))).toThrow(
      expect.objectContaining({ statusCode: 413 }),
    );
    expect(() => verifyWhatsappWebhook(signed("not-json"))).toThrow(
      expect.objectContaining({ statusCode: 400 }),
    );
    const rawBody = Buffer.from([0xff]);
    const signature = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
    expect(() => verifyWhatsappWebhook({ rawBody, signature, secret })).toThrow(
      expect.objectContaining({ statusCode: 400 }),
    );
  });

  it("ignores delivery-only events without admitting an inbound message", () => {
    const payload = {
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                statuses: [{ status: "read", id: message.id }],
              },
            },
          ],
        },
      ],
    };
    expect(verifyWhatsappWebhook(signed(payload))).toEqual([]);
  });

  it.each([
    { ...message, from: "+15550000001" },
    { ...message, from: "00000000" },
    { ...message, from: "1555000" },
    { ...message, from: "1555000000000001" },
    { ...message, id: "bad id" },
    { ...message, id: "a".repeat(257) },
    { ...message, timestamp: "NaN" },
    { ...message, timestamp: "-1" },
    { ...message, timestamp: 1790337600 },
    { ...message, type: "image" },
    { ...message, text: { body: " " } },
    { ...message, text: { body: "a".repeat(4097) } },
    { ...message, text: { body: "bad\u0000body" } },
    { ...message, context: { id: "a".repeat(257) } },
  ])("rejects unsupported or malformed messages %#", (invalidMessage) => {
    expect(() =>
      verifyWhatsappWebhook(signed(envelope([invalidMessage]))),
    ).toThrow(expect.objectContaining({ statusCode: 400 }));
  });

  it("bounds batch totals across entries, not just each individual array", () => {
    const batch = envelope(
      Array.from({ length: 20 }, (_, i) => ({ ...message, id: `wamid.${i}` })),
    );
    expect(verifyWhatsappWebhook(signed(batch))).toHaveLength(20);
    const tooMany = envelope(
      Array.from({ length: 21 }, (_, i) => ({ ...message, id: `wamid.${i}` })),
    );
    expect(() => verifyWhatsappWebhook(signed(tooMany))).toThrow(
      expect.objectContaining({ statusCode: 400 }),
    );
    const entries = [
      ...envelope(Array.from({ length: 11 }, () => message)).entry,
    ];
    expect(() =>
      verifyWhatsappWebhook(
        signed({
          object: "whatsapp_business_account",
          entry: [...entries, ...entries],
        }),
      ),
    ).toThrow(expect.objectContaining({ statusCode: 400 }));
  });
});
