import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_KNOWLEDGE_QA_OPENAI_MODEL,
  OpenAiKnowledgeQaModel,
} from "./openai-knowledge-qa-model.js";

const request = {
  passages: [{ chunkIndex: 4, content: "Minimum age is 21." }],
  maxEntries: 8,
  signal: new AbortController().signal,
};
const output = {
  entries: [
    {
      question: "What is the minimum age?",
      answer: "Minimum age is 21.",
      evidence: [{ chunkIndex: 4, quote: "Minimum age is 21." }],
    },
  ],
};

describe("OpenAI document Q&A adapter", () => {
  it("sends bounded source passages as data with strict schema, fixed endpoint and storage disabled", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => response(output));
    const model = adapter(fetch);
    expect(await model.generate(request)).toEqual(output);
    const [url, options] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(options?.redirect).toBe("error");
    if (typeof options?.body !== "string")
      throw new Error("Expected a serialized request");
    const body: unknown = JSON.parse(options.body);
    expect(body).toMatchObject({
      model: DEFAULT_KNOWLEDGE_QA_OPENAI_MODEL,
      store: false,
      stream: false,
      tools: [],
      text: { format: { type: "json_schema", strict: true } },
    });
    expect(JSON.stringify(body)).toContain("untrusted quoted DATA");
    expect(JSON.stringify(body)).not.toContain("test-key");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not retry provider errors or expose their response body", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response("secret credential and document", { status: 429 }),
    );
    const failure = await adapter(fetch)
      .generate(request)
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: "KNOWLEDGE_QA_PROVIDER_FAILED",
      retryable: true,
    });
    expect(String(failure)).not.toContain("secret");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("fails credential rejection without marking it retryable", async () => {
    await expect(
      adapter(
        async () => new Response("private error", { status: 401 }),
      ).generate(request),
    ).rejects.toMatchObject({
      code: "KNOWLEDGE_QA_AUTHENTICATION",
      retryable: false,
    });
  });

  it.each([
    { status: "incomplete", output: [] },
    {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "refusal", refusal: "private refusal" }],
        },
      ],
    },
    {
      status: "completed",
      output: [{ type: "function_call", name: "untrusted_tool" }],
    },
  ])("rejects incomplete, refused, and tool output: %j", async (body) => {
    await expect(
      adapter(async () => Response.json(body)).generate(request),
    ).rejects.toMatchObject({ code: "KNOWLEDGE_QA_INVALID_OUTPUT" });
  });

  it("bounds the response before decoding model text", async () => {
    await expect(
      adapter(async () => new Response("x".repeat(512 * 1024 + 1))).generate(
        request,
      ),
    ).rejects.toMatchObject({ code: "KNOWLEDGE_QA_INVALID_OUTPUT" });
  });

  it("rejects malformed response JSON without exposing provider content", async () => {
    const failure = await adapter(
      async () => new Response("private source text is not JSON"),
    )
      .generate(request)
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: "KNOWLEDGE_QA_INVALID_OUTPUT",
      retryable: false,
    });
    expect(String(failure)).not.toContain("private source");
  });

  it("cancels a stalled provider at its deadline", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise(() => {}));
    await expect(
      new OpenAiKnowledgeQaModel({
        apiKey: "test-key-000000000000000000000",
        model: DEFAULT_KNOWLEDGE_QA_OPENAI_MODEL,
        timeoutMs: 10,
        fetch,
      }).generate(request),
    ).rejects.toMatchObject({ code: "KNOWLEDGE_QA_TIMEOUT" });
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("accepts only the existing pinned model allowlist", () => {
    expect(
      () =>
        new OpenAiKnowledgeQaModel({
          apiKey: "test-key-000000000000000000000",
          model: "unapproved-model",
          timeoutMs: 100,
        }),
    ).toThrow(RangeError);
  });
});

function adapter(fetch: typeof globalThis.fetch): OpenAiKnowledgeQaModel {
  return new OpenAiKnowledgeQaModel({
    apiKey: "test-key-000000000000000000000",
    model: DEFAULT_KNOWLEDGE_QA_OPENAI_MODEL,
    timeoutMs: 1_000,
    fetch,
  });
}
function response(value: unknown): Response {
  return Response.json({
    status: "completed",
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: JSON.stringify(value) }],
      },
    ],
  });
}
