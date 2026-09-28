import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { LoanContextPackage } from "../loan-context/types.js";
import { TOOL_DEFINITIONS } from "../loan-tools/registry.js";
import {
  loadLoanResponseModelConfig,
  createLoanResponseModel,
} from "../loan-response/model.js";
import { loadLoanDocumentExtractionConfig } from "../loan-documents/extraction-config.js";
import { createLoanDocumentExtractor } from "../loan-documents/extraction.js";
import {
  createManagedLoanDocumentExtractor,
  createManagedLoanResponseModel,
} from "./runtime.js";

const first = {
  apiKey: "test-original-private-key-1234",
  conversationModel: "gpt-4.1-mini-2025-04-14",
  documentModel: "gpt-4.1-mini-2025-04-14",
};
const replacement = {
  apiKey: "test-replacement-private-key-9876",
  conversationModel: "gpt-4.1-2025-04-14",
  documentModel: "gpt-4.1-2025-04-14",
};
const context = {
  disposition: "READY",
  identity: { inboundMessageId: "message-1" },
  llmRequest: { messages: [{ role: "user", content: "Loan enquiry" }] },
  trace: { inputTokenLimit: 32_000 },
} as unknown as LoanContextPackage;
function response(output: unknown) {
  return Response.json({
    status: "completed",
    output: [
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: JSON.stringify(output) }],
      },
    ],
  });
}
const proposal = {
  intent: {
    primary: "enquiry",
    secondary: [],
    confidence: 1,
    evidenceMessageIds: ["message-1"],
  },
  sentiment: {
    label: "NEUTRAL",
    confidence: 1,
    evidenceMessageIds: ["message-1"],
  },
  replyDraft: {
    text: "How can I help?",
    language: "en",
    evidenceRefs: ["message-1"],
  },
  proposedActions: Object.fromEntries(
    TOOL_DEFINITIONS.map(({ name }) => [name, null]),
  ),
};
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aT1cAAAAASUVORK5CYII=",
  "base64",
);
const input = {
  bytes: png,
  mimeType: "image/png",
  fileName: "synthetic.png",
  sha256: createHash("sha256").update(png).digest("hex"),
};
const extracted = {
  pages: [{ pageNumber: 1, text: "Test document" }],
  fields: [],
  warnings: [],
  documentData: {
    sections: [
      {
        documentType: "other",
        status: "NEEDS_REVIEW",
        pageNumbers: [1],
        classificationEvidence: [],
        fields: [],
      },
    ],
  },
};

describe("workspace AI runtime settings", () => {
  it("uses the newly committed key and conversation model on the next call", async () => {
    let settings = first;
    const request = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => response(proposal));
    const model = createManagedLoanResponseModel(async () => settings, 1000, {
      fetch: request,
    });
    await model.generate(context);
    settings = replacement;
    await model.generate(context);
    for (const [index, expected] of [first, replacement].entries()) {
      const init = request.mock.calls[index]![1]!;
      expect(new Headers(init.headers).get("authorization")).toBe(
        `Bearer ${expected.apiKey}`,
      );
      expect(typeof init.body).toBe("string");
      expect(JSON.parse(init.body as string)).toMatchObject({
        model: expected.conversationModel,
        store: false,
      });
    }
  });
  it("holds its captured credential during an in-flight call", async () => {
    let settings = first;
    const request = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) => {
        settings = replacement;
        expect(new Headers(init?.headers).get("authorization")).toBe(
          `Bearer ${first.apiKey}`,
        );
        return response(proposal);
      });
    await createManagedLoanResponseModel(async () => settings, 1000, {
      fetch: request,
    }).generate(context);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("fails without credentials and never calls the provider", async () => {
    const request = vi.fn<typeof fetch>();
    await expect(
      createManagedLoanResponseModel(async () => undefined, 1000, {
        fetch: request,
      }).generate(context),
    ).rejects.toMatchObject({ code: "LOAN_RESPONSE_PROVIDER_NOT_CONFIGURED" });
    expect(request).not.toHaveBeenCalled();
  });
  it("binds each OCR batch's version and requests to the chosen model and key", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => response(extracted));
    const oldEngine = createManagedLoanDocumentExtractor(first, 1000, {
      fetch: request,
    });
    const newEngine = createManagedLoanDocumentExtractor(replacement, 1000, {
      fetch: request,
    });
    expect(oldEngine.version).not.toBe(newEngine.version);
    await oldEngine.extract(input);
    await newEngine.extract(input);
    for (const [index, expected] of [first, replacement].entries()) {
      const init = request.mock.calls[index]![1]!;
      expect(new Headers(init.headers).get("authorization")).toBe(
        `Bearer ${expected.apiKey}`,
      );
      expect(typeof init.body).toBe("string");
      expect(JSON.parse(init.body as string)).toMatchObject({
        model: expected.documentModel,
        store: false,
      });
    }
  });
  it("key rotation alone preserves the OCR recipe and completed-document cache", () => {
    expect(createManagedLoanDocumentExtractor(first, 1000).version).toBe(
      createManagedLoanDocumentExtractor(
        { ...first, apiKey: replacement.apiKey },
        1000,
      ).version,
    );
  });
  it("can start managed mode without the old environment API key", () => {
    const env = {
      NODE_ENV: "test",
      LOAN_STAFF_ENABLED: "true",
      LOAN_AI_PROVIDER_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
      ALLOW_LIVE_LLM: "true",
      LOAN_RESPONSE_ENABLED: "true",
      LOAN_RESPONSE_PROVIDER: "openai",
      LOAN_DOCUMENT_EXTRACTION_ENABLED: "true",
      LOAN_DOCUMENT_OCR_PROVIDER: "openai",
    };
    const responseConfig = loadLoanResponseModelConfig(env)!;
    const extractionConfig = loadLoanDocumentExtractionConfig(env)!;
    expect(responseConfig).toMatchObject({
      provider: "managed-openai",
      timeoutMs: 45000,
    });
    expect(extractionConfig).toEqual({ managedOpenai: { timeoutMs: 60000 } });
    expect(() => createLoanResponseModel(responseConfig)).toThrow(
      "workspace credential resolver",
    );
    expect(() => createLoanDocumentExtractor(extractionConfig)).toThrow(
      "workspace credential resolver",
    );
    expect(() =>
      loadLoanResponseModelConfig({ ...env, LOAN_STAFF_ENABLED: "false" }),
    ).toThrow("OPENAI_API_KEY");
    expect(() =>
      loadLoanDocumentExtractionConfig({ ...env, ALLOW_LIVE_LLM: "false" }),
    ).toThrow("ALLOW_LIVE_LLM");
  });
});
