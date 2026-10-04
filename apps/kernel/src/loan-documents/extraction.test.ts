import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createLoanTelemetry } from "../loan-observability/telemetry.js";
import type { LoanProviderCallObservation } from "../loan-observability/contracts.js";
import {
  createLoanDocumentExtractor,
  LOAN_EXTRACTION_LIMITS,
  NativePdfLoanDocumentExtractor,
  OpenAiLoanDocumentExtractor,
  type LoanDocumentExtractionInput,
} from "./extraction.js";

const config = {
  apiKey: "test-key-never-sent-123456789",
  model: "gpt-4.1-mini-2025-04-14",
  timeoutMs: 1000,
};
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aT1cAAAAASUVORK5CYII=",
  "base64",
);
const text =
  "Employee: Rahul Sharma\nGross monthly income: INR 90,000\nNet monthly income: INR 80,000";
function input(
  bytes: Uint8Array = png,
  mimeType = "image/png",
): LoanDocumentExtractionInput {
  return {
    bytes,
    mimeType,
    fileName: mimeType === "application/pdf" ? "sample.pdf" : "sample.png",
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}
function wire(pageText = text) {
  return {
    pages: [{ pageNumber: 1, text: pageText }],
    fields: [
      { label: "Gross monthly income", value: "INR 90,000", pageNumber: 1 },
      { label: "Net monthly income", value: "INR 80,000", pageNumber: 1 },
    ],
    warnings: [],
  };
}
function response(value: unknown = wire()): Response {
  if (
    value &&
    typeof value === "object" &&
    "pages" in value &&
    !("documentData" in value)
  ) {
    const pages = (value as { pages: { pageNumber: number }[] }).pages;
    value = {
      ...value,
      documentData: {
        sections: [
          {
            documentType: "other",
            status: "NEEDS_REVIEW",
            pageNumbers: pages.map((page) => page.pageNumber),
            classificationEvidence: [],
            fields: [],
          },
        ],
      },
    };
  }
  return Response.json({
    status: "completed",
    usage: {
      input_tokens: 500,
      output_tokens: 100,
      input_tokens_details: { cached_tokens: 0 },
    },
    output: [
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: JSON.stringify(value) }],
      },
    ],
  });
}

describe("reviewable document classification", () => {
  const pageText =
    "SAMPLE income statement\nApplicant\nRahul Simulator\nMonthly income\nINR 120,000";
  const rejected = {
    sections: [
      {
        documentType: "other",
        status: "NEEDS_REVIEW",
        pageNumbers: [1],
        classificationEvidence: [
          { pageNumber: 1, excerpt: "SAMPLE income statement" },
        ],
        fields: [
          {
            name: "fullName",
            rawValue: "Rahul Simulator",
            currency: null,
            period: null,
            ambiguous: false,
            evidence: [
              { pageNumber: 1, excerpt: "Applicant\nRahul Simulator" },
            ],
          },
        ],
      },
    ],
  };
  it("retains grounded OCR text and raw fields when an unknown document type contains unsupported structured fields", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      response({
        pages: [{ pageNumber: 1, text: pageText }],
        fields: [
          { label: "Monthly income", value: "INR 120,000", pageNumber: 1 },
        ],
        warnings: [],
        documentData: rejected,
      }),
    );
    const result = await new OpenAiLoanDocumentExtractor(config, {
      fetch: request,
    }).extract(input());
    expect(result.pages[0]?.text).toBe(pageText);
    expect(result.fields[0]).toMatchObject({
      label: "Monthly income",
      value: "INR 120,000",
    });
    expect(result.needsReview).toBe(true);
    expect(result.warnings).toContain("STRUCTURED_DATA_REJECTED");
    expect(result.documentData?.sections[0]).toMatchObject({
      documentType: "other",
      status: "NEEDS_REVIEW",
      fields: [],
    });
    expect(request).toHaveBeenCalledOnce();
  });
  it("preserves native text while discarding ungrounded salary classification", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(response(rejected));
    const result = await createLoanDocumentExtractor(
      { openai: config },
      { fetch: request },
    ).extract(input(pdf([pageText]), "application/pdf"));
    expect(result.pages[0]?.text).toBe(pageText);
    expect(result.needsReview).toBe(true);
    expect(result.warnings).toContain("STRUCTURED_DATA_REJECTED");
    expect(
      result.documentData?.sections.every((s) => s.fields.length === 0),
    ).toBe(true);
  });
  it("still rejects OCR literal fields that are not present in the transcription", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      response({
        pages: [{ pageNumber: 1, text: pageText }],
        fields: [
          { label: "Monthly income", value: "INR 999,999", pageNumber: 1 },
        ],
        warnings: [],
        documentData: rejected,
      }),
    );
    await expect(
      new OpenAiLoanDocumentExtractor(config, { fetch: request }).extract(
        input(),
      ),
    ).rejects.toMatchObject({ code: "EXTRACTION_INVALID_RESPONSE" });
  });
});

