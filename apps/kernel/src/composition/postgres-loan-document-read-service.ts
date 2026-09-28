import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import { applicationFailure, type TenantScope } from "@durbash/shared";
import type { LoanContextPackage } from "../loan-context/types.js";
import type {
  LoanDocumentExtractionResult,
  LoanStructuredDocumentField,
  LoanDocumentType,
} from "../loan-documents/contracts.js";
import {
  validateStoredLoanDocumentData,
  documentFieldComparisonValue,
} from "../loan-documents/structured-facts.js";
import type {
  LoanCustomerDocumentRead,
  LoanToolAction,
} from "../loan-tools/contracts.js";

export type CustomerDocumentReadAction = Extract<
  LoanToolAction,
  { tool: LoanCustomerDocumentRead["tool"] }
>;
export interface CustomerDocumentReadSource {
  readonly attachmentId: string;
  readonly sourceSha256: string;
  readonly documentType: string | null;
  readonly result: LoanDocumentExtractionResult | null;
  readonly extractionStatus: "EXTRACTED" | "NEEDS_REVIEW";
  readonly legacyText: string | null;
}
export const CUSTOMER_DOCUMENT_READ_MAX_BYTES = 4096;
const size = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value), "utf8");

/** All selectors except the optional document ID come from the saved admission.
 * Executor checks actor permissions, binding, source fingerprint and lease first. */
export async function readLoanDocumentInScope(
  scope: TenantScope,
  context: LoanContextPackage,
  action: CustomerDocumentReadAction,
): Promise<LoanCustomerDocumentRead> {
  if (scope.workspaceId !== context.identity.workspaceId)
    throw applicationFailure({
      code: "LOAN_TOOL_CONTEXT_INVALID",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "Invalid document read scope",
    });
  const identity = context.identity;
  const rows = await sql<{
    attachment_id: string;
    sha256: string;
    document_type: string | null;
    result: LoanDocumentExtractionResult | null;
    extracted_text: string | null;
    extraction_status: "EXTRACTED" | "NEEDS_REVIEW";
  }>`SELECT a.attachment_id,a.sha256,a.document_type,j.result, COALESCE(j.status,'EXTRACTED') AS extraction_status,
    CASE WHEN a.extraction_status='SUCCEEDED' THEN a.extracted_text ELSE NULL END AS extracted_text
    FROM loan.lead_attachments a
    JOIN loan.messages m ON m.workspace_id=a.workspace_id AND m.id=a.inbound_message_id
    LEFT JOIN LATERAL (SELECT x.result,x.status FROM loan.document_extraction_jobs x
      WHERE x.workspace_id=a.workspace_id AND x.attachment_id=a.attachment_id
        AND x.source_sha256=a.sha256 AND x.contact_id=a.contact_id
        AND x.campaign_id=a.campaign_id AND x.lead_id=a.lead_id
        AND x.inbound_message_id=a.inbound_message_id
      ORDER BY x.updated_at DESC,x.created_at DESC,x.job_id DESC LIMIT 1) j ON true
    WHERE a.workspace_id=${scope.workspaceId}::uuid AND a.contact_id=${identity.contactId}
      AND a.lead_id=${identity.leadId} AND a.campaign_id=${identity.campaignId}
      AND a.status='READY' AND a.sha256 IS NOT NULL
      AND m.position<=${identity.admittedThroughPosition}::bigint
      AND (j.status IN ('EXTRACTED','NEEDS_REVIEW') OR (j.status IS NULL AND a.extraction_status='SUCCEEDED'))
    ORDER BY m.position DESC,a.attachment_id LIMIT 101`.execute(
    tenantDatabase(scope),
  );
  if (rows.rows.length > 100)
    throw applicationFailure({
      code: "LOAN_TOOL_CONTEXT_INVALID",
      category: "VALIDATION",
      retryable: false,
      safeMessage: "Document read scope exceeds the supported limit",
    });
  const allowed = new Set(context.trace.attachmentEvidenceIds ?? []);
  return projectCustomerDocumentRead(
    action,
    rows.rows
      .filter((row) => allowed.has(row.attachment_id))
      .map((row) => ({
        attachmentId: row.attachment_id,
        sourceSha256: row.sha256,
        documentType: row.document_type,
        result: row.result,
        legacyText: row.extracted_text,
        extractionStatus: row.extraction_status,
      })),
  );
}

/** Deterministic DB projection: fields are exact persisted observations; text
 * search returns source substrings, never synthesized answers or embeddings. */
