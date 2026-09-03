import { Type, type Static } from "@sinclair/typebox";

import { IsoTimestampSchema, UuidSchema } from "./common.js";

/**
 * These admission bounds mirror the Phase 10 knowledge pipeline. Character
 * limits are only a first transport check; the application service also
 * enforces the 512 KiB UTF-8/decoded-byte artifact ceiling.
 */
export const KNOWLEDGE_MAX_ARTIFACT_BYTES = 512 * 1024;
export const KNOWLEDGE_MAX_PDF_BASE64_CHARACTERS = 699_052;
export const KNOWLEDGE_MAX_FAQ_ENTRIES = 256;
export const KNOWLEDGE_MAX_FAQ_QUESTION_CHARACTERS = 1_000;
export const KNOWLEDGE_MAX_FAQ_ANSWER_CHARACTERS = 20_000;
export const KNOWLEDGE_MAX_CHUNKS = 512;

export const KnowledgeSourceTypeSchema = Type.Union([
  Type.Literal("TEXT"),
  Type.Literal("MARKDOWN"),
  Type.Literal("PDF"),
  Type.Literal("MANUAL_FAQ"),
]);

export const KnowledgeAuthoritySchema = Type.Union([
  Type.Literal("APPROVED"),
  Type.Literal("INTERNAL_REFERENCE"),
]);

export const KnowledgeSensitivitySchema = Type.Union([
  Type.Literal("PUBLIC"),
  Type.Literal("INTERNAL"),
  Type.Literal("CONFIDENTIAL"),
  Type.Literal("RESTRICTED"),
]);

const NonBlankArtifactTextSchema = Type.String({
  minLength: 1,
  maxLength: KNOWLEDGE_MAX_ARTIFACT_BYTES,
  pattern: "\\S",
});

export const TextKnowledgeContentSchema = Type.Object(
  {
    sourceType: Type.Literal("TEXT"),
    text: NonBlankArtifactTextSchema,
  },
  { additionalProperties: false },
);

export const MarkdownKnowledgeContentSchema = Type.Object(
  {
    sourceType: Type.Literal("MARKDOWN"),
    markdown: NonBlankArtifactTextSchema,
  },
  { additionalProperties: false },
);

export const PdfKnowledgeContentSchema = Type.Object(
  {
    sourceType: Type.Literal("PDF"),
    mediaType: Type.Literal("application/pdf"),
    artifactBase64: Type.String({
      minLength: 4,
      maxLength: KNOWLEDGE_MAX_PDF_BASE64_CHARACTERS,
      pattern:
        "^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$",
    }),
    fileName: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 255,
        pattern: "^[^/\\\\\\u0000-\\u001F\\u007F]+$",
      }),
    ),
  },
  { additionalProperties: false },
);

export const ManualFaqEntrySchema = Type.Object(
  {
    question: Type.String({
      minLength: 1,
      maxLength: KNOWLEDGE_MAX_FAQ_QUESTION_CHARACTERS,
      pattern: "\\S",
    }),
    answer: Type.String({
      minLength: 1,
      maxLength: KNOWLEDGE_MAX_FAQ_ANSWER_CHARACTERS,
      pattern: "\\S",
    }),
  },
  { additionalProperties: false },
);

export const ManualFaqKnowledgeContentSchema = Type.Object(
  {
    sourceType: Type.Literal("MANUAL_FAQ"),
    entries: Type.Array(ManualFaqEntrySchema, {
      minItems: 1,
      maxItems: KNOWLEDGE_MAX_FAQ_ENTRIES,
    }),
  },
  { additionalProperties: false },
);

/** Every source body is closed and self-identifies its extraction adapter. */
export const KnowledgeSubmissionContentSchema = Type.Union([
  TextKnowledgeContentSchema,
  MarkdownKnowledgeContentSchema,
  PdfKnowledgeContentSchema,
  ManualFaqKnowledgeContentSchema,
]);

const AudienceTokenSchema = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$",
});

export const SubmitKnowledgeSourceRequestSchema = Type.Object(
  {
    knowledgeBaseId: UuidSchema,
    title: Type.String({ minLength: 1, maxLength: 256, pattern: "\\S" }),
    authority: KnowledgeAuthoritySchema,
    sensitivity: KnowledgeSensitivitySchema,
    audience: Type.Optional(
      Type.Array(AudienceTokenSchema, {
        minItems: 1,
        maxItems: 16,
        uniqueItems: true,
      }),
    ),
    effectiveFrom: Type.Optional(IsoTimestampSchema),
    effectiveUntil: Type.Optional(IsoTimestampSchema),
    content: KnowledgeSubmissionContentSchema,
  },
  { additionalProperties: false },
);

export const SubmitKnowledgeVersionRequestSchema = Type.Object(
  {
    content: KnowledgeSubmissionContentSchema,
  },
  { additionalProperties: false },
);

