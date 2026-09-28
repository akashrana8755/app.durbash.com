import { describe, expect, it, vi } from "vitest";
import { OpenAiProviderProbe } from "./probe.js";
const credentials = {
  apiKey: "test-only-key-never-logged-1234",
  conversationModel: "gpt-4.1-mini-2025-04-14",
  documentModel: "gpt-4.1-2025-04-14",
};
function ok() {
  return new Response(
    JSON.stringify({
      status: "completed",
      output: [
        { type: "message", content: [{ type: "output_text", text: "OK" }] },
      ],
    }),
    { status: 200 },
  );
}
describe("OpenAI connection probe", () => {
  it("checks text and vision using synthetic stateless inputs only", async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    expect(await new OpenAiProviderProbe(request).test(credentials)).toEqual({
      success: true,
      errorCode: null,
    });
    expect(request).toHaveBeenCalledTimes(2);
    for (const [url, init] of request.mock.calls) {
      expect(url).toBe("https://api.openai.com/v1/responses");
      expect(init?.redirect).toBe("error");
      expect(init?.headers).toMatchObject({
        Authorization: `Bearer ${credentials.apiKey}`,
      });
      const body: unknown = JSON.parse(init?.body as string);
      expect(body).toMatchObject({
        store: false,
        stream: false,
        max_output_tokens: 32,
        tools: [],
      });
      expect(init?.body as string).not.toContain(credentials.apiKey);
    }
    const vision = JSON.parse(request.mock.calls[1]?.[1]?.body as string) as {
      input: { content: unknown[] }[];
    };
    expect(vision.input[0]!.content[1]).toMatchObject({
      type: "input_image",
      detail: "low",
    });
  });
  it.each([
    [401, "INVALID_KEY"],
    [403, "MODEL_UNAVAILABLE"],
    [404, "MODEL_UNAVAILABLE"],
    [429, "RATE_LIMITED"],
    [500, "PROVIDER_UNAVAILABLE"],
  ] as const)("sanitizes provider status %s", async (status, errorCode) => {
    const request = vi.fn<typeof fetch>().mockImplementation(
      async () =>
        new Response("private upstream diagnostics must never be returned", {
          status,
        }),
    );
    const result = await new OpenAiProviderProbe(request).test(credentials);
    expect(result).toEqual({ success: false, errorCode });
    expect(JSON.stringify(result)).not.toContain("private");
  });
  it("rejects incomplete, malformed and oversized successful responses", async () => {
    for (const response of [
      JSON.stringify({ status: "incomplete", output: [] }),
      "x".repeat(17000),
      JSON.stringify({
        status: "completed",
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: "unexpected" }],
          },
        ],
      }),
    ]) {
      const request = vi
        .fn<typeof fetch>()
        .mockImplementation(async () => new Response(response));
      expect(
        await new OpenAiProviderProbe(request).test(credentials),
      ).toMatchObject({ success: false, errorCode: "INVALID_RESPONSE" });
    }
  });
  it("sanitizes transport exceptions", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error(`provider rejected ${credentials.apiKey}`));
    expect(await new OpenAiProviderProbe(request).test(credentials)).toEqual({
      success: false,
      errorCode: "PROVIDER_UNAVAILABLE",
    });
  });
  it("caps concurrent provider tests globally", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const request = vi.fn<typeof fetch>().mockImplementation(async () => {
      await pending;
      return ok();
    });
    const probe = new OpenAiProviderProbe(request);
    const first = probe.test(credentials),
      second = probe.test(credentials);
    expect(await probe.test(credentials)).toEqual({
      success: false,
      errorCode: "RATE_LIMITED",
    });
    expect(request).toHaveBeenCalledTimes(4);
    release();
    await Promise.all([first, second]);
    expect(await probe.test(credentials)).toMatchObject({ success: true });
  });
});