export function projectCustomerDocumentRead(
  action: CustomerDocumentReadAction,
  sources: readonly CustomerDocumentReadSource[],
): LoanCustomerDocumentRead {
  const documents: LoanCustomerDocumentRead["documents"][number][] = [];
  const eligible = sources.map((source) => ({
    source,
    data: validateStoredLoanDocumentData(
      source.result?.documentData,
      source.result?.pages ?? [],
    ),
  }));
  const fieldKey = (
    kind: LoanDocumentType,
    field: LoanStructuredDocumentField,
  ) => JSON.stringify([kind, field.name, field.period, field.currency]);
  const values = new Map<string, Set<string>>();
  for (const { data } of eligible)
    for (const section of data?.sections ?? [])
      for (const field of section.fields) {
        const key = fieldKey(section.documentType, field);
        const seen = values.get(key) ?? new Set<string>();
        seen.add(documentFieldComparisonValue(field));
        values.set(key, seen);
      }
  let truncated = false;
  for (const { source, data } of eligible) {
    if (
      action.arguments.attachmentId !== null &&
      action.arguments.attachmentId !== source.attachmentId
    )
      continue;
    const common = {
      attachmentId: source.attachmentId,
      sourceSha256: source.sourceSha256,
      documentType: source.documentType,
      verificationStatus: "UNVERIFIED" as const,
      extractionStatus:
        data?.status === "NEEDS_REVIEW" ||
        data?.sections.some(
          (section) =>
            section.status === "NEEDS_REVIEW" ||
            section.fields.some(
              (field) =>
                field.status !== "EXTRACTED" ||
                (values.get(fieldKey(section.documentType, field))?.size ?? 0) >
                  1,
            ),
        )
          ? ("NEEDS_REVIEW" as const)
          : source.extractionStatus,
    };
    let document: LoanCustomerDocumentRead["documents"][number];
    if (action.tool === "get_customer_document_fields") {
      if (!data) continue;
      const sections = data.sections
        .filter(
          (section) =>
            action.arguments.documentType === null ||
            section.documentType === action.arguments.documentType,
        )
        .map((section) => ({
          ...section,
          status: section.fields.some(
            (field) =>
              field.status !== "EXTRACTED" ||
              (values.get(fieldKey(section.documentType, field))?.size ?? 0) >
                1,
          )
            ? ("NEEDS_REVIEW" as const)
            : section.status,
          // Type is already stored; classification prose is not needed to answer field questions.
          classificationEvidence: [],
          fields: section.fields
            .filter(
              (field) =>
                field.name !== "accountNumberMasked" &&
                (action.arguments.fieldKeys.length === 0 ||
                  action.arguments.fieldKeys.includes(field.name)),
            )
            .map((field) =>
              (values.get(fieldKey(section.documentType, field))?.size ?? 0) > 1
                ? { ...field, status: "CONFLICT" as const }
                : field,
            ),
        }));
      if (!sections.length) continue;
      document = {
        ...common,
        extractionStatus:
          data.status === "NEEDS_REVIEW" ||
          sections.some((section) => section.status === "NEEDS_REVIEW")
            ? "NEEDS_REVIEW"
            : common.extractionStatus,
        sections,
      };
    } else {
      const pages = source.result?.pages.length
        ? source.result.pages
        : source.legacyText
          ? [{ pageNumber: 1, text: source.legacyText }]
          : [];
      const snippets = searchDocumentPages(pages, action.arguments.query);
      if (!snippets.length) continue;
      document = { ...common, snippets: snippets.slice(0, 3) };
      if (snippets.length > 3) truncated = true;
    }
    if (documents.length >= 3) {
      truncated = true;
      continue;
    }
    // Remove complete fields/sections/snippets only and disclose truncation.
    // No selected source value or its supporting evidence is silently shortened.
    while (
      size({
        actionId: action.id,
        tool: action.tool,
        status: "FOUND",
        truncated: true,
        documents: [...documents, document],
      }) > CUSTOMER_DOCUMENT_READ_MAX_BYTES
    ) {
      truncated = true;
      if (document.sections?.length) {
        const sections = [...document.sections];
        const last = sections.at(-1)!;
        if (last.fields.length > 1)
          sections[sections.length - 1] = {
            ...last,
            fields: last.fields.slice(0, -1),
          };
        else sections.pop();
        document = { ...document, sections };
      } else if (document.snippets?.length)
        document = { ...document, snippets: document.snippets.slice(0, -1) };
      else break;
    }
    if (!document.sections?.length && !document.snippets?.length) {
      truncated = true;
      continue;
    }
    documents.push(document);
  }
  return {
    actionId: action.id,
    tool: action.tool,
    status: documents.length ? "FOUND" : "EMPTY",
    truncated,
    documents,
  };
}

export function searchDocumentPages(
  pages: readonly { readonly pageNumber: number; readonly text: string }[],
  query: string,
): { pageNumber: number; excerpt: string }[] {
  const stop = new Set([
    "the",
    "a",
    "an",
    "of",
    "my",
    "what",
    "is",
    "in",
    "on",
    "and",
    "for",
    "to",
    "me",
    "please",
  ]);
  const terms = [
    ...new Set(query.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []),
  ].filter((term) => !stop.has(term));
  if (!terms.length) return [];
  return pages
    .flatMap((page) => {
      const lower = page.text.toLocaleLowerCase();
      // Rank bounded windows instead of anchoring to a generic heading word.
      // Every returned character remains an exact substring of the saved page.
      const starts = new Set<number>();
      for (const term of terms.slice(0, 32)) {
        let position = lower.indexOf(term),
          occurrences = 0;
        while (position >= 0 && occurrences++ < 8) {
          starts.add(Math.max(0, position - 160));
          position = lower.indexOf(term, position + term.length);
        }
      }
      const windows = [...starts]
        .map((start) => {
          const excerpt = page.text.slice(start, start + 640);
          const normalized = excerpt.toLocaleLowerCase();
          return {
            pageNumber: page.pageNumber,
            excerpt,
            start,
            score: terms.filter((term) => normalized.includes(term)).length,
          };
        })
        .sort((a, b) => b.score - a.score || a.start - b.start);
      const chosen: typeof windows = [];
      for (const window of windows) {
        if (chosen.some((other) => Math.abs(other.start - window.start) < 480))
          continue;
        chosen.push(window);
        if (chosen.length === 3) break;
      }
      return chosen;
    })
    .sort((a, b) => b.score - a.score || a.pageNumber - b.pageNumber)
    .map(({ pageNumber, excerpt }) => ({ pageNumber, excerpt }));
}
