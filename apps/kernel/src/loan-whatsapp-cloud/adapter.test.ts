import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createCloudWhatsappAdapter,
  MAX_CLOUD_MEDIA_BYTES,
  type CloudWhatsappCredentials,
} from "./adapter.js";
import type { CloudTemplateDefinition } from "./template-components.js";
import { createLoanWhatsappCloudProvider } from "./provider.js";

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
function requestUrl(input: Parameters<typeof fetch>[0] | undefined): URL {
  if (typeof input === "string" || input instanceof URL) return new URL(input);
  if (input instanceof Request) return new URL(input.url);
  throw new Error("Missing mocked request URL");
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

  it.each(["explicit", "resolved"] as const)(
    "marks %s template lookup HTTP failures as having made no message send attempt",
    async (kind) => {
      const fetcher = mocked(
        json({ error: { message: credentials.accessToken } }, 503),
      );
      const adapter = createCloudWhatsappAdapter(credentials, fetcher);
      const message = {
        recipient: "15551234567",
        template: { name: approved.name, language: approved.language },
      };
      const operation =
        kind === "explicit"
          ? adapter.sendTemplate(message)
          : adapter.sendResolvedTemplate({
              recipient: message.recipient,
              resolve: () => ({ template: message.template }),
            });
      await expect(operation).rejects.toMatchObject({
        providerAttempted: false,
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher.mock.calls[0]?.[1]?.method).toBe("GET");
    },
  );

  it.each(["explicit", "resolved"] as const)(
    "marks %s template lookup deadlines as having made no message send attempt",
    async (kind) => {
      vi.useFakeTimers();
      try {
        const fetcher = vi
          .fn<typeof fetch>()
          .mockImplementation(() => new Promise<Response>(() => {}));
        const adapter = createCloudWhatsappAdapter(credentials, fetcher, {
          requestTimeoutMs: 100,
        });
        const message = {
          recipient: "15551234567",
          template: { name: approved.name, language: approved.language },
        };
        const operation =
          kind === "explicit"
            ? adapter.sendTemplate(message)
            : adapter.sendResolvedTemplate({
                recipient: message.recipient,
                resolve: () => ({ template: message.template }),
              });
        const failed = expect(operation).rejects.toMatchObject({
          providerAttempted: false,
        });
        await vi.advanceTimersByTimeAsync(100);
        await failed;
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(fetcher.mock.calls[0]?.[1]?.method).toBe("GET");
      } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  it("marks resolution and missing-value failures before POST as having made no send attempt", async () => {
    for (const resolution of ["callback", "payload"] as const) {
      const fetcher = mocked(json({ data: [approved] }));
      const adapter = createCloudWhatsappAdapter(credentials, fetcher);
      await expect(
        adapter.sendResolvedTemplate({
          recipient: "15551234567",
          resolve: () => {
            if (resolution === "callback") {
              const error = new Error("Cannot resolve this template");
              Object.freeze(error);
              throw error;
            }
            return {
              template: {
                name: approved.name,
                language: approved.language,
                body: "Hello {{1}}",
              },
              variables: {},
            };
          },
        }),
      ).rejects.toMatchObject({ providerAttempted: false });
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });

  it.each(["explicit", "resolved"] as const)(
    "preserves %s template POST network uncertainty after successful lookup",
    async (kind) => {
      const fetcher = mocked(
        json({
          data: [
            { ...approved, components: [{ type: "BODY", text: "Hello" }] },
          ],
        }),
      );
      fetcher.mockRejectedValueOnce(
        new Error("Connection reset after request bytes"),
      );
      const adapter = createCloudWhatsappAdapter(credentials, fetcher);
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
              resolve: () => ({
                template: message.template,
                requireStaticBody: true,
              }),
            });
      const error = await operation.catch((value: unknown) => value);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toHaveProperty("providerAttempted", false);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher.mock.calls[1]?.[1]?.method).toBe("POST");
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

describe("WhatsApp Cloud rich template management", () => {
  const rich: CloudTemplateDefinition = {
    name: approved.name,
    language: approved.language,
    category: "Utility",
    body: "Hello {{1}} about {{2}}",
    header: { format: "TEXT", text: "Update {{1}}" },
    footer: "Durbash",
    buttons: [
      { type: "QUICK_REPLY", text: "Interested" },
      { type: "URL", text: "View", url: "https://example.com/loan/{{1}}" },
      { type: "PHONE_NUMBER", text: "Call", phoneNumber: "+15551234567" },
    ],
    variableMappings: [
      { component: "BODY", parameter: "1", sample: "Review Customer" },
      { component: "BODY", parameter: "2", sample: "Review Loan" },
      { component: "HEADER", parameter: "1", sample: "Review Header" },
      {
        component: "BUTTON",
        buttonIndex: 1,
        parameter: "1",
        sample: "review-id",
      },
    ],
  };
  const richApproved = {
    ...approved,
    components: [
      { type: "HEADER", format: "TEXT", text: rich.header!.text },
      { type: "BODY", text: rich.body },
      { type: "FOOTER", text: rich.footer },
      {
        type: "BUTTONS",
        buttons: [
          { type: "QUICK_REPLY", text: "Interested" },
          { type: "URL", text: "View", url: "https://example.com/loan/{{1}}" },
          { type: "PHONE_NUMBER", text: "Call", phone_number: "15551234567" },
        ],
      },
    ],
  };
  const values = {
    "BODY:1": "Customer",
    "BODY:2": "Home loan",
    "HEADER:1": "Today",
    "BUTTON:1:1": "customer-id",
  };

  it("sends numbered header, body and URL suffix values without parameter names or review samples", async () => {
    const fetcher = mocked(json({ data: [richApproved] }), json(sendResult));
    await createCloudWhatsappAdapter(credentials, fetcher).sendTemplate({
      recipient: "15551234567",
      template: rich,
      variables: values,
    });
    expect(requestBody(fetcher, 1)["template"]).toEqual({
      name: rich.name,
      language: { code: rich.language },
      components: [
        { type: "header", parameters: [{ type: "text", text: "Today" }] },
        {
          type: "body",
          parameters: [
            { type: "text", text: "Customer" },
            { type: "text", text: "Home loan" },
          ],
        },
        {
          type: "button",
          sub_type: "url",
          index: "1",
          parameters: [{ type: "text", text: "customer-id" }],
        },
      ],
    });
    expect(JSON.stringify(requestBody(fetcher, 1))).not.toContain("Review");
  });

  it("includes parameter_name for named header and body values, while URL suffixes remain positional", async () => {
    const definition = {
      ...rich,
      body: "Hello {{customer}}",
      header: { format: "TEXT" as const, text: "Update {{date}}" },
    };
    const fetcher = mocked(
      json({
        data: [
          {
            ...richApproved,
            components: richApproved.components.map((component) =>
              component.type === "BODY"
                ? { ...component, text: definition.body }
                : component.type === "HEADER"
                  ? { ...component, text: definition.header.text }
                  : component,
            ),
          },
        ],
      }),
      json(sendResult),
    );
    await createCloudWhatsappAdapter(credentials, fetcher).sendTemplate({
      recipient: "15551234567",
      template: definition,
      variables: {
        "BODY:customer": "Customer",
        "HEADER:date": "Today",
        "BUTTON:1:1": "id",
      },
    });
    const payload = JSON.stringify(requestBody(fetcher, 1));
    expect(payload).toContain('"parameter_name":"customer"');
    expect(payload).toContain('"parameter_name":"date"');
    expect(payload).not.toContain('"parameter_name":"1"');
  });

  it("encodes source values used as dynamic URL suffixes consistently with the preview", async () => {
    const fetcher = mocked(json({ data: [richApproved] }), json(sendResult));
    await createCloudWhatsappAdapter(credentials, fetcher).sendTemplate({
      recipient: "15551234567",
      template: rich,
      variables: { ...values, "BUTTON:1:1": "+91 id/1" },
    });
    expect(JSON.stringify(requestBody(fetcher, 1))).toContain(
      '"text":"%2B91%20id%2F1"',
    );
  });

  it.each(["IMAGE", "VIDEO", "DOCUMENT"] as const)(
    "passes the %s header HTTPS link to Meta without fetching it",
    async (format) => {
      const definition = {
        name: approved.name,
        language: approved.language,
        category: "Utility",
        body: "Hello",
        header: {
          format,
          mediaUrl: "https://files.example.com/sample",
          ...(format === "DOCUMENT" ? { filename: "loan.pdf" } : {}),
        },
      };
      const fetcher = mocked(
        json({
          data: [
            {
              ...approved,
              components: [
                {
                  type: "HEADER",
                  format,
                  example: { header_handle: ["review-only"] },
                },
                { type: "BODY", text: "Hello" },
              ],
            },
          ],
        }),
        json(sendResult),
      );
      await createCloudWhatsappAdapter(credentials, fetcher).sendTemplate({
        recipient: "15551234567",
        template: definition,
      });
      const kind = format.toLowerCase();
      expect(requestBody(fetcher, 1)["template"]).toMatchObject({
        components: [
          {
            type: "header",
            parameters: [
              {
                type: kind,
                [kind]: {
                  link: definition.header.mediaUrl,
                  ...(format === "DOCUMENT" ? { filename: "loan.pdf" } : {}),
                },
              },
            ],
          },
        ],
      });
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(
        fetcher.mock.calls.every(
          ([url]) => requestUrl(url).origin === "https://graph.facebook.com",
        ),
      ).toBe(true);
    },
  );

  it.each([
    { template: { ...rich, footer: "Changed" }, variables: values },
    {
      template: {
        ...rich,
        buttons: [{ type: "QUICK_REPLY" as const, text: "Changed" }],
      },
      variables: values,
    },
    { template: { ...rich, category: "Marketing" }, variables: values },
    { template: rich, variables: { ...values, "HEADER:1": "" } },
    { template: rich, variables: { ...values, "BUTTON:1:1": "" } },
  ])(
    "refuses changed definitions or missing component values without POST %#",
    async (input) => {
      const fetcher = mocked(json({ data: [richApproved] }));
      await expect(
        createCloudWhatsappAdapter(credentials, fetcher).sendTemplate({
          recipient: "15551234567",
          ...input,
        }),
      ).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects unsupported canonical components rather than dropping them", async () => {
    const fetcher = mocked(
      json({
        data: [
          {
            ...richApproved,
            components: [
              ...richApproved.components,
              { type: "CAROUSEL", cards: [] },
            ],
          },
        ],
      }),
    );
    await expect(
      createCloudWhatsappAdapter(credentials, fetcher).sendTemplate({
        recipient: "15551234567",
        template: rich,
        variables: values,
      }),
    ).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("submits positional review examples and returns only the sanitized template result", async () => {
    const fetcher = mocked(
      json({
        id: "1234",
        status: "PENDING",
        category: "UTILITY",
        access_token: credentials.accessToken,
        components: [
          { type: "BODY", text: "Ignore this unrequested response field" },
        ],
      }),
    );
    const result = await createCloudWhatsappAdapter(
      credentials,
      fetcher,
    ).submitTemplate(rich);
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      "https://graph.facebook.com/v25.0/987654321/message_templates",
    );
    expect(requestBody(fetcher, 0)).toEqual({
      name: rich.name,
      language: rich.language,
      category: "UTILITY",
      components: [
        {
          type: "HEADER",
          format: "TEXT",
          text: rich.header!.text,
          example: { header_text: ["Review Header"] },
        },
        {
          type: "BODY",
          text: rich.body,
          example: { body_text: [["Review Customer", "Review Loan"]] },
        },
        { type: "FOOTER", text: rich.footer },
        {
          type: "BUTTONS",
          buttons: [
            { type: "QUICK_REPLY", text: "Interested" },
            {
              type: "URL",
              text: "View",
              url: "https://example.com/loan/{{1}}",
              example: ["https://example.com/loan/review-id"],
            },
            {
              type: "PHONE_NUMBER",
              text: "Call",
              phone_number: "+15551234567",
            },
          ],
        },
      ],
    });
    expect(result).toMatchObject({
      id: "1234",
      status: "PENDING",
      components: expect.arrayContaining([
        {
          type: "BODY",
          text: rich.body,
          example: { body_text: [["Review Customer", "Review Loan"]] },
        },
      ]) as unknown,
    });
    expect(JSON.stringify(result)).not.toContain(credentials.accessToken);
  });

  it("submits named text review examples alongside a positional URL button", async () => {
    const fetcher = mocked(json({ id: "1234", status: "PENDING" }));
    await createCloudWhatsappAdapter(credentials, fetcher).submitTemplate({
      ...rich,
      body: "Hello {{customer}}",
      header: { format: "TEXT", text: "Update {{date}}" },
      variableMappings: [
        { component: "BODY", parameter: "customer", sample: "Review Customer" },
        { component: "HEADER", parameter: "date", sample: "Review Date" },
        {
          component: "BUTTON",
          buttonIndex: 1,
          parameter: "1",
          sample: "review-id",
        },
      ],
    });
    expect(requestBody(fetcher, 0)).toMatchObject({
      parameter_format: "NAMED",
      components: [
        {
          type: "HEADER",
          example: {
            header_text_named_params: [
              { param_name: "date", example: "Review Date" },
            ],
          },
        },
        {
          type: "BODY",
          example: {
            body_text_named_params: [
              { param_name: "customer", example: "Review Customer" },
            ],
          },
        },
        { type: "FOOTER" },
        { type: "BUTTONS" },
      ],
    });
  });

  it("loads every catalog status across safe bounded cursors and retains rich definitions", async () => {
    const fetcher = mocked(
      json({
        data: [
          {
            ...richApproved,
            status: "REJECTED",
            rejected_reason: "INVALID_FORMAT",
          },
        ],
        paging: {
          next: "https://evil.example/token",
          cursors: { after: "next" },
        },
      }),
      json({
        data: [
          { ...richApproved, id: "1133", status: "PAUSED" },
          { ...richApproved, id: "1144", status: "IN_APPEAL" },
        ],
      }),
    );
    const result = await createLoanWhatsappCloudProvider({
      allowLive: false,
      fetchImpl: fetcher,
    }).catalog!(credentials);
    expect(result.map((row) => row.status)).toEqual([
      "Rejected",
      "Paused",
      "In appeal",
    ]);
    expect(result[0]).toMatchObject({
      footer: rich.footer,
      buttons: rich.buttons,
      rejectionReason: "INVALID_FORMAT",
      parameterDescriptors: expect.arrayContaining([
        { component: "HEADER", parameter: "1" },
        { component: "BUTTON", buttonIndex: 1, parameter: "1" },
      ]) as unknown,
    });
    expect(
      requestUrl(fetcher.mock.calls[1]?.[0]).searchParams.get("after"),
    ).toBe("next");
    expect(
      fetcher.mock.calls.every(
        ([url]) => requestUrl(url).origin === "https://graph.facebook.com",
      ),
    ).toBe(true);
  });

  it("fails closed when catalog pagination exceeds ten pages", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
      json({
        data: [approved],
        paging: {
          next: "https://graph.facebook.com/ignored",
          cursors: { after: `page-${fetcher.mock.calls.length}` },
        },
      }),
    );
    await expect(
      createCloudWhatsappAdapter(credentials, fetcher).listTemplates(),
    ).rejects.toThrow("pagination exceeds limit");
    expect(fetcher).toHaveBeenCalledTimes(10);
  });

  it("preserves unsupported template identity without blocking the supported catalog", async () => {
    const fetcher = mocked(
      json({
        data: [
          richApproved,
          { ...approved, id: "1155", category: "AUTHENTICATION" },
          {
            ...approved,
            id: "1166",
            components: [
              { type: "BODY", text: "Hello" },
              { type: "CAROUSEL", cards: [] },
            ],
          },
        ],
      }),
    );
    const result = await createLoanWhatsappCloudProvider({
      allowLive: false,
      fetchImpl: fetcher,
    }).catalog!(credentials);
    expect(result).toHaveLength(3);
    expect(result[0]).toMatchObject({ id: "1122", supported: true });
    expect(result.slice(1)).toEqual([
      expect.objectContaining({
        id: "1155",
        supported: false,
        status: "Approved",
        body: "",
      }),
      expect.objectContaining({
        id: "1166",
        supported: false,
        status: "Approved",
        body: "",
      }),
    ]);
  });

  it.each([400, 403, 404, 422])(
    "classifies HTTP %s creation rejection without exposing the provider error body",
    async (status) => {
      const fetcher = mocked(
        json({ error: { message: credentials.accessToken } }, status),
      );
      const error = await createCloudWhatsappAdapter(credentials, fetcher)
        .submitTemplate(rich)
        .catch((value: unknown) => value);
      expect(error).toMatchObject({
        creationRejected: true,
        safeMessage: expect.any(String) as unknown,
      });
      expect(JSON.stringify(error)).not.toContain(credentials.accessToken);
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it.each([409, 429, 500, 503])(
    "leaves HTTP %s creation uncertainty for reconciliation rather than authorizing an automatic retry",
    async (status) => {
      const fetcher = mocked(
        json({ error: { message: credentials.accessToken } }, status),
      );
      const error = await createCloudWhatsappAdapter(credentials, fetcher)
        .submitTemplate(rich)
        .catch((value: unknown) => value);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toHaveProperty("creationRejected");
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it("uploads sample bytes through the Meta app resumable upload and retains only the handle", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const fetcher = mocked(
      json({ id: "upload:session?sig=abc-123" }),
      json({ h: "review-handle", access_token: credentials.accessToken }),
    );
    expect(
      await createCloudWhatsappAdapter(
        credentials,
        fetcher,
      ).uploadTemplateSample({
        bytes,
        mimeType: "image/png",
        fileName: "header.png",
      }),
    ).toEqual({ handle: "review-handle" });
    const start = requestUrl(fetcher.mock.calls[0]?.[0]);
    expect(start.pathname).toBe("/v25.0/1122334455/uploads");
    expect([...start.searchParams]).toEqual([
      ["file_name", "header.png"],
      ["file_length", "3"],
      ["file_type", "image/png"],
    ]);
    expect(fetcher.mock.calls[1]?.[0]).toBe(
      "https://graph.facebook.com/v25.0/upload:session?sig=abc-123",
    );
    expect(fetcher.mock.calls[1]?.[1]).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `OAuth ${credentials.accessToken}`,
        file_offset: "0",
        "content-type": "application/octet-stream",
      },
    });
    expect(Buffer.from(fetcher.mock.calls[1]?.[1]?.body as Uint8Array)).toEqual(
      Buffer.from(bytes),
    );
  });

  it.each([
    { bytes: new Uint8Array(), mimeType: "image/png", fileName: "header.png" },
    {
      bytes: new Uint8Array(MAX_CLOUD_MEDIA_BYTES + 1),
      mimeType: "image/png",
      fileName: "header.png",
    },
    {
      bytes: new Uint8Array([1]),
      mimeType: "text/html",
      fileName: "header.html",
    },
    {
      bytes: new Uint8Array([1]),
      mimeType: "image/png",
      fileName: "../header.png",
    },
  ])(
    "rejects invalid sample input without any provider request %#",
    async (input) => {
      const fetcher = mocked();
      await expect(
        createCloudWhatsappAdapter(credentials, fetcher).uploadTemplateSample(
          input,
        ),
      ).rejects.toThrow("template sample");
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it.each([
    "https://evil.example/steal",
    "upload:../secret",
    "upload:session?access_token=secret",
  ])("rejects unsafe upload session %s before forwarding bytes", async (id) => {
    const fetcher = mocked(json({ id }));
    await expect(
      createCloudWhatsappAdapter(credentials, fetcher).uploadTemplateSample({
        bytes: new Uint8Array([1]),
        mimeType: "image/png",
        fileName: "header.png",
      }),
    ).rejects.toThrow("upload session");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("shares the sample upload deadline and never automatically retries either POST", async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(async () => {
          await new Promise((resolve) => setTimeout(resolve, 110));
          return json({ id: "upload:session" });
        })
        .mockImplementationOnce(() => new Promise<Response>(() => {}));
      const adapter = createCloudWhatsappAdapter(credentials, fetcher, {
        requestTimeoutMs: 200,
        operationTimeoutMs: 250,
      });
      const failed = expect(
        adapter.uploadTemplateSample({
          bytes: new Uint8Array([1]),
          mimeType: "image/png",
          fileName: "header.png",
        }),
      ).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(250);
      await failed;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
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