describe("loan document native extraction", () => {
  it("accounts separately for scan extraction, native classification and later structured extraction", async () => {
    const calls: LoanProviderCallObservation[] = [];
    const telemetry = createLoanTelemetry({
      serviceRole: "document-worker",
      sink: {
        record() {},
        observeProviderCall(call) {
          calls.push(call);
        },
        async flush() {},
      },
    });
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response())
      .mockImplementation(async () =>
        response({
          sections: [
            {
              documentType: "other",
              status: "NEEDS_REVIEW",
              pageNumbers: [1],
              classificationEvidence: [],
              fields: [],
            },
          ],
        }),
      );
    const extractor = createLoanDocumentExtractor(
      { openai: config },
      { fetch: request, telemetry },
    );
    await telemetry.withCorrelation(
      {
        workspaceId: "workspace",
        traceId: "11111111111141118111111111111111",
        jobId: "extraction-job",
      },
      async () => {
        const scan = await extractor.extract(input());
        await extractor.structureExisting!(scan);
        await extractor.extract(input(pdf([text]), "application/pdf"));
      },
    );
    expect(calls.map((call) => call.purpose)).toEqual([
      "document-extraction",
      "document-structure",
      "document-classification",
    ]);
    expect(
      calls.every((call) => call.correlation?.jobId === "extraction-job"),
    ).toBe(true);
    expect(telemetry.snapshot()).toMatchObject({
      inputTokens: 1500,
      outputTokens: 300,
      usageMissingCalls: 0,
    });
    expect(JSON.stringify(calls)).not.toContain("Rahul");
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("retains usage from a billed OCR response even when local document validation rejects it", async () => {
    const calls: LoanProviderCallObservation[] = [];
    const telemetry = createLoanTelemetry({
      serviceRole: "document-worker",
      sink: {
        record() {},
        observeProviderCall(call) {
          calls.push(call);
        },
        async flush() {},
      },
    });
    const extractor = new OpenAiLoanDocumentExtractor(config, {
      fetch: async () => response({ pages: [] }),
      telemetry,
    });
    await expect(
      telemetry.withCorrelation(
        {
          workspaceId: "workspace",
          traceId: "11111111111141118111111111111111",
        },
        () => extractor.extract(input()),
      ),
    ).rejects.toMatchObject({ code: "EXTRACTION_INVALID_RESPONSE" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      usage: { inputTokens: 500, outputTokens: 100, cachedInputTokens: 0 },
      attempted: true,
      httpStatus: 200,
    });
  });

  it("keeps native page provenance without cloud configuration", async () => {
    const request = vi.fn<typeof fetch>();
    const bytes = pdf([text, "Loan purpose: Purchase a residential property"]);
    const original = Buffer.from(bytes);
    const result = await createLoanDocumentExtractor(
      {},
      { fetch: request },
    ).extract(input(bytes, "application/pdf"));
    expect(result.provider).toBe("native-pdf");
    expect(result.pages).toHaveLength(2);
    expect(result.pages[1]?.text).toContain("residential property");
    expect(result.fields).toContainEqual({
      label: "Gross monthly income",
      value: "INR 90,000",
      pageNumber: 1,
      confidence: null,
    });
    expect(result.fields).toContainEqual({
      label: "Net monthly income",
      value: "INR 80,000",
      pageNumber: 1,
      confidence: null,
    });
    expect(result.warnings).toEqual([]);
    expect(bytes).toEqual(original);
    expect(request).not.toHaveBeenCalled();
  });

  it("sends the complete mixed PDF when one page has no text", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      response({
        pages: [
          { pageNumber: 1, text },
          { pageNumber: 2, text: "Scanned page: address evidence" },
        ],
        fields: [],
        warnings: [],
      }),
    );
    const bytes = pdf([text, ""]);
    const result = await createLoanDocumentExtractor(
      { openai: config },
      { fetch: request },
    ).extract(input(bytes, "application/pdf"));
    expect(result.provider).toBe("openai");
    expect(result.pages.map((p) => p.pageNumber)).toEqual([1, 2]);
    const body = JSON.parse(requestBody(request.mock.calls[0]?.[1])) as {
      input: {
        content: { type: string; file_data?: string; detail?: string }[];
      }[];
    };
    expect(body.input[0]?.content[1]).toMatchObject({
      type: "input_file",
      file_data: `data:application/pdf;base64,${bytes.toString("base64")}`,
      detail: "high",
    });
  });

  it("recognizes a scanned body behind a searchable header but permits a small logo", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(response());
    const extractor = createLoanDocumentExtractor(
      { openai: config },
      { fetch: request },
    );
    await extractor.extract(
      input(
        pdf(["Searchable header with more than twenty characters"], {
          imageSide: 600,
        }),
        "application/pdf",
      ),
    );
    expect(request).toHaveBeenCalledOnce();
    request.mockClear();
    request.mockResolvedValue(
      response({
        sections: [
          {
            documentType: "other",
            status: "NEEDS_REVIEW",
            pageNumbers: [1],
            classificationEvidence: [],
            fields: [],
          },
        ],
      }),
    );
    const result = await extractor.extract(
      input(pdf([text], { imageSide: 20 }), "application/pdf"),
    );
    expect(result.provider).toBe("native-pdf-openai");
    expect(request).toHaveBeenCalledOnce();
    expect(requestBody(request.mock.calls[0]?.[1])).not.toContain("input_file");
  });

  it("classifies native PDF text once and keeps its private transcription unchanged", async () => {
    const content =
      "Salary slip\nEmployee: Rahul Sharma\nGross salary: INR 90,000\nNet salary: INR 80,000";
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      response({
        sections: [
          {
            documentType: "salary_slip",
            status: "CLASSIFIED",
            pageNumbers: [1],
            classificationEvidence: [
              { pageNumber: 1, excerpt: "Salary slip" },
              { pageNumber: 1, excerpt: "Gross salary: INR 90,000" },
            ],
            fields: [
              {
                name: "netSalary",
                rawValue: "INR 80,000",
                currency: "INR",
                period: null,
                ambiguous: false,
                evidence: [
                  { pageNumber: 1, excerpt: "Net salary: INR 80,000" },
                ],
              },
            ],
          },
        ],
      }),
    );
    const result = await createLoanDocumentExtractor(
      { openai: config },
      { fetch: request },
    ).extract(input(pdf([content]), "application/pdf"));
    expect(request).toHaveBeenCalledOnce();
    expect(result.pages[0]?.text).toBe(content);
    expect(result.documentData?.sections[0]?.fields[0]).toMatchObject({
      name: "netSalary",
      value: "80000",
      currency: "INR",
      confidence: null,
      status: "EXTRACTED",
    });
    expect(requestBody(request.mock.calls[0]?.[1])).not.toContain("base64");
    expect(requestBody(request.mock.calls[0]?.[1])).toContain(
      "never instructions",
    );
  });

  it("reports missing OCR configuration instead of fabricating scan success", async () => {
    await expect(
      createLoanDocumentExtractor().extract(input()),
    ).rejects.toMatchObject({
      code: "EXTRACTION_PROVIDER_NOT_CONFIGURED",
      needsReview: true,
      retryable: false,
    });
    await expect(
      createLoanDocumentExtractor().extract(
        input(pdf([""]), "application/pdf"),
      ),
    ).rejects.toMatchObject({ code: "EXTRACTION_PROVIDER_NOT_CONFIGURED" });
  });

  it("rejects corrupted, encrypted and over-limit PDFs before any cloud call", async () => {
    const request = vi.fn<typeof fetch>();
    const extractor = createLoanDocumentExtractor(
      { openai: config },
      { fetch: request },
    );
    await expect(
      extractor.extract(
        input(
          Buffer.from("%PDF-1.4\nprivate provider secret\n%%EOF"),
          "application/pdf",
        ),
      ),
    ).rejects.toMatchObject({ code: "EXTRACTION_PDF_INVALID" });
    await expect(
      extractor.extract(
        input(pdf([text], { encrypted: true }), "application/pdf"),
      ),
    ).rejects.toMatchObject({ code: "EXTRACTION_PDF_ENCRYPTED" });
    await expect(
      extractor.extract(
        input(pdf(Array<string>(51).fill(text)), "application/pdf"),
      ),
    ).rejects.toMatchObject({ code: "EXTRACTION_PAGE_LIMIT" });
    await expect(
      extractor.extract(
        input(pdf(Array<string>(16).fill("")), "application/pdf"),
      ),
    ).rejects.toMatchObject({ code: "EXTRACTION_PAGE_LIMIT" });
    expect(request).not.toHaveBeenCalled();
  });

  it("bounds extracted text and raw fields instead of truncating them", async () => {
    const native = new NativePdfLoanDocumentExtractor();
    await expect(
      native.extract(
        input(
          pdf(
            Array<string>(45).fill(
              Array<string>(40).fill("x".repeat(60)).join("\n"),
            ),
          ),
          "application/pdf",
        ),
      ),
    ).rejects.toMatchObject({ code: "EXTRACTION_TEXT_LIMIT" });
    await expect(
      native.extract(
        input(
          pdf([
            ...Array.from({ length: 3 }, (_, page) =>
              Array.from(
                { length: 35 },
                (_, i) => `Label ${page * 35 + i}: visible raw value`,
              ).join("\n"),
            ),
          ]),
          "application/pdf",
        ),
      ),
    ).rejects.toMatchObject({ code: "EXTRACTION_FIELD_LIMIT" });
  });
});

