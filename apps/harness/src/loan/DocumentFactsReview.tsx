import { Badge } from "./ui";
import type {
  DocumentEvidence,
  DocumentFact,
  ExtractedDocumentData,
  ExtractedDocumentType,
} from "./lead-attachments-api";

const documentLabels: Record<ExtractedDocumentType, string> = {
  salary_slip: "Salary slip",
  bank_statement: "Bank statement",
  identity_document: "Identity document",
  property_document: "Property document",
  other: "Other / unrecognized document",
};
const factStatus: Record<DocumentFact["status"], string> = {
  EXTRACTED: "Extracted",
  AMBIGUOUS: "Ambiguous · needs review",
  CONFLICT: "Conflicting values · needs review",
};
function fieldLabel(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
function Sources({ evidence }: { evidence: DocumentEvidence[] }) {
  return evidence.length ? (
    <ul className="la-fact-sources">
      {evidence.map((source, index) => (
        <li key={`${source.pageNumber}-${index}`}>
          <span className="la-muted">Page {source.pageNumber}</span>
          <blockquote>{source.excerpt}</blockquote>
        </li>
      ))}
    </ul>
  ) : (
    <span className="la-muted">
      No supporting excerpt · review the original
    </span>
  );
}

/** Values are document observations, never CRM assertions or verified facts. */
export function DocumentFactsReview({ data }: { data: ExtractedDocumentData }) {
  return (
    <div className="la-document-data">
      <div className="la-badges">
        <Badge tone="neutral">Unverified observations</Badge>
        {data.status === "NEEDS_REVIEW" && (
          <Badge tone="orange">Needs review</Badge>
        )}
      </div>
      <p className="la-muted">
        Document type and values are extracted from the file. They do not verify
        its authenticity or change CRM details automatically.
      </p>
      {data.warnings.length > 0 && (
        <div className="la-warnings">
          <strong>Document review notes</strong>
          <ul>
            {data.warnings.map((warning, index) => (
              <li key={index}>{warning}</li>
            ))}
          </ul>
        </div>
      )}
      {data.sections.map((section) => (
        <section className="la-document-section" key={section.id}>
          <div className="la-badges">
            <h3>{documentLabels[section.documentType]}</h3>
            {section.status === "NEEDS_REVIEW" && (
              <Badge tone="orange">Section needs review</Badge>
            )}
          </div>
          <p className="la-muted">
            {section.pageNumbers.length === 1 ? "Page" : "Pages"}{" "}
            {section.pageNumbers.join(", ")}
          </p>
          {section.classificationEvidence.length > 0 && (
            <details className="la-type-evidence">
              <summary>Document type evidence</summary>
              <Sources evidence={section.classificationEvidence} />
            </details>
          )}
          {section.fields.length > 0 ? (
            <div className="la-table-scroll">
              <table className="la-fields la-document-facts">
                <caption>
                  Extracted information · {documentLabels[section.documentType]}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Field</th>
                    <th scope="col">Value and period</th>
                    <th scope="col">Status</th>
                    <th scope="col">Source evidence</th>
                  </tr>
                </thead>
                <tbody>
                  {section.fields.map((field, index) => (
                    <tr key={`${field.name}-${index}`}>
                      <th scope="row">{fieldLabel(field.name)}</th>
                      <td>
                        <span>
                          {field.currency ? `${field.currency} ` : ""}
                          {field.value}
                        </span>
                        {field.period && <small>Period: {field.period}</small>}
                        {field.rawValue !== field.value && (
                          <small>As written: {field.rawValue}</small>
                        )}
                      </td>
                      <td>
                        <Badge
                          tone={
                            field.status === "EXTRACTED" ? "neutral" : "orange"
                          }
                        >
                          {factStatus[field.status]}
                        </Badge>
                      </td>
                      <td>
                        <Sources evidence={field.evidence} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p>
              No structured values could be extracted. Review the original
              document.
            </p>
          )}
          {section.missingFields.length > 0 && (
            <p className="la-missing-fields">
              <strong>Not found in this section:</strong>{" "}
              {section.missingFields.map(fieldLabel).join(", ")}. These values
              remain unknown.
            </p>
          )}
          {section.warnings.length > 0 && (
            <div className="la-warnings">
              <strong>Section review notes</strong>
              <ul>
                {section.warnings.map((warning, index) => (
                  <li key={index}>{warning}</li>
                ))}
              </ul>
            </div>
          )}
        </section>
      ))}
    </div>
  );
}
