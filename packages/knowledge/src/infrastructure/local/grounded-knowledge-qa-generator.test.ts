import { describe, expect, it, vi } from "vitest";

import { encodeManualFaqArtifact } from "../../domain/knowledge-ingestion-rules.js";
import type { KnowledgeArtifact } from "../../domain/knowledge-ingestion.js";
import { validateGeneratedKnowledgeQaEntries } from "../../domain/knowledge-qa-rules.js";
import { DeterministicKnowledgeEmbeddingProvider } from "./deterministic-knowledge-embedding-provider.js";
import { LocalKnowledgeSourceExtractorRegistry } from "./knowledge-source-extractor-registry.js";
import { GroundedKnowledgeQaGenerator } from "../../application/generate-knowledge-qa.js";
import type { KnowledgeQaModel } from "../../application/ports/knowledge-qa-generator.js";
import { KnowledgeArtifactProcessor } from "../../application/process-knowledge-artifact.js";

const processor = new KnowledgeArtifactProcessor({
  embeddingProvider: new DeterministicKnowledgeEmbeddingProvider(),
  extractorRegistry: new LocalKnowledgeSourceExtractorRegistry(),
});

describe("grounded document Q&A generation", () => {
  it("creates explicitly extractive drafts and retains original source lines and conditions", async () => {
    const text =
      "Eligibility: Applicants must be aged 21 or older. Final approval is subject to lender assessment.\n\nProcessing fees: A fee may apply; refer to the lender's offer.";
    const result = await new GroundedKnowledgeQaGenerator({
      processor,
    }).generate({ artifact: source(text) });
    expect(result.generation).toMatchObject({
      mode: "EXTRACTIVE",
      provider: "local",
      model: null,
    });
    expect(result.processed.normalizedContent).toBe(text);
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]?.answer).toBe(text.split("\n\n")[0]);
    expect(result.entries[0]?.evidence[0]?.locations).toContainEqual({
      kind: "TEXT",
      startLine: 1,
      endLine: 1,
    });
    for (const entry of result.entries) {
      expect(
        entry.evidence.some(({ quote }) => quote.includes(entry.answer)),
      ).toBe(true);
    }
  });

  it("imports manual FAQ without invoking a model and preserves FAQ entry citations", async () => {
    const generate = vi.fn<KnowledgeQaModel["generate"]>();
    const artifact: KnowledgeArtifact = {
      sourceType: "MANUAL_FAQ",
      mediaType: "application/json",
      bytes: encodeManualFaqArtifact([
        {
          question: "Is approval guaranteed?",
          answer: "No. Approval is subject to lender assessment.",
        },
      ]),
    };
    const result = await new GroundedKnowledgeQaGenerator({
      processor,
      model: { provider: "test", model: "test-model", generate },
    }).generate({ artifact });
    expect(generate).not.toHaveBeenCalled();
    expect(result.generation.mode).toBe("MANUAL");
    expect(result.entries[0]).toMatchObject({
      question: "Is approval guaranteed?",
      answer: "No. Approval is subject to lender assessment.",
    });
    expect(result.entries[0]?.evidence[0]?.locations).toContainEqual({
      kind: "MANUAL_FAQ",
      entryNumber: 1,
    });
  });

  it("uses Markdown section headings for questions without generating heading-only answers", async () => {
    const artifact: KnowledgeArtifact = {
      sourceType: "MARKDOWN",
      mediaType: "text/markdown",
      bytes: new TextEncoder().encode(
        "# Home loans\n\n## Eligibility\n\nMinimum age is 21.\n\n## Tenure\n\nThe maximum tenure is 20 years.",
      ),
    };
    const result = await new GroundedKnowledgeQaGenerator({
      processor,
    }).generate({ artifact });
    expect(
      result.entries.map(({ question, answer }) => ({ question, answer })),
    ).toEqual([
      {
        question: "What does the document say about Eligibility?",
        answer: "Minimum age is 21.",
      },
      {
        question: "What does the document say about Tenure?",
        answer: "The maximum tenure is 20 years.",
      },
    ]);
    expect(result.entries[1]?.evidence[0]?.locations).toContainEqual({
      kind: "MARKDOWN",
      startLine: 9,
      endLine: 9,
      headingPath: ["Home loans", "Tenure"],
    });
  });

  it("keeps a sibling manual FAQ out of each answer's quote and locations", async () => {
    const artifact: KnowledgeArtifact = {
      sourceType: "MANUAL_FAQ",
      mediaType: "application/json",
      bytes: encodeManualFaqArtifact([
        {
          question: "What is the minimum age?",
          answer: "The minimum age is 21.",
        },
        {
          question: "What is the discontinued promotion?",
          answer: "REJECTED_PROMOTION gives an outdated discount.",
        },
      ]),
    };
    const result = await new GroundedKnowledgeQaGenerator({
      processor,
    }).generate({ artifact });
    expect(result.processed.chunks).toHaveLength(1);
    expect(result.entries[0]?.evidence).toEqual([
      {
        chunkIndex: 0,
        quote: "The minimum age is 21.",
        locations: [{ kind: "MANUAL_FAQ", entryNumber: 1 }],
      },
    ]);
    expect(result.entries[1]?.evidence).toEqual([
      {
        chunkIndex: 0,
        quote: "REJECTED_PROMOTION gives an outdated discount.",
        locations: [{ kind: "MANUAL_FAQ", entryNumber: 2 }],
      },
    ]);
  });

  it("retains exact answer evidence across multiple chunks without neighbouring FAQ text", async () => {
    const answer = "Keep this condition unchanged. ".repeat(90).trim();
    const artifact: KnowledgeArtifact = {
      sourceType: "MANUAL_FAQ",
      mediaType: "application/json",
      bytes: encodeManualFaqArtifact([
        { question: "What is the condition?", answer },
        {
          question: "What is the rejected policy?",
          answer: "REJECTED_POLICY must not enter another answer.",
        },
      ]),
    };
    const result = await new GroundedKnowledgeQaGenerator({
      processor,
    }).generate({ artifact });
    expect(result.entries[0]?.evidence.length).toBeGreaterThan(1);
    expect(
      result.entries[0]?.evidence.every(
        ({ quote, locations }) =>
          answer.includes(quote) &&
          locations.every(
            (location) =>
              location.kind === "MANUAL_FAQ" && location.entryNumber === 1,
          ),
      ),
    ).toBe(true);
    expect(JSON.stringify(result.entries[0]?.evidence)).not.toContain(
      "REJECTED_POLICY",
    );
  });

  it("narrows a valid broad model citation to its exact answer", async () => {
    const processed = await processor.process(
      source("Minimum age is 21.\n\nA discontinued promotion is unreviewed."),
    );
    const entries = validateGeneratedKnowledgeQaEntries(
      {
        entries: [
          {
            question: "Minimum age?",
            answer: "Minimum age is 21.",
            evidence: [{ chunkIndex: 0, quote: processed.chunks[0]?.content }],
          },
        ],
      },
      processed.chunks,
    );
    expect(entries[0]?.evidence[0]?.quote).toBe("Minimum age is 21.");
  });

  it("returns AI provenance only after every batch completes and verifies its source", async () => {
    const generate = vi.fn<KnowledgeQaModel["generate"]>(
      async ({ passages }) => ({
        entries: passages.map(({ chunkIndex, content }) => ({
          question: `What is requirement ${chunkIndex}?`,
          answer: content,
          evidence: [{ chunkIndex, quote: content }],
        })),
      }),
    );
    const text = Array.from(
      { length: 14 },
      (_, index) =>
        `Requirement ${index}: ${"Keep the lender condition unchanged. ".repeat(28)}`,
    ).join("\n\n");
    const result = await new GroundedKnowledgeQaGenerator({
      processor,
      model: { provider: "test", model: "pinned-model", generate },
    }).generate({ artifact: source(text) });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(result.generation).toMatchObject({
      mode: "AI",
      provider: "test",
      model: "pinned-model",
    });
    expect(result.entries).toHaveLength(result.processed.chunks.length);
    expect(
      new Set(
        result.entries.flatMap(({ evidence }) =>
          evidence.map(({ chunkIndex }) => chunkIndex),
        ),
      ).size,
    ).toBe(result.processed.chunks.length);
  });

  it("fails the entire generation if a later batch fails after earlier answers succeeded", async () => {
    let calls = 0;
    const model: KnowledgeQaModel = {
      provider: "test",
      model: "test-model",
      generate: async ({ passages }) => {
        calls += 1;
        if (calls === 2) throw new Error("sensitive provider error");
        return {
          entries: passages.map(({ chunkIndex, content }) => ({
            question: `What is requirement ${chunkIndex}?`,
            answer: content,
            evidence: [{ chunkIndex, quote: content }],
          })),
        };
      },
    };
    const text = Array.from(
      { length: 14 },
      (_, index) =>
        `Requirement ${index}: ${"Keep the lender condition unchanged. ".repeat(28)}`,
    ).join("\n\n");
    await expect(
      new GroundedKnowledgeQaGenerator({ processor, model }).generate({
        artifact: source(text),
      }),
    ).rejects.toMatchObject({ code: "KNOWLEDGE_QA_PROVIDER_FAILED" });
    expect(calls).toBe(2);
  });

  it("rejects the AI document budget before making a model call", async () => {
    const generate = vi.fn<KnowledgeQaModel["generate"]>();
    const text = "A condition must be reviewed. ".repeat(5_000);
    await expect(
      new GroundedKnowledgeQaGenerator({
        processor,
        model: { provider: "test", model: "test-model", generate },
      }).generate({ artifact: source(text) }),
    ).rejects.toMatchObject({ code: "KNOWLEDGE_QA_GENERATION_LIMIT" });
    expect(generate).not.toHaveBeenCalled();
  });

  it("links model answers to extractor-owned locations, deduplicates exact Q&A, and preserves conflicting answers", async () => {
    const processed = await processor.process(
      source("The processing fee is 1%.\n\nThe processing fee is 2%."),
    );
    const first = {
      question: "What is the fee?",
      answer: "The processing fee is 1%.",
      evidence: [{ chunkIndex: 0, quote: "The processing fee is 1%." }],
    };
    const second = {
      ...first,
      answer: "The processing fee is 2%.",
      evidence: [{ chunkIndex: 0, quote: "The processing fee is 2%." }],
    };
    const entries = validateGeneratedKnowledgeQaEntries(
      { entries: [first, first, second] },
      processed.chunks,
    );
    expect(entries).toHaveLength(2);
    expect(entries[0]?.evidence[0]?.locations).toEqual(
      processed.chunks[0]?.locations,
    );
  });

  it.each([
    {
      answer: "Approval is guaranteed.",
      quote: "Approval is subject to assessment.",
      chunkIndex: 0,
    },
    {
      answer: "Approval is guaranteed.",
      quote: "Approval is guaranteed.",
      chunkIndex: 0,
    },
    {
      answer: "Approval is subject to assessment.",
      quote: "Approval is subject to assessment.",
      chunkIndex: 999,
    },
  ])(
    "rejects fabricated answer, quote, or passage references: %j",
    async ({ answer, quote, chunkIndex }) => {
      const model: KnowledgeQaModel = {
        provider: "test",
        model: "test-model",
        generate: async () => ({
          entries: [
            {
              question: "Is approval guaranteed?",
              answer,
              evidence: [{ quote, chunkIndex }],
            },
          ],
        }),
      };
      await expect(
        new GroundedKnowledgeQaGenerator({ processor, model }).generate({
          artifact: source("Approval is subject to assessment."),
        }),
      ).rejects.toMatchObject({ code: "KNOWLEDGE_QA_INVALID_OUTPUT" });
    },
  );

  it("rejects model-supplied locations and extra fields instead of accepting fabricated page numbers", async () => {
    const processed = await processor.process(source("Minimum age is 21."));
    expect(() =>
      validateGeneratedKnowledgeQaEntries(
        {
          entries: [
            {
              question: "Minimum age?",
              answer: "Minimum age is 21.",
              evidence: [
                {
                  chunkIndex: 0,
                  quote: "Minimum age is 21.",
                  locations: [{ kind: "PDF", pageNumber: 123 }],
                },
              ],
            },
          ],
        },
        processed.chunks,
      ),
    ).toThrow();
  });

  it("retains the requested AI mode and fails safely instead of silently switching to local drafts", async () => {
    const model: KnowledgeQaModel = {
      provider: "test",
      model: "test-model",
      generate: async () => {
        throw new Error("secret document and API credential");
      },
    };
    const failure = await new GroundedKnowledgeQaGenerator({ processor, model })
      .generate({ artifact: source("Confidential source text.") })
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: "KNOWLEDGE_QA_PROVIDER_FAILED",
      retryable: true,
    });
    expect(JSON.stringify(failure)).not.toContain("secret document");
    expect(JSON.stringify(failure)).not.toContain("Confidential");
  });

  it("enforces a total generation deadline and aborts a stalled model", async () => {
    let observedSignal: AbortSignal | undefined;
    const model: KnowledgeQaModel = {
      provider: "test",
      model: "test-model",
      generate: ({ signal }) => {
        observedSignal = signal;
        return new Promise(() => {});
      },
    };
    await expect(
      new GroundedKnowledgeQaGenerator({
        processor,
        model,
        timeoutMs: 20,
      }).generate({ artifact: source("Minimum age is 21.") }),
    ).rejects.toMatchObject({ code: "KNOWLEDGE_QA_TIMEOUT" });
    expect(observedSignal?.aborted).toBe(true);
  });

  it("rejects an already-cancelled request before reading the document", async () => {
    const process = vi.fn();
    const controller = new AbortController();
    controller.abort("sensitive reason");
    await expect(
      new GroundedKnowledgeQaGenerator({ processor: { process } }).generate({
        artifact: source("Minimum age is 21."),
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "KNOWLEDGE_QA_TIMEOUT" });
    expect(process).not.toHaveBeenCalled();
  });

  it("reports limits instead of silently discarding answers", async () => {
    const text = Array.from(
      { length: 129 },
      (_, index) => `Requirement ${index}: supply the specified document.`,
    ).join("\n\n");
    await expect(
      new GroundedKnowledgeQaGenerator({ processor }).generate({
        artifact: source(text),
      }),
    ).rejects.toMatchObject({ code: "KNOWLEDGE_QA_GENERATION_LIMIT" });
  });
});

function source(text: string): KnowledgeArtifact {
  return {
    sourceType: "TEXT",
    mediaType: "text/plain",
    bytes: new TextEncoder().encode(text),
  };
}