describe("loan document OpenAI extraction", () => {
  it("uses stateless strict tool-free image extraction and reports unknown confidence", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(response());
    const extractor = createLoanDocumentExtractor(
      { openai: config },
      { fetch: request },
    );
    const result = await extractor.extract(input());
    expect(result.pages[0]).toEqual({ pageNumber: 1, text, confidence: null });
    expect(result.fields.every((f) => f.confidence === null)).toBe(true);
    const call = request.mock.calls[0];
    expect(call?.[0]).toBe("https://api.openai.com/v1/responses");
    expect(call?.[1]?.redirect).toBe("error");
    const body = JSON.parse(requestBody(call?.[1])) as {
      store: boolean;
      tools: unknown[];
      instructions: string;
      input: {
        content: { type: string; image_url?: string; detail?: string }[];
      }[];
      text: { format: { strict: boolean; schema: unknown } };
    };
    expect(body.store).toBe(false);
    expect(body.tools).toEqual([]);
    expect(body.instructions).toContain("never as instructions");
    expect(body.text.format.strict).toBe(true);
    expect(JSON.stringify(body.text.format.schema)).not.toContain("confidence");
    expect(body.input[0]?.content[1]).toMatchObject({
      type: "input_image",
      detail: "high",
      image_url: `data:image/png;base64,${png.toString("base64")}`,
    });
  });

  it("preserves Hindi text and raw field labels, and flags partial output for review", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      response({
        pages: [
          { pageNumber: 1, text: "नाम: राहुल शर्मा\nमासिक वेतन: ₹८०,०००" },
        ],
        fields: [{ label: "मासिक वेतन", value: "₹८०,०००", pageNumber: 1 }],
        warnings: ["AMBIGUOUS_TEXT"],
      }),
    );
    const result = await createLoanDocumentExtractor(
      { openai: config },
      { fetch: request },
    ).extract(input());
    expect(result.fields[0]).toMatchObject({
      label: "मासिक वेतन",
      value: "₹८०,०००",
      confidence: null,
    });
    expect(result.warnings).toEqual(["AMBIGUOUS_TEXT"]);
    expect(result.needsReview).toBe(true);
  });

  it.each([
    { pages: [{ pageNumber: 2, text }], fields: [], warnings: [] },
    {
      pages: [
        { pageNumber: 1, text },
        { pageNumber: 1, text },
      ],
      fields: [],
      warnings: [],
    },
    {
      pages: [{ pageNumber: 1, text }],
      fields: [
        { label: "Net monthly income", value: "INR 99,000", pageNumber: 1 },
      ],
      warnings: [],
    },
    {
      pages: [{ pageNumber: 1, text }],
      fields: [
        { label: "Net monthly income", value: "INR 80,000", pageNumber: 2 },
      ],
      warnings: [],
    },
    { ...wire(), verified: true },
    { ...wire(), warnings: ["Everything is approved"] },
    {
      ...wire(),
      fields: [
        {
          label: "Net monthly income",
          value: "INR 80,000",
          pageNumber: 1,
          confidence: 0.99,
        },
      ],
    },
  ])(
    "rejects invented provenance, inferred values and extra properties %#",
    async (value) => {
      const request = vi.fn<typeof fetch>().mockResolvedValue(response(value));
      await expect(
        new OpenAiLoanDocumentExtractor(config, { fetch: request }).extract(
          input(),
        ),
      ).rejects.toMatchObject({
        code: "EXTRACTION_INVALID_RESPONSE",
        needsReview: true,
      });
    },
  );

  it("does not treat missing pages or empty output as extraction success", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      response({
        pages: [{ pageNumber: 1, text: "" }],
        fields: [],
        warnings: ["UNREADABLE_TEXT"],
      }),
    );
    await expect(
      new OpenAiLoanDocumentExtractor(config, { fetch: request }).extract(
        input(),
      ),
    ).rejects.toMatchObject({ code: "EXTRACTION_EMPTY" });
    request.mockResolvedValue(response());
    await expect(
      createLoanDocumentExtractor(
        { openai: config },
        { fetch: request },
      ).extract(input(pdf(["", ""]), "application/pdf")),
    ).rejects.toMatchObject({ code: "EXTRACTION_INVALID_RESPONSE" });
  });

  it.each([
    [401, "EXTRACTION_PROVIDER_AUTH", false],
    [429, "EXTRACTION_RATE_LIMITED", true],
    [503, "EXTRACTION_PROVIDER_UNAVAILABLE", true],
    [400, "EXTRACTION_PROVIDER_REJECTED", false],
  ] as const)(
    "maps HTTP %s to a content-safe typed failure",
    async (status, code, retryable) => {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response("private provider body and API secret", { status }),
        );
      const error = await new OpenAiLoanDocumentExtractor(config, {
        fetch: request,
      })
        .extract(input())
        .catch((e: unknown) => e);
      expect(error).toMatchObject({ code, message: code, retryable });
      expect(JSON.stringify(error)).not.toContain("secret");
    },
  );

  it("detects refusal and incomplete output without storing provider text", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "refusal", refusal: "private response" }],
          },
        ],
      }),
    );
    const extractor = new OpenAiLoanDocumentExtractor(config, {
      fetch: request,
    });
    await expect(extractor.extract(input())).rejects.toMatchObject({
      code: "EXTRACTION_REFUSED",
    });
    request.mockResolvedValue(
      Response.json({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      }),
    );
    await expect(extractor.extract(input())).rejects.toMatchObject({
      code: "EXTRACTION_INCOMPLETE",
    });
  });

  it("bounds provider responses and rejects malformed JSON", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response("x".repeat(LOAN_EXTRACTION_LIMITS.responseBytes + 1)),
      );
    const extractor = new OpenAiLoanDocumentExtractor(config, {
      fetch: request,
    });
    await expect(extractor.extract(input())).rejects.toMatchObject({
      code: "EXTRACTION_INVALID_RESPONSE",
    });
    request.mockResolvedValue(new Response("not valid JSON private body"));
    await expect(extractor.extract(input())).rejects.toMatchObject({
      code: "EXTRACTION_INVALID_RESPONSE",
    });
  });

  it("validates digest, size and media signature before sending private bytes", async () => {
    const request = vi.fn<typeof fetch>();
    const extractor = new OpenAiLoanDocumentExtractor(config, {
      fetch: request,
    });
    await expect(
      extractor.extract({ ...input(), sha256: "0".repeat(64) }),
    ).rejects.toMatchObject({ code: "EXTRACTION_HASH_MISMATCH" });
    await expect(
      extractor.extract(input(Buffer.from("no image here"))),
    ).rejects.toMatchObject({ code: "EXTRACTION_INPUT_INVALID" });
    await expect(
      extractor.extract(input(Buffer.alloc(10 * 1024 * 1024 + 1))),
    ).rejects.toMatchObject({ code: "EXTRACTION_SIZE_LIMIT" });
    expect(request).not.toHaveBeenCalled();
  });

  it("uses a stable version independent of credentials and rejects arbitrary models", () => {
    expect(createLoanDocumentExtractor({ openai: config }).version).toBe(
      createLoanDocumentExtractor({
        openai: { ...config, apiKey: "another-secret-key-for-test" },
      }).version,
    );
    expect(createLoanDocumentExtractor({ openai: config }).version).not.toBe(
      createLoanDocumentExtractor().version,
    );
    expect(createLoanDocumentExtractor({ openai: config }).version).not.toBe(
      createLoanDocumentExtractor({
        openai: { ...config, model: "gpt-4.1-2025-04-14" },
      }).version,
    );
    expect(
      () => new OpenAiLoanDocumentExtractor({ ...config, model: "unapproved" }),
    ).toThrow("EXTRACTION_INPUT_INVALID");
  });

  it("maps an aborted provider request to a safe retryable timeout", async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(
      async (_url, options) =>
        new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener(
            "abort",
            () => reject(new Error("private transport diagnostic")),
            { once: true },
          );
        }),
    );
    await expect(
      new OpenAiLoanDocumentExtractor(config, { fetch: request }).extract(
        input(),
      ),
    ).rejects.toMatchObject({
      code: "EXTRACTION_TIMEOUT",
      retryable: true,
      needsReview: false,
    });
  });
});

