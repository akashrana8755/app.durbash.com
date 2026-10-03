import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTenantScope,
  principalId,
  requestId,
  traceId,
  workspaceId,
  type ActorContext,
  type TenantUnitOfWork,
} from "@durbash/shared";
import type { LoanWhatsappCloudRuntime } from "./contracts.js";
import { createManagedWhatsappTransport } from "./managed-transport.js";

const database = vi.hoisted(() => ({
  query:
    vi.fn<
      (
        query: string,
        values: readonly unknown[],
      ) => Promise<{ rows: unknown[] }>
    >(),
}));
vi.mock("@durbash/infra/postgres", () => ({ tenantDatabase: () => ({}) }));
vi.mock("kysely", () => ({
  sql: (parts: TemplateStringsArray, ...values: unknown[]) => ({
    execute: () => database.query(parts.join("?"), values),
  }),
}));

const actor: ActorContext = {
  workspaceId: workspaceId("00000000-0000-4000-8000-000000000001"),
  principalId: principalId("00000000-0000-4000-8000-000000000002"),
  requestId: requestId("00000000-0000-4000-8000-000000000003"),
  traceId: traceId("00000000-0000-4000-8000-000000000004"),
  principalType: "HUMAN",
  authenticationMethod: "API_KEY",
  membershipRole: "OWNER",
  grantedPermissions: [],
  permissionsVersion: 1,
};
const cloud: LoanWhatsappCloudRuntime = {
  phoneNumberId: "123456789",
  wabaId: "987654321",
  appId: "1122334455",
  accessToken: "test-access-token-never-log-this",
  appSecret: "test-app-secret-never-log-this-1234",
  graphVersion: "v25.0",
  connectionId: "d948a424-2b6a-4dfb-9c09-10ad36f144b8",
  accountId: "meta:d948a424-2b6a-4dfb-9c09-10ad36f144b8",
  revision: 1,
  verifyToken: "verify-token",
  enabled: true,
  enabledAt: "2026-09-27T00:00:00Z",
  campaignIds: ["campaign-1"],
};
const uow: TenantUnitOfWork = {
  withActor: async (identity, work) => work(createTenantScope(identity)),
  withIdentity: async (identity, work) => work(createTenantScope(identity)),
};
const send = {
  accountId: cloud.accountId,
  recipient: "15551234567",
  text: "Hello",
};
const template = {
  id: "1122",
  name: "loan_followup",
  language: "en_US",
  status: "APPROVED",
  category: "UTILITY",
  components: [{ type: "BODY", text: "Hello {{name}} about {{loan_type}}" }],
};
const templateSend = {
  accountId: cloud.accountId,
  recipient: send.recipient,
  template: {
    id: "template-1",
    status: "Approved" as const,
    category: "Utility" as const,
    name: template.name,
    language: "English",
    body: template.components[0]!.text,
  },
  variables: { name: "Customer", loan_type: "Home loan" },
};
const response = () =>
  new Response(JSON.stringify({ messages: [{ id: "wamid.response" }] }));
function setup(
  options: {
    recent?: boolean;
    active?: boolean;
    campaignIds?: string[];
    rows?: number;
    current?: LoanWhatsappCloudRuntime;
    allowLive?: boolean;
    retired?: boolean;
  } = {},
) {
  database.query.mockImplementation(async (query) => ({
    rows: query.includes("FROM loan.whatsapp_cloud_retired_connections")
      ? options.retired
        ? [{}]
        : []
      : query.includes("FROM loan.contacts")
        ? Array.from({ length: options.rows ?? 1 }, () => ({
            campaign_id: "campaign-1",
            recent: options.recent ?? true,
          }))
        : [
            {
              connection_id: cloud.connectionId,
              enabled: options.active ?? true,
              campaign_ids: options.campaignIds ?? ["campaign-1"],
            },
          ],
  }));
  const whap = {
    accountId: "whap-local",
    sender: {
      sendText: vi.fn(async () => ({ providerMessageId: "whap.message" })),
      sendDocument: vi.fn(async () => ({ providerMessageId: "whap.document" })),
    },
    media: { download: vi.fn(async () => new Uint8Array([1])) },
  };
  const fetcher = vi.fn<typeof fetch>();
  const transport = createManagedWhatsappTransport({
    unitOfWork: uow,
    actor: async () => actor,
    connection: async () => options.current ?? cloud,
    allowLive: options.allowLive ?? true,
    whap,
    fetchImpl: fetcher,
  });
  return { transport, fetcher, whap };
}
beforeEach(() => {
  database.query.mockReset();
});