export const KnowledgeIngestionStateSchema = Type.Union([
  Type.Literal("QUEUED"),
  Type.Literal("PROCESSING"),
  Type.Literal("READY"),
  Type.Literal("FAILED"),
]);

const ingestionCommonProperties = {
  ingestionId: UuidSchema,
  knowledgeBaseId: UuidSchema,
  sourceId: UuidSchema,
  versionId: UuidSchema,
  sourceType: KnowledgeSourceTypeSchema,
  pipelineVersion: Type.String({ minLength: 1, maxLength: 128 }),
  chunkCount: Type.Integer({ minimum: 0, maximum: KNOWLEDGE_MAX_CHUNKS }),
  instructionLikePatternCount: Type.Integer({ minimum: 0 }),
  submittedAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
} as const;

const QueuedKnowledgeIngestionSchema = Type.Object(
  {
    ...ingestionCommonProperties,
    status: Type.Literal("QUEUED"),
    failureCode: Type.Null(),
    startedAt: Type.Null(),
    completedAt: Type.Null(),
    corpusGeneration: Type.Null(),
  },
  { additionalProperties: false },
);

const ProcessingKnowledgeIngestionSchema = Type.Object(
  {
    ...ingestionCommonProperties,
    status: Type.Literal("PROCESSING"),
    failureCode: Type.Null(),
    startedAt: IsoTimestampSchema,
    completedAt: Type.Null(),
    corpusGeneration: Type.Null(),
  },
  { additionalProperties: false },
);

const ReadyKnowledgeIngestionSchema = Type.Object(
  {
    ...ingestionCommonProperties,
    status: Type.Literal("READY"),
    chunkCount: Type.Integer({ minimum: 1, maximum: KNOWLEDGE_MAX_CHUNKS }),
    failureCode: Type.Null(),
    startedAt: IsoTimestampSchema,
    completedAt: IsoTimestampSchema,
    corpusGeneration: Type.Integer({ minimum: 1 }),
  },
  { additionalProperties: false },
);

const FailedKnowledgeIngestionSchema = Type.Object(
  {
    ...ingestionCommonProperties,
    status: Type.Literal("FAILED"),
    failureCode: Type.String({
      minLength: 1,
      maxLength: 128,
      pattern: "^[A-Z][A-Z0-9_]*$",
    }),
    // A job can exhaust its lease/retry budget before extraction starts.
    startedAt: Type.Union([IsoTimestampSchema, Type.Null()]),
    completedAt: IsoTimestampSchema,
    corpusGeneration: Type.Null(),
  },
  { additionalProperties: false },
);

/**
 * Safe polling projection. It intentionally excludes artifact bytes,
 * extracted content, internal failure detail, and tenant identifiers.
 */
export const KnowledgeIngestionStatusSchema = Type.Union([
  QueuedKnowledgeIngestionSchema,
  ProcessingKnowledgeIngestionSchema,
  ReadyKnowledgeIngestionSchema,
  FailedKnowledgeIngestionSchema,
]);

export const SubmitKnowledgeIngestionResponseSchema = Type.Object(
  {
    ingestion: KnowledgeIngestionStatusSchema,
    replayed: Type.Boolean(),
  },
  { additionalProperties: false },
);

export type KnowledgeSourceType = Static<typeof KnowledgeSourceTypeSchema>;
export type KnowledgeAuthority = Static<typeof KnowledgeAuthoritySchema>;
export type KnowledgeSensitivity = Static<typeof KnowledgeSensitivitySchema>;
export type TextKnowledgeContent = Static<typeof TextKnowledgeContentSchema>;
export type MarkdownKnowledgeContent = Static<
  typeof MarkdownKnowledgeContentSchema
>;
export type PdfKnowledgeContent = Static<typeof PdfKnowledgeContentSchema>;
export type ManualFaqEntry = Static<typeof ManualFaqEntrySchema>;
export type ManualFaqKnowledgeContent = Static<
  typeof ManualFaqKnowledgeContentSchema
>;
export type KnowledgeSubmissionContent = Static<
  typeof KnowledgeSubmissionContentSchema
>;
export type SubmitKnowledgeSourceRequest = Static<
  typeof SubmitKnowledgeSourceRequestSchema
>;
export type SubmitKnowledgeVersionRequest = Static<
  typeof SubmitKnowledgeVersionRequestSchema
>;
export type KnowledgeIngestionState = Static<
  typeof KnowledgeIngestionStateSchema
>;
export type KnowledgeIngestionStatus = Static<
  typeof KnowledgeIngestionStatusSchema
>;
export type SubmitKnowledgeIngestionResponse = Static<
  typeof SubmitKnowledgeIngestionResponseSchema
>;
