import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createCloudWhatsappAdapter,
  MAX_CLOUD_MEDIA_BYTES,
  type CloudWhatsappCredentials,
} from "./adapter.js";

const credentials: CloudWhatsappCredentials = {
  phoneNumberId: "123456789",
  wabaId: "987654321",
  appId: "1122334455",
  accessToken: "test-access-token-never-log-this",
  appSecret: "test-app-secret-never-log-this-1234",
  graphVersion: "v25.0",
};
const sendResult = { messages: [{ id: "wamid.cloud-message" }] };
const approved = {
  id: "1122",
  name: "loan_followup",
  language: "en_US",
  status: "APPROVED",
  category: "UTILITY",
  components: [{ type: "BODY", text: "Hello {{1}}" }],
};
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}
function mocked(...responses: Response[]) {
  const mock = vi.fn<typeof fetch>();
  for (const response of responses) mock.mockResolvedValueOnce(response);
  return mock;
}
function requestBody(
  mock: ReturnType<typeof mocked>,
  index: number,
): Record<string, unknown> {
  return JSON.parse(mock.mock.calls[index]?.[1]?.body as string) as Record<
    string,
    unknown
  >;
}

describe("WhatsApp Cloud transport", () => {
  it("sends text only to the configured Graph phone endpoint with bearer auth and no redirects", async () => {
    const fetcher = mocked(json(sendResult));
    const result = await createCloudWhatsappAdapter(
      credentials,
      fetcher,
    ).sendText({ recipient: "15551234567", text: "Hello" });
    expect(result).toEqual({ providerMessageId: "wamid.cloud-message" });
    expect(fetcher).toHaveBeenCalledWith(
      "https://graph.facebook.com/v25.0/123456789/messages",
      expect.objectContaining({
        method: "POST",
        redirect: "error",
        signal: expect.any(AbortSignal) as unknown,
        headers: {
          authorization: `Bearer ${credentials.accessToken}`,
          "content-type": "application/json",
        },
      }),
    );
    expect(requestBody(fetcher, 0)).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "15551234567",
      type: "text",
      text: { body: "Hello" },
    });
  });

  it("uploads document bytes before sending the returned media ID", async () => {
    const fetcher = mocked(json({ id: "7777" }), json(sendResult));
    const bytes = Buffer.from("%PDF-1.7\n%%EOF");
    await createCloudWhatsappAdapter(credentials, fetcher).sendDocument({
      recipient: "15551234567",
      caption: "Your file",
      fileName: "loan.pdf",
      mimeType: "application/pdf",
      bytes,
    });
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      "https://graph.facebook.com/v25.0/123456789/media",
    );
    const form = fetcher.mock.calls[0]?.[1]?.body as FormData;
    expect(form.get("messaging_product")).toBe("whatsapp");
    expect(form.get("type")).toBe("application/pdf");
    const file = form.get("file") as File;
    expect(file.name).toBe("loan.pdf");
    expect(Buffer.from(await file.arrayBuffer())).toEqual(bytes);
    expect(requestBody(fetcher, 1)["document"]).toEqual({
      id: "7777",
      caption: "Your file",
      filename: "loan.pdf",
    });
  });

  it("checks current template approval and supports explicit named body parameters", async () => {
    const fetcher = mocked(json({ data: [approved] }), json(sendResult));
    await createCloudWhatsappAdapter(credentials, fetcher).sendTemplate({
      recipient: "15551234567",
      template: { name: "loan_followup", language: "en_US" },
      parameters: [{ text: "Customer", parameterName: "name" }],
    });
    expect(new URL(fetcher.mock.calls[0]?.[0] as string).pathname).toBe(
      "/v25.0/987654321/message_templates",
    );
    expect(requestBody(fetcher, 1)["template"]).toEqual({
      name: "loan_followup",
      language: { code: "en_US" },
      components: [
        {
          type: "body",
          parameters: [
            { type: "text", text: "Customer", parameter_name: "name" },
          ],
        },
      ],
    });
  });

  it("refuses unapproved templates without attempting a free-text fallback", async () => {
    const fetcher = mocked(
      json({ data: [{ ...approved, status: "REJECTED" }] }),
    );
    await expect(
      createCloudWhatsappAdapter(credentials, fetcher).sendTemplate({
        recipient: "15551234567",
        template: { name: "loan_followup", language: "en_US" },
      }),
    ).rejects.toThrow("not approved");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("validates token application, permissions and WABA phone membership", async () => {
    const fetcher = mocked(
      json({
        data: {
          is_valid: true,
          app_id: credentials.appId,
          scopes: [
            "whatsapp_business_messaging",
            "whatsapp_business_management",
          ],
          expires_at: 0,
          data_access_expires_at: 0,
        },
      }),
      json({
        data: [
          {
            id: credentials.phoneNumberId,
            display_phone_number: "+1 555 1234567",
            verified_name: "Example",
          },
        ],
      }),
      json({ data: [approved, { ...approved, status: "PENDING" }] }),
    );
    expect(
      await createCloudWhatsappAdapter(
        credentials,
        fetcher,
      ).validateConnection(),
    ).toEqual({
      displayPhoneNumber: "+1 555 1234567",
      verifiedName: "Example",
      templates: [
        {
          id: "1122",
          name: "loan_followup",
          language: "en_US",
          category: "UTILITY",
          components: approved.components,
        },
      ],
    });
    expect(
      new URL(fetcher.mock.calls[0]?.[0] as string).searchParams.get(
        "input_token",
      ),
    ).toBe(credentials.accessToken);
    expect(fetcher.mock.calls[0]?.[1]?.headers).toEqual({
      authorization: `Bearer ${credentials.appId}|${credentials.appSecret}`,
    });
  });

  it.each([
    { is_valid: false },
    { app_id: "99999" },
    { scopes: ["whatsapp_business_management"] },
    { expires_at: 1 },
  ])("refuses invalid token metadata %#", async (override) => {
    const fetcher = mocked(
      json({
        data: {
          is_valid: true,
          app_id: credentials.appId,
          scopes: [
            "whatsapp_business_messaging",
            "whatsapp_business_management",
          ],
          expires_at: 0,
          data_access_expires_at: 0,
          ...override,
        },
      }),
    );
    await expect(
      createCloudWhatsappAdapter(credentials, fetcher).validateConnection(),
    ).rejects.toThrow("invalid, expired, or missing");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("refuses a phone outside the selected WABA", async () => {
    const fetcher = mocked(
      json({
        data: {
          is_valid: true,
          app_id: credentials.appId,
          scopes: [
            "whatsapp_business_messaging",
            "whatsapp_business_management",
          ],
          expires_at: 0,
          data_access_expires_at: 0,
        },
      }),
      json({ data: [{ id: "55555" }] }),
    );
    await expect(
      createCloudWhatsappAdapter(credentials, fetcher).validateConnection(),
    ).rejects.toThrow("does not belong");
  });

  it("uses bounded cursors rather than provider-controlled pagination URLs", async () => {
    const fetcher = mocked(
      json({
        data: [approved],
        paging: {
          next: "https://evil.example/steal?access_token=secret",
          cursors: { after: "cursor123" },
        },
      }),
      json({ data: [] }),
    );
    expect(
      await createCloudWhatsappAdapter(
        credentials,
        fetcher,
      ).listApprovedTemplates(),
    ).toHaveLength(1);
    expect(new URL(fetcher.mock.calls[1]?.[0] as string).origin).toBe(
      "https://graph.facebook.com",
    );
    expect(
      new URL(fetcher.mock.calls[1]?.[0] as string).searchParams.get("after"),
    ).toBe("cursor123");
  });

  it("bounds provider responses and suppresses provider bodies and transport errors", async () => {
    for (const fetcher of [
      mocked(json({ error: { message: credentials.accessToken } }, 401)),
      mocked(new Response("x".repeat(256 * 1024 + 1))),
      vi.fn<typeof fetch>().mockRejectedValue(new Error(credentials.appSecret)),
    ]) {
      const adapter = createCloudWhatsappAdapter(credentials, fetcher);
      const error = await adapter
        .sendText({ recipient: "15551234567", text: "Hello" })
        .catch((value: unknown) => value);
      expect(error).toBeInstanceOf(Error);
      expect(JSON.stringify(error)).not.toContain(credentials.accessToken);
      expect(String(error)).not.toContain(credentials.appSecret);
      expect(String(error)).not.toContain(credentials.accessToken);
    }
  });

  it("times out even when the injected fetch implementation does not honor abort", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(() => new Promise<Response>(() => {}));
    await expect(
      createCloudWhatsappAdapter(credentials, fetcher, {
        requestTimeoutMs: 100,
      }).sendText({ recipient: "15551234567", text: "Hello" }),
    ).rejects.toThrow("timed out");
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("bounds the complete validation operation across individually timely Graph requests", async () => {
    vi.useFakeTimers();
    try {
      const responses = [
        {
          data: {
            is_valid: true,
            app_id: credentials.appId,
            scopes: [
              "whatsapp_business_messaging",
              "whatsapp_business_management",
            ],
            expires_at: 0,
            data_access_expires_at: 0,
          },
        },
        {
          data: [
            {
              id: credentials.phoneNumberId,
              display_phone_number: "+1 555 1234567",
              verified_name: "Example",
            },
          ],
        },
        { data: [approved] },
      ];
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 110));
        return json(responses.shift());
      });
      const adapter = createCloudWhatsappAdapter(credentials, fetcher, {
        requestTimeoutMs: 200,
        operationTimeoutMs: 300,
      });
      const failed = expect(adapter.validateConnection()).rejects.toThrow(
        "timed out",
      );
      await vi.advanceTimersByTimeAsync(300);
      await failed;
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(fetcher.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);
      // Budgets belong to an operation, not to the lifetime of a reusable adapter.
      fetcher.mockResolvedValueOnce(json(sendResult));
      expect(
        await adapter.sendText({ recipient: "15551234567", text: "Hello" }),
      ).toEqual({ providerMessageId: "wamid.cloud-message" });
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each(["explicit", "resolved"] as const)(
    "shares the %s template lookup/send budget and never retries an uncertain send",
    async (kind) => {
      vi.useFakeTimers();
      try {
        const fetcher = vi
          .fn<typeof fetch>()
          .mockImplementationOnce(async () => {
            await new Promise((resolve) => setTimeout(resolve, 110));
            return json({
              data: [
                { ...approved, components: [{ type: "BODY", text: "Hello" }] },
              ],
            });
          })
          .mockImplementationOnce(() => new Promise<Response>(() => {}));
        const adapter = createCloudWhatsappAdapter(credentials, fetcher, {
          requestTimeoutMs: 200,
          operationTimeoutMs: 250,
        });
        const message = {
          recipient: "15551234567",
          template: { name: approved.name, language: approved.language },
          requireStaticBody: true,
        };
        const operation =
          kind === "explicit"
            ? adapter.sendTemplate(message)
            : adapter.sendResolvedTemplate({
                recipient: message.recipient,
                resolve: () => ({ template: message.template }),
              });
        const failed = expect(operation).rejects.toThrow("timed out");
        await vi.advanceTimersByTimeAsync(250);
        await failed;
        expect(fetcher).toHaveBeenCalledTimes(2);
        expect(fetcher.mock.calls[1]?.[1]?.method).toBe("POST");
        expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(fetcher).toHaveBeenCalledTimes(2);
      } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { components: approved.components },
    {
      components: [
        { type: "BODY", text: "Hello" },
        { type: "HEADER", text: "Header" },
      ],
    },
    { components: [] },
  ])(
    "refuses unsupported explicit test templates before sending %#",
    async ({ components }) => {
      const fetcher = mocked(json({ data: [{ ...approved, components }] }));
      await expect(
        createCloudWhatsappAdapter(credentials, fetcher).sendTemplate({
          recipient: "15551234567",
          template: { name: approved.name, language: approved.language },
          requireStaticBody: true,
        }),
      ).rejects.toThrow("only static body text");
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { phoneNumberId: "../123" },
    { wabaId: "https://evil.example" },
    { graphVersion: "v25.0/../v1" },
  ])("rejects endpoint injection %# before any network request", (override) => {
    const fetcher = mocked();
    expect(() =>
      createCloudWhatsappAdapter({ ...credentials, ...override }, fetcher),
    ).toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("WhatsApp Cloud media isolation", () => {
  const bytes = Buffer.from("%PDF-1.7\n%%EOF");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const metadata = {
    id: "7777",
    mime_type: "application/pdf",
    file_size: bytes.byteLength,
    sha256,
    url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=7777&ext=123",
  };

  it("requires phone ownership at metadata lookup and verifies size/type/digest", async () => {
    const fetcher = mocked(json(metadata), new Response(bytes));
    const result = await createCloudWhatsappAdapter(
      credentials,
      fetcher,
    ).downloadMedia({ mediaId: "7777", mimeType: "application/pdf", sha256 });
    expect(Buffer.from(result.bytes)).toEqual(bytes);
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      "https://graph.facebook.com/v25.0/7777?phone_number_id=123456789",
    );
    expect(fetcher.mock.calls[1]?.[1]).toMatchObject({
      redirect: "error",
      headers: { authorization: `Bearer ${credentials.accessToken}` },
    });
  });

  it.each([
    "http://lookaside.fbsbx.com/file",
    "https://lookaside.fbsbx.com.evil.example/file",
    "https://127.0.0.1/file",
    "https://evil.example/file",
    "https://user@lookaside.fbsbx.com/file",
    "https://lookaside.fbsbx.com:8443/file",
  ])("rejects unsafe media URL %s before sending credentials", async (url) => {
    const fetcher = mocked(json({ ...metadata, url }));
    await expect(
      createCloudWhatsappAdapter(credentials, fetcher).downloadMedia({
        mediaId: "7777",
      }),
    ).rejects.toThrow("allowed Meta endpoint");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects oversized metadata without downloading the file", async () => {
    const fetcher = mocked(
      json({ ...metadata, file_size: MAX_CLOUD_MEDIA_BYTES + 1 }),
    );
    await expect(
      createCloudWhatsappAdapter(credentials, fetcher).downloadMedia({
        mediaId: "7777",
      }),
    ).rejects.toThrow("metadata");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects redirected media and inconsistent digest/size", async () => {
    for (const response of [
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example" },
      }),
      new Response(Buffer.alloc(bytes.byteLength, 65)),
      new Response(Buffer.from("short")),
    ]) {
      const fetcher = mocked(json(metadata), response);
      await expect(
        createCloudWhatsappAdapter(credentials, fetcher).downloadMedia({
          mediaId: "7777",
        }),
      ).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledTimes(2);
    }
  });
});