describe("managed WhatsApp runtime policy", () => {
  it("never falls back to Whap for a retired campaign", async () => {
    const { transport, fetcher, whap } = setup({
      campaignIds: [],
      retired: true,
    });
    await expect(
      transport.sendText({ ...send, accountId: "whap-local" }),
    ).rejects.toMatchObject({
      code: "WHATSAPP_CLOUD_RETIRED",
      providerAttempted: false,
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(whap.sender.sendText).not.toHaveBeenCalled();
  });
  it("sends only through the exact Cloud account assigned to the active campaign", async () => {
    const { transport, fetcher, whap } = setup();
    fetcher.mockResolvedValueOnce(response());
    expect(await transport.sendText(send)).toEqual({
      providerMessageId: "wamid.response",
    });
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      "https://graph.facebook.com/v25.0/123456789/messages",
    );
    expect(whap.sender.sendText).not.toHaveBeenCalled();
  });

  it("blocks free text and documents after the customer service window closes", async () => {
    const { transport, fetcher, whap } = setup({ recent: false });
    await expect(transport.sendText(send)).rejects.toMatchObject({
      code: "WHATSAPP_TEMPLATE_REQUIRED",
    });
    await expect(
      transport.sendDocument!({
        ...send,
        caption: "File",
        fileName: "file.pdf",
        mimeType: "application/pdf",
        bytes: Buffer.from("%PDF-1.7\n%%EOF"),
      }),
    ).rejects.toMatchObject({ code: "WHATSAPP_TEMPLATE_REQUIRED" });
    expect(fetcher).not.toHaveBeenCalled();
    expect(whap.sender.sendText).not.toHaveBeenCalled();
    expect(whap.sender.sendDocument).not.toHaveBeenCalled();
  });

  it.each([
    { active: false },
    { allowLive: false },
    { current: { ...cloud, enabled: false } },
    { current: { ...cloud, accountId: "meta:other" } },
  ])(
    "blocks a disabled, changed, or globally disabled Cloud connection %# without provider fallback",
    async (options) => {
      const { transport, fetcher, whap } = setup(options);
      await expect(transport.sendText(send)).rejects.toMatchObject({
        code: "WHATSAPP_CLOUD_DISABLED",
      });
      expect(fetcher).not.toHaveBeenCalled();
      expect(whap.sender.sendText).not.toHaveBeenCalled();
    },
  );

  it.each([{ campaignIds: [] }, { rows: 0 }, { rows: 2 }])(
    "blocks a mismatched campaign or ambiguous recipient %#",
    async (options) => {
      const { transport, fetcher, whap } = setup(options);
      await expect(transport.sendText(send)).rejects.toMatchObject({
        code: "WHATSAPP_CONNECTION_MISMATCH",
      });
      expect(fetcher).not.toHaveBeenCalled();
      expect(whap.sender.sendText).not.toHaveBeenCalled();
    },
  );

  it("keeps an unassigned simulator campaign local with live sending disabled", async () => {
    const { transport, fetcher, whap } = setup({
      campaignIds: [],
      recent: false,
      allowLive: false,
    });
    expect(
      await transport.sendText({ ...send, accountId: whap.accountId }),
    ).toEqual({ providerMessageId: "whap.message" });
    expect(whap.sender.sendText).toHaveBeenCalledOnce();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not allow the simulator to receive sends for a Cloud-assigned campaign", async () => {
    const { transport, fetcher, whap } = setup();
    await expect(
      transport.sendText({ ...send, accountId: whap.accountId }),
    ).rejects.toMatchObject({ code: "WHATSAPP_CONNECTION_MISMATCH" });
    expect(whap.sender.sendText).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("can send an exact approved named template outside the service window", async () => {
    const { transport, fetcher } = setup({ recent: false });
    fetcher
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [template] })))
      .mockResolvedValueOnce(response());
    await expect(transport.sendTemplate!(templateSend)).resolves.toEqual({
      providerMessageId: "wamid.response",
    });
    const body = JSON.parse(fetcher.mock.calls[1]?.[1]?.body as string) as {
      template: unknown;
    };
    expect(body.template).toEqual({
      name: template.name,
      language: { code: "en_US" },
      components: [
        {
          type: "body",
          parameters: [
            { type: "text", text: "Customer", parameter_name: "name" },
            { type: "text", text: "Home loan", parameter_name: "loan_type" },
          ],
        },
      ],
    });
  });

  it.each([
    { components: [{ type: "BODY", text: "Different approved content" }] },
    {
      components: [
        ...template.components,
        { type: "HEADER", text: "Requires a header" },
      ],
    },
  ])(
    "rejects edited local content or required unsupported components %#",
    async (override) => {
      const { transport, fetcher, whap } = setup({ recent: false });
      fetcher.mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ ...template, ...override }] })),
      );
      await expect(transport.sendTemplate!(templateSend)).rejects.toMatchObject(
        { code: "WHATSAPP_TEMPLATE_DEFINITION_MISMATCH" },
      );
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(whap.sender.sendText).not.toHaveBeenCalled();
    },
  );

  it("rejects ambiguous language mappings rather than silently choosing a template", async () => {
    const { transport, fetcher } = setup();
    fetcher.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: [template, { ...template, id: "1133", language: "en_GB" }],
        }),
      ),
    );
    await expect(transport.sendTemplate!(templateSend)).rejects.toMatchObject({
      code: "WHATSAPP_APPROVED_TEMPLATE_REQUIRED",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("preserves an exact en_US selection when another English locale is approved", async () => {
    const { transport, fetcher } = setup({ recent: false });
    fetcher
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ ...template, id: "1133", language: "en_GB" }, template],
          }),
        ),
      )
      .mockResolvedValueOnce(response());
    await expect(
      transport.sendTemplate!({
        ...templateSend,
        template: {
          ...templateSend.template,
          language: "en_US",
          meta: {
            id: template.id,
            connectionId: cloud.connectionId,
            wabaId: cloud.wabaId,
            lastCheckedAt: "2026-10-01T00:00:00Z",
          },
        },
      }),
    ).resolves.toEqual({ providerMessageId: "wamid.response" });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1]?.[1]?.method).toBe("POST");
    expect(
      JSON.parse(fetcher.mock.calls[1]?.[1]?.body as string),
    ).toMatchObject({
      template: { name: template.name, language: { code: "en_US" } },
    });
  });

  it("sends an approved media header and dynamic URL with the saved provider identity", async () => {
    const { transport, fetcher } = setup({ recent: false });
    const richTemplate = {
      ...templateSend.template,
      body: "Hello {{1}}",
      header: {
        format: "DOCUMENT" as const,
        mediaUrl: "https://example.com/loan.pdf",
        filename: "loan.pdf",
      },
      footer: "Durbash",
      buttons: [
        {
          type: "URL" as const,
          text: "View",
          url: "https://example.com/loan/{{1}}",
        },
        { type: "QUICK_REPLY" as const, text: "Interested" },
      ],
      meta: {
        id: template.id,
        connectionId: cloud.connectionId,
        wabaId: cloud.wabaId,
        lastCheckedAt: "2026-10-01T00:00:00Z",
      },
    };
    fetcher
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [
              {
                ...template,
                components: [
                  { type: "HEADER", format: "DOCUMENT" },
                  { type: "BODY", text: richTemplate.body },
                  { type: "FOOTER", text: richTemplate.footer },
                  {
                    type: "BUTTONS",
                    buttons: [
                      {
                        type: "URL",
                        text: "View",
                        url: "https://example.com/loan/{{1}}",
                      },
                      { type: "QUICK_REPLY", text: "Interested" },
                    ],
                  },
                ],
              },
            ],
          }),
        ),
      )
      .mockResolvedValueOnce(response());
    await transport.sendTemplate!({
      ...templateSend,
      template: richTemplate,
      variables: { "BODY:1": "Customer", "BUTTON:0:1": "lead-id" },
    });
    expect(
      JSON.parse(fetcher.mock.calls[1]?.[1]?.body as string),
    ).toMatchObject({
      template: {
        components: [
          {
            type: "header",
            parameters: [
              {
                type: "document",
                document: {
                  link: richTemplate.header.mediaUrl,
                  filename: "loan.pdf",
                },
              },
            ],
          },
          { type: "body", parameters: [{ type: "text", text: "Customer" }] },
          {
            type: "button",
            sub_type: "url",
            index: "0",
            parameters: [{ type: "text", text: "lead-id" }],
          },
        ],
      },
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("marks missing runtime values as a pre-send failure", async () => {
    const { transport, fetcher } = setup();
    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [template] })),
    );
    await expect(
      transport.sendTemplate!({
        ...templateSend,
        variables: { name: "Customer" },
      }),
    ).rejects.toMatchObject({
      code: "WHATSAPP_TEMPLATE_VARIABLE_UNSUPPORTED",
      providerAttempted: false,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    { id: "9999" },
    { connectionId: "another-connection" },
    { wabaId: "5555" },
  ])("blocks a changed saved Meta template identity %#", async (changed) => {
    const { transport, fetcher } = setup();
    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [template] })),
    );
    await expect(
      transport.sendTemplate!({
        ...templateSend,
        template: {
          ...templateSend.template,
          meta: {
            id: template.id,
            connectionId: cloud.connectionId,
            wabaId: cloud.wabaId,
            lastCheckedAt: "2026-10-01T00:00:00Z",
            ...changed,
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "WHATSAPP_TEMPLATE_DEFINITION_MISMATCH",
      providerAttempted: false,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("blocks cross-account media download and never routes it to the simulator", async () => {
    const { transport, fetcher, whap } = setup();
    await expect(
      transport.download({
        accountId: "meta:other",
        sender: send.recipient,
        mediaId: "7777",
      }),
    ).rejects.toMatchObject({ code: "WHATSAPP_CLOUD_DISABLED" });
    expect(fetcher).not.toHaveBeenCalled();
    expect(whap.media.download).not.toHaveBeenCalled();
  });
});
