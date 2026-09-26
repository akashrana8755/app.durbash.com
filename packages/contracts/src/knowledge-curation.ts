import { Type, type Static } from "@sinclair/typebox";

import { IsoTimestampSchema, UuidSchema } from "./common.js";
import { KnowledgeSubmissionContentSchema } from "./knowledge.js";

const closed = { additionalProperties: false } as const;
const loanProduct = Type.String({ maxLength: 100 });
const lender = Type.String({ maxLength: 200 });
const language = Type.String({ minLength: 1, maxLength: 50 });
export const KnowledgeCollectionInputSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 128, pattern: "\\S" }),
    description: Type.String({ maxLength: 2000 }),
  },
  closed,
);
export const KnowledgeDocumentMetadataSchema = Type.Object(
  {
    loanProduct,
    lender,
    language,
    effectiveFrom: Type.Union([IsoTimestampSchema, Type.Null()]),
    effectiveUntil: Type.Union([IsoTimestampSchema, Type.Null()]),
  },
  closed,
);
export const CuratedKnowledgeUploadSchema = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 256, pattern: "\\S" }),
    metadata: KnowledgeDocumentMetadataSchema,
    content: KnowledgeSubmissionContentSchema,
  },
  closed,
);
export const CuratedKnowledgeQaUpdateSchema = Type.Object(
  {
    question: Type.String({ minLength: 1, maxLength: 1000, pattern: "\\S" }),
    answer: Type.String({ minLength: 1, maxLength: 4000, pattern: "\\S" }),
    status: Type.Union([
      Type.Literal("DRAFT"),
      Type.Literal("APPROVED"),
      Type.Literal("REJECTED"),
    ]),
    expectedRevision: Type.Integer({ minimum: 1 }),
  },
  closed,
);
export const CuratedKnowledgeTestSchema = Type.Object(
  {
    query: Type.String({ minLength: 1, maxLength: 512, pattern: "\\S" }),
    loanProduct: Type.Optional(loanProduct),
    lender: Type.Optional(lender),
    language: Type.Optional(language),
  },
  closed,
);
export const CuratedAgentCollectionsSchema = Type.Object(
  {
    collectionIds: Type.Array(UuidSchema, { maxItems: 100, uniqueItems: true }),
  },
  closed,
);

export type KnowledgeCollectionInput = Static<
  typeof KnowledgeCollectionInputSchema
>;
export type CuratedKnowledgeUpload = Static<
  typeof CuratedKnowledgeUploadSchema
>;
export type CuratedKnowledgeQaUpdate = Static<
  typeof CuratedKnowledgeQaUpdateSchema
>;
export type CuratedKnowledgeTest = Static<typeof CuratedKnowledgeTestSchema>;
export type CuratedAgentCollections = Static<
  typeof CuratedAgentCollectionsSchema
>;
