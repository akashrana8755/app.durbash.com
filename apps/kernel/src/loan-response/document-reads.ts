import { applicationFailure } from "@durbash/shared";
import { Value } from "@sinclair/typebox/value";
import { Type } from "@sinclair/typebox";
import type { LoanContextPackage } from "../loan-context/types.js";
import { LoanStructuredDocumentDataSchema } from "../loan-documents/structured-facts.js";
import {
  isCustomerDocumentRead,
  type LoanCustomerDocumentRead,
  type LoanTurnOutput,
} from "../loan-tools/contracts.js";
import type { LoanToolExecutionResult } from "./contracts.js";

const sectionSchema =
  LoanStructuredDocumentDataSchema.properties.sections.items;
const readSchema = Type.Object(
  {
    actionId: Type.String({ minLength: 1, maxLength: 64 }),
    tool: Type.Union([
      Type.Literal("get_customer_document_fields"),
      Type.Literal("search_customer_documents"),
    ]),
    status: Type.Union([Type.Literal("FOUND"), Type.Literal("EMPTY")]),
    truncated: Type.Boolean(),
    documents: Type.Array(
      Type.Object(
        {
          attachmentId: Type.String({ minLength: 1, maxLength: 128 }),
          sourceSha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
          documentType: Type.Union([
            Type.String({ maxLength: 100 }),
            Type.Null(),
          ]),
          verificationStatus: Type.Literal("UNVERIFIED"),
          extractionStatus: Type.Union([
            Type.Literal("EXTRACTED"),
            Type.Literal("NEEDS_REVIEW"),
          ]),
          sections: Type.Optional(
            Type.Array(sectionSchema, { minItems: 1, maxItems: 20 }),
          ),
          snippets: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  pageNumber: Type.Integer({ minimum: 1 }),
                  excerpt: Type.String({ minLength: 1, maxLength: 640 }),
                },
                { additionalProperties: false },
              ),
              { minItems: 1, maxItems: 3 },
            ),
          ),
        },
        { additionalProperties: false },
      ),
      { maxItems: 3 },
    ),
  },
  { additionalProperties: false },
);

/** Results are server-persisted, but still checked before use as model evidence.
 * Customer document prose remains untrusted even after this structural check. */
export function validatedCustomerDocumentReads(
  context: LoanContextPackage,
  output: LoanTurnOutput,
  effects: LoanToolExecutionResult,
): readonly LoanCustomerDocumentRead[] {
  const fail = (): never => {
    throw applicationFailure({
      code: "LOAN_RESPONSE_MODEL_INVALID_CONTINUATION",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "Invalid document lookup continuation",
    });
  };
  if (
    !Array.isArray(output?.proposedActions) ||
    !Array.isArray(effects?.results)
  )
    fail();
  if (
    output.proposedActions.some(
      (action) => action === null || typeof action !== "object",
    )
  )
    fail();
  const actions = output.proposedActions.filter(
    (action) =>
      isCustomerDocumentRead(action.tool) &&
      effects.results.some(
        (result) =>
          result?.actionId === action.id &&
          result.tool === action.tool &&
          result.status === "APPLIED",
      ),
  );
  const reads = effects.documentReads ?? [];
  if (!isArray(reads) || reads.length !== actions.length) fail();
  for (const read of reads) if (!Value.Check(readSchema, read)) fail();
  if (new Set(reads.map((read) => read.actionId)).size !== reads.length) fail();
  const allowed = new Set(context.trace.attachmentEvidenceIds ?? []);
  for (const read of reads) {
    if (
      !Value.Check(readSchema, read) ||
      Buffer.byteLength(JSON.stringify(read), "utf8") > 4096
    )
      fail();
    if (
      !actions.some(
        (action) => action.id === read.actionId && action.tool === read.tool,
      )
    )
      fail();
    if (
      (read.status === "EMPTY") !== (read.documents.length === 0) ||
      new Set(
        read.documents.map(
          (document: LoanCustomerDocumentRead["documents"][number]) =>
            document.attachmentId,
        ),
      ).size !== read.documents.length
    )
      fail();
    for (const document of read.documents) {
      if (!allowed.has(document.attachmentId)) fail();
      if (
        read.tool === "get_customer_document_fields"
          ? !document.sections || document.snippets !== undefined
          : !document.snippets || document.sections !== undefined
      )
        fail();
    }
  }
  return reads;
}
export function documentReadEvidenceIds(
  reads: readonly LoanCustomerDocumentRead[],
): string[] {
  return [
    ...new Set(
      reads.flatMap((read) =>
        read.documents
          .filter((document) => {
            if (document.extractionStatus !== "EXTRACTED") return false;
            if (document.snippets?.length) return true;
            const sections = document.sections ?? [];
            return (
              sections.every(
                (section) =>
                  section.status === "CLASSIFIED" &&
                  section.fields.every((field) => field.status === "EXTRACTED"),
              ) && sections.some((section) => section.fields.length > 0)
            );
          })
          .map((document) => document.attachmentId),
      ),
    ),
  ];
}

function isArray(value: unknown): boolean {
  return Array.isArray(value);
}
