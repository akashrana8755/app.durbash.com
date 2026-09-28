import { describe, expect, it } from "vitest";
import {
  deriveLoanDocumentData,
  documentFieldComparisonValue,
} from "../loan-documents/structured-facts.js";
import {
  compactDocumentFacts,
  DOCUMENT_FACTS_CONTEXT_BYTES,
  markDocumentFactConflicts,
} from "./document-facts.js";

const jsonBytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;

function salaryData(
  options: {
    ambiguous?: boolean;
    review?: boolean;
    longName?: boolean;
    conflict?: boolean;
    grossSalary?: string;
    currency?: string;
    period?: string;
  } = {},
) {
  const grossSalary = options.grossSalary ?? "INR 1,20,000.50";
  const period = options.period ?? "2026-09";
  const grossExcerpt = `Gross salary: ${grossSalary} · Pay period: ${period}`;
  const classification = `Salary slip\n${grossExcerpt}`;
  const conflictExcerpt = "Gross salary: INR 1,30,000.50 · Pay period: 2026-09";
  const employeeName = "न".repeat(400);
  const employeeExcerpt = `Employee name: ${employeeName}`;
  const pages = [
    {
      pageNumber: 2,
      text: `${classification}\n${employeeExcerpt}\n${conflictExcerpt}\nFULL PRIVATE TEXT IS STORED SEPARATELY`,
      confidence: null,
    },
  ];
  return deriveLoanDocumentData(
    {
      sections: [
        {
          documentType: "salary_slip",
          status: options.review ? "NEEDS_REVIEW" : "CLASSIFIED",
          pageNumbers: [2],
          classificationEvidence: [{ pageNumber: 2, excerpt: classification }],
          fields: [
            ...(options.longName
              ? [
                  {
                    name: "employeeName",
                    rawValue: employeeName,
                    currency: null,
                    period: null,
                    ambiguous: false,
                    evidence: [{ pageNumber: 2, excerpt: employeeExcerpt }],
                  },
                ]
              : []),
            {
              name: "grossSalary",
              rawValue: grossSalary,
              currency: options.currency ?? "INR",
              period,
              ambiguous: options.ambiguous ?? false,
              evidence: [{ pageNumber: 2, excerpt: grossExcerpt }],
            },
            ...(options.conflict
              ? [
                  {
                    name: "grossSalary",
                    rawValue: "INR 1,30,000.50",
                    currency: "INR",
                    period: "2026-09",
                    ambiguous: false,
                    evidence: [{ pageNumber: 2, excerpt: conflictExcerpt }],
                  },
                ]
              : []),
          ],
        },
      ],
    },
    pages,
  );
}