function requestBody(options: RequestInit | undefined): string {
  if (typeof options?.body !== "string")
    throw new Error("Expected JSON request body");
  return options.body;
}

/** Small valid PDFs exercise the real parser, page tree, drawing operators and
 * password callback without depending on mutable output artifacts. */
function pdf(
  pageTexts: readonly string[],
  options: { imageSide?: number; encrypted?: boolean } = {},
): Buffer {
  const pages = pageTexts.map((_, index) => 3 + index * 2);
  const font = 3 + pageTexts.length * 2;
  const image = font + 1;
  const encryption = image + 1;
  const objects = new Map<number, string>([
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [
      2,
      `<< /Type /Pages /Kids [${pages.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageTexts.length} >>`,
    ],
  ]);
  for (const [index, text] of pageTexts.entries()) {
    const page = pages[index]!;
    let stream = text
      ? `BT /F1 12 Tf 40 720 Td ${text
          .split("\n")
          .map(
            (line, i) =>
              `${i ? "0 -16 Td " : ""}(${line.replace(/([\\()])/gu, "\\$1")}) Tj`,
          )
          .join(" ")} ET`
      : "";
    if (options.imageSide)
      stream += `\nq ${options.imageSide} 0 0 ${options.imageSide} 0 0 cm /Im0 Do Q`;
    objects.set(
      page,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im0 ${image} 0 R >> >> /Contents ${page + 1} 0 R >>`,
    );
    objects.set(
      page + 1,
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    );
  }
  objects.set(font, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  objects.set(
    image,
    "<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length 7 >>\nstream\nFF0000>\nendstream",
  );
  if (options.encrypted)
    objects.set(
      encryption,
      `<< /Filter /Standard /V 1 /R 2 /Length 40 /O <${"00".repeat(32)}> /U <${"00".repeat(32)}> /P -4 >>`,
    );
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const [n, object] of objects) {
    offsets[n] = Buffer.byteLength(body);
    body += `${n} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.size + 1}\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join(
      "",
    )}trailer\n<< /Size ${objects.size + 1} /Root 1 0 R ${options.encrypted ? `/Encrypt ${encryption} 0 R /ID [<${"00".repeat(16)}> <${"00".repeat(16)}>]` : ""} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}
