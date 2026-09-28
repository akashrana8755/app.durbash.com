import { Value } from "@sinclair/typebox/value";
import type { LoanStructuredDocumentData } from "../loan-documents/contracts.js";
import {
  documentFieldComparisonValue,
  LoanStructuredDocumentDataSchema,
} from "../loan-documents/structured-facts.js";

export const DOCUMENT_FACTS_CONTEXT_BYTES = 4_096;
const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;

/** Compare all scoped observations before the prompt budget removes any field.
 * Review flags are projections only; persisted extraction results stay intact. */
export function markDocumentFactConflicts(
  values: readonly unknown[],
): readonly (LoanStructuredDocumentData | undefined)[] {
  const documents = values.map((value) =>
    Value.Check(LoanStructuredDocumentDataSchema, value) ? value : undefined,
  );
  const observed = new Map<string, Set<string>>();
  const key = (
    type: string,
    field: LoanStructuredDocumentData["sections"][number]["fields"][number],
  ) => JSON.stringify([type, field.name, field.period, field.currency]);
  for (const document of documents)
    for (const section of document?.sections ?? [])
      for (const field of section.fields) {
        const fieldKey = key(section.documentType, field);
        const seen = observed.get(fieldKey) ?? new Set<string>();
        seen.add(documentFieldComparisonValue(field));
        observed.set(fieldKey, seen);
      }
  const conflictWarning = (warnings: readonly string[]) =>
    warnings.includes("CONFLICTING_DOCUMENT_VALUES") || warnings.length >= 10
      ? warnings
      : [...warnings, "CONFLICTING_DOCUMENT_VALUES"];
  return documents.map((document) => {
    if (!document) return undefined;
    let conflict = false;
    const sections = document.sections.map((section) => {
      let sectionConflict = false;
      const fields = section.fields.map((field) => {
        if ((observed.get(key(section.documentType, field))?.size ?? 0) < 2)
          return field;
        sectionConflict = true;
        conflict = true;
        return { ...field, status: "CONFLICT" as const };
      });
      return sectionConflict
        ? {
            ...section,
            status: "NEEDS_REVIEW" as const,
            fields,
            warnings: conflictWarning(section.warnings),
          }
        : section;
    });
    return conflict
      ? {
          ...document,
          status: "NEEDS_REVIEW" as const,
          sections,
          warnings: conflictWarning(document.warnings),
        }
      : document;
  });
}

/** Persistence has checked these observations against the full private pages.
 * The ordinary prompt keeps bounded complete fields; private OCR stays out. */
export function compactDocumentFacts(
  value: unknown,
  limit: number,
): {
  data?: LoanStructuredDocumentData;
  bytes: number;
  omitted: boolean;
  documentTypes: string[];
  hasUsableFields: boolean;
} {
  if (!Value.Check(LoanStructuredDocumentDataSchema, value))
    return {
      bytes: 0,
      omitted: value !== undefined,
      documentTypes: [],
      hasUsableFields: false,
    };
  const documentTypes = [
    ...new Set(value.sections.map((section) => section.documentType)),
  ];
  const data: LoanStructuredDocumentData = {
    schemaVersion: value.schemaVersion,
    status: value.status,
    sections: [],
    warnings: value.warnings,
  };
  const sections: LoanStructuredDocumentData["sections"][number][] = [];
  let omitted = false;
  for (const section of value.sections) {
    const fields: LoanStructuredDocumentData["sections"][number]["fields"][number][] =
      [];
    const compact = { ...section, classificationEvidence: [], fields };
    if (bytes({ ...data, sections: [...sections, compact] }) > limit) {
      omitted = true;
      continue;
    }
    sections.push(compact);
    for (const field of section.fields) {
      // Even a masked value retains private raw account text in its evidence.
      if (field.name === "accountNumberMasked") {
        omitted = true;
        continue;
      }
      fields.push(field);
      if (bytes({ ...data, sections }) > limit) {
        fields.pop();
        omitted = true;
      }
    }
  }
  if (!sections.length)
    return { bytes: 0, omitted: true, documentTypes, hasUsableFields: false };
  const projected = { ...data, sections };
  return {
    data: projected,
    bytes: bytes(projected),
    omitted,
    documentTypes,
    hasUsableFields:
      value.status === "CLASSIFIED" &&
      sections.some(
        (section) =>
          section.status === "CLASSIFIED" &&
          section.fields.some((field) => field.status === "EXTRACTED"),
      ),
  };
}