describe("compact customer document facts for ordinary conversation context", () => {
  it.each([
    ["120000", "120000.00"],
    ["120000.5", "120000.50"],
    ["-0", "0.00"],
    ["0001.00", "1"],
    ["9007199254740993123456", "9007199254740993123456.00"],
  ])(
    "compares decimal amounts exactly without rounding: %s and %s",
    (left, right) => {
      expect(
        documentFieldComparisonValue({ valueType: "amount", value: left }),
      ).toBe(
        documentFieldComparisonValue({ valueType: "amount", value: right }),
      );
    },
  );

  it("does not collapse different precise amounts or alter text and ambiguous amount values", () => {
    expect(
      documentFieldComparisonValue({
        valueType: "amount",
        value: "9007199254740993123456.01",
      }),
    ).not.toBe(
      documentFieldComparisonValue({
        valueType: "amount",
        value: "9007199254740993123456.02",
      }),
    );
    expect(
      documentFieldComparisonValue({ valueType: "text", value: "0001.00" }),
    ).toBe("0001.00");
    expect(
      documentFieldComparisonValue({ valueType: "date", value: "2026-09-01" }),
    ).toBe("2026-09-01");
    expect(
      documentFieldComparisonValue({
        valueType: "amount",
        value: "about INR 1000",
      }),
    ).toBe("about INR 1000");
  });

  it("keeps equivalent monetary formatting as extracted observations without modifying stored values", () => {
    const documents = [
      salaryData({ grossSalary: "INR 120000" }),
      salaryData({ grossSalary: "INR 1,20,000.00" }),
    ];
    const reviewed = markDocumentFactConflicts(documents);
    expect(reviewed.map((document) => document?.status)).toEqual([
      "CLASSIFIED",
      "CLASSIFIED",
    ]);
    expect(
      reviewed.map((document) => document?.sections[0]?.fields[0]?.value),
    ).toEqual(["120000", "120000.00"]);
    expect(
      reviewed.every(
        (document) =>
          compactDocumentFacts(document, DOCUMENT_FACTS_CONTEXT_BYTES)
            .hasUsableFields,
      ),
    ).toBe(true);
  });

  it("marks conflicting same-period observations across documents without changing saved extractions", () => {
    const sources = [
      salaryData(),
      salaryData({ grossSalary: "INR 1,30,000.50" }),
    ];
    const original = JSON.stringify(sources);
    const reviewed = markDocumentFactConflicts(sources);
    for (const document of reviewed) {
      expect(document?.status).toBe("NEEDS_REVIEW");
      expect(document?.sections[0]?.status).toBe("NEEDS_REVIEW");
      expect(document?.sections[0]?.fields[0]?.status).toBe("CONFLICT");
      expect(document?.warnings).toContain("CONFLICTING_DOCUMENT_VALUES");
      expect(
        compactDocumentFacts(document, DOCUMENT_FACTS_CONTEXT_BYTES)
          .hasUsableFields,
      ).toBe(false);
    }
    expect(JSON.stringify(sources)).toBe(original);
    expect(reviewed[0]?.sections[0]?.fields[0]?.evidence).toEqual(
      sources[0]!.sections[0]!.fields[0]!.evidence,
    );
  });

  it("keeps equal observations and separately stated periods or currencies distinct", () => {
    for (const other of [
      salaryData(),
      salaryData({ grossSalary: "INR 1,30,000.50", period: "2026-08" }),
      salaryData({ grossSalary: "USD 1200.50", currency: "USD" }),
    ]) {
      const reviewed = markDocumentFactConflicts([salaryData(), other]);
      expect(
        reviewed.every((document) => document?.status === "CLASSIFIED"),
      ).toBe(true);
      expect(
        reviewed.every(
          (document) =>
            compactDocumentFacts(document, DOCUMENT_FACTS_CONTEXT_BYTES)
              .hasUsableFields,
        ),
      ).toBe(true);
    }
  });

  it("does not restore CRM eligibility when the conflicting field is omitted for the context budget", () => {
    const [reviewed] = markDocumentFactConflicts([
      salaryData({ longName: true }),
      salaryData({ grossSalary: "INR 1,30,000.50" }),
    ]);
    const section = reviewed!.sections[0]!;
    const safeFieldOnly = {
      ...reviewed,
      sections: [
        { ...section, classificationEvidence: [], fields: [section.fields[0]] },
      ],
    };
    const limit = jsonBytes(safeFieldOnly);
    const compact = compactDocumentFacts(reviewed, limit);
    expect(compact.omitted).toBe(true);
    expect(
      compact.data?.sections[0]?.fields.map((field) => field.name),
    ).toEqual(["employeeName"]);
    expect(compact.data?.sections[0]?.fields[0]?.status).toBe("EXTRACTED");
    expect(compact.data?.status).toBe("NEEDS_REVIEW");
    expect(compact.hasUsableFields).toBe(false);
  });

  it("ignores invalid or historical data when comparing typed observations", () => {
    const source = salaryData();
    expect(
      markDocumentFactConflicts([
        undefined,
        { schemaVersion: "unknown" },
        source,
      ]),
    ).toEqual([undefined, undefined, source]);
  });

  it("retains complete typed observations and source pages without classification text or invented verification", () => {
    const data = salaryData();
    const original = JSON.stringify(data);
    const projected = compactDocumentFacts(data, DOCUMENT_FACTS_CONTEXT_BYTES);
    expect(projected.omitted).toBe(false);
    expect(projected.documentTypes).toEqual(["salary_slip"]);
    expect(projected.hasUsableFields).toBe(true);
    expect(projected.data?.sections[0]?.fields).toEqual(
      data.sections[0]!.fields,
    );
    expect(projected.data?.sections[0]?.fields[0]).toMatchObject({
      name: "grossSalary",
      value: "120000.50",
      currency: "INR",
      period: "2026-09",
      confidence: null,
      evidence: [
        {
          pageNumber: 2,
          excerpt: "Gross salary: INR 1,20,000.50 · Pay period: 2026-09",
        },
      ],
    });
    expect(projected.data?.sections[0]?.classificationEvidence).toEqual([]);
    expect(projected.bytes).toBe(jsonBytes(projected.data));
    expect(JSON.stringify(projected.data)).not.toContain(
      "FULL PRIVATE TEXT IS STORED SEPARATELY",
    );
    expect(JSON.stringify(projected.data)).not.toContain('"verified":true');
    expect(JSON.stringify(data)).toBe(original);
  });

  it("uses UTF-8 bytes and skips a complete oversized field while preserving a later smaller field", () => {
    const data = salaryData({ longName: true });
    const projected = compactDocumentFacts(data, 1000);
    expect(projected.omitted).toBe(true);
    expect(projected.bytes).toBeLessThanOrEqual(1000);
    expect(projected.bytes).toBe(jsonBytes(projected.data));
    expect(projected.data?.sections[0]?.fields).toEqual([
      data.sections[0]!.fields[1],
    ]);
    expect(projected.hasUsableFields).toBe(true);
    expect(JSON.stringify(projected.data)).not.toContain("न");
    expect(data.sections[0]!.fields).toHaveLength(2);
  });

  it("retains document types and omission status when the remaining budget cannot fit section metadata", () => {
    const projected = compactDocumentFacts(salaryData(), 1);
    expect(projected).toEqual({
      bytes: 0,
      omitted: true,
      documentTypes: ["salary_slip"],
      hasUsableFields: false,
    });
  });

  it.each([{ ambiguous: true }, { review: true }, { conflict: true }])(
    "keeps review evidence visible without treating it as usable CRM evidence: %j",
    (options) => {
      const data = salaryData(options);
      const projected = compactDocumentFacts(
        data,
        DOCUMENT_FACTS_CONTEXT_BYTES,
      );
      expect(projected.data?.status).toBe("NEEDS_REVIEW");
      expect(projected.data?.sections[0]?.fields).toEqual(
        data.sections[0]!.fields,
      );
      expect(projected.hasUsableFields).toBe(false);
    },
  );

  it("omits masked account fields completely because their raw value and evidence retain the full account number", () => {
    const account = "123456789012";
    const accountExcerpt = `Account number: ${account}`;
    const classification = "Bank statement\nAccount holder: Rahul Test";
    const holderExcerpt = "Account holder: Rahul Test";
    const data = deriveLoanDocumentData(
      {
        sections: [
          {
            documentType: "bank_statement",
            status: "CLASSIFIED",
            pageNumbers: [1],
            classificationEvidence: [
              {
                pageNumber: 1,
                excerpt: `${classification}\n${accountExcerpt}`,
              },
            ],
            fields: [
              {
                name: "accountNumberMasked",
                rawValue: account,
                currency: null,
                period: null,
                ambiguous: false,
                evidence: [{ pageNumber: 1, excerpt: accountExcerpt }],
              },
              {
                name: "accountHolder",
                rawValue: "Rahul Test",
                currency: null,
                period: null,
                ambiguous: false,
                evidence: [{ pageNumber: 1, excerpt: holderExcerpt }],
              },
            ],
          },
        ],
      },
      [
        {
          pageNumber: 1,
          text: `${classification}\n${accountExcerpt}`,
          confidence: null,
        },
      ],
    );
    expect(data.sections[0]!.fields[0]!.value).toBe("****9012");
    const projected = compactDocumentFacts(data, DOCUMENT_FACTS_CONTEXT_BYTES);
    expect(projected.omitted).toBe(true);
    expect(projected.documentTypes).toEqual(["bank_statement"]);
    expect(projected.data?.sections[0]?.fields).toEqual([
      data.sections[0]!.fields[1],
    ]);
    const prompt = JSON.stringify(projected.data);
    expect(prompt).not.toContain(account);
    expect(prompt).not.toContain("****9012");
    expect(prompt).not.toContain("accountNumberMasked");
    expect(prompt).toContain("Rahul Test");
  });

  it.each([
    null,
    { schemaVersion: "unknown" },
    { ...salaryData(), status: "VERIFIED" },
  ])("does not project malformed stored structured data: %j", (value) => {
    expect(compactDocumentFacts(value, DOCUMENT_FACTS_CONTEXT_BYTES)).toEqual({
      bytes: 0,
      omitted: true,
      documentTypes: [],
      hasUsableFields: false,
    });
  });

  it("accepts historical extractions with no structured result without inventing facts", () => {
    expect(
      compactDocumentFacts(undefined, DOCUMENT_FACTS_CONTEXT_BYTES),
    ).toEqual({
      bytes: 0,
      omitted: false,
      documentTypes: [],
      hasUsableFields: false,
    });
  });
});
