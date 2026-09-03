import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";

import {
  KnowledgeIngestionStatusSchema,
  KnowledgeSubmissionContentSchema,
  KNOWLEDGE_MAX_FAQ_ENTRIES,
  KNOWLEDGE_MAX_PDF_BASE64_CHARACTERS,
  SubmitKnowledgeIngestionResponseSchema,
  SubmitKnowledgeSourceRequestSchema,
  SubmitKnowledgeVersionRequestSchema,
} from "./knowledge.js";

const ID = "00000000-0000-7000-8000-000000000001";
const TIMESTAMP = "2026-09-02T12:34:56.789Z";

const contents = [
  { sourceType: "TEXT", text: "Tenant-approved plain text." },
  { sourceType: "MARKDOWN", markdown: "# Approved policy" },
  {
    sourceType: "PDF",
    mediaType: "application/pdf",
    artifactBase64: "JVBERg==",
    fileName: "policy.pdf",
  },
  {
    sourceType: "MANUAL_FAQ",
    entries: [{ question: "When are we open?", answer: "Nine to five." }],
  },
] as const;

describe("Phase 10 knowledge HTTP contracts", () => {
  it.each(contents)("accepts bounded $sourceType content", (content) => {
    expect(Value.Check(KnowledgeSubmissionContentSchema, content)).toBe(true);
    expect(Value.Check(SubmitKnowledgeVersionRequestSchema, { content })).toBe(
      true,
    );
  });

  it("requires explicit source governance and excludes tenant selectors", () => {
    const request = {
      knowledgeBaseId: ID,
      title: "Leasing policy",
      authority: "APPROVED",
      sensitivity: "INTERNAL",
      audience: ["leasing-agents", "supervisors:v1"],
      effectiveFrom: TIMESTAMP,
      content: contents[0],
    };

    expect(Value.Check(SubmitKnowledgeSourceRequestSchema, request)).toBe(true);
    expect(
      Value.Check(SubmitKnowledgeSourceRequestSchema, {
        ...request,
        workspaceId: ID,
      }),
    ).toBe(false);
    expect(
      Value.Check(SubmitKnowledgeSourceRequestSchema, {
        ...request,
        audience: [],
      }),
    ).toBe(false);
    expect(
      Value.Check(SubmitKnowledgeSourceRequestSchema, {
        knowledgeBaseId: ID,
        title: "Leasing policy",
        content: contents[0],
      }),
    ).toBe(false);
  });

  it("rejects ambiguous, malformed, and unbounded content", () => {
    expect(
      Value.Check(KnowledgeSubmissionContentSchema, {
        sourceType: "TEXT",
        text: "valid",
        markdown: "ambiguous",
      }),
    ).toBe(false);
    expect(
      Value.Check(KnowledgeSubmissionContentSchema, {
        sourceType: "PDF",
        mediaType: "application/pdf",
        artifactBase64: "not base64!",
      }),
    ).toBe(false);
    expect(
      Value.Check(KnowledgeSubmissionContentSchema, {
        sourceType: "PDF",
        mediaType: "application/pdf",
        artifactBase64: "A".repeat(KNOWLEDGE_MAX_PDF_BASE64_CHARACTERS + 1),
      }),
    ).toBe(false);
    expect(
      Value.Check(KnowledgeSubmissionContentSchema, {
        sourceType: "MANUAL_FAQ",
        entries: Array.from({ length: KNOWLEDGE_MAX_FAQ_ENTRIES + 1 }, () => ({
          question: "Question?",
          answer: "Answer.",
        })),
      }),
    ).toBe(false);
  });

  it("models lifecycle timestamps and failure disclosure explicitly", () => {
    const common = {
      ingestionId: ID,
      knowledgeBaseId: ID,
      sourceId: ID,
      versionId: ID,
      sourceType: "TEXT",
      pipelineVersion: "phase10-governed-ingestion-v1",
      chunkCount: 0,
      instructionLikePatternCount: 0,
      submittedAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    };
    const queued = {
      ...common,
      status: "QUEUED",
      failureCode: null,
      startedAt: null,
      completedAt: null,
      corpusGeneration: null,
    };
    const ready = {
      ...common,
      status: "READY",
      chunkCount: 2,
      failureCode: null,
      startedAt: TIMESTAMP,
      completedAt: TIMESTAMP,
      corpusGeneration: 3,
    };
    const failed = {
      ...common,
      status: "FAILED",
      failureCode: "PDF_TEXT_UNAVAILABLE",
      startedAt: TIMESTAMP,
      completedAt: TIMESTAMP,
      corpusGeneration: null,
    };

    expect(Value.Check(KnowledgeIngestionStatusSchema, queued)).toBe(true);
    expect(Value.Check(KnowledgeIngestionStatusSchema, ready)).toBe(true);
    expect(Value.Check(KnowledgeIngestionStatusSchema, failed)).toBe(true);
    expect(
      Value.Check(KnowledgeIngestionStatusSchema, {
        ...failed,
        startedAt: null,
      }),
    ).toBe(true);
    expect(
      Value.Check(KnowledgeIngestionStatusSchema, {
        ...failed,
        failureDetail: { rawParserError: "must remain internal" },
      }),
    ).toBe(false);
    expect(
      Value.Check(KnowledgeIngestionStatusSchema, {
        ...queued,
        startedAt: TIMESTAMP,
      }),
    ).toBe(false);
    expect(
      Value.Check(SubmitKnowledgeIngestionResponseSchema, {
        ingestion: queued,
        replayed: true,
      }),
    ).toBe(true);
  });
});
