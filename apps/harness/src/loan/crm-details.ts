import type { ApplicationDetails, LoanProduct } from "./types";

export interface DetailField {
  key: keyof ApplicationDetails;
  label: string;
  type?: "number" | "textarea" | "select";
  min?: number;
  max?: number;
  whole?: boolean;
  currency?: boolean;
  unit?: string;
  options?: string[];
}

export const generalDetailFields: DetailField[] = [
  { key: "purpose", label: "Purpose" },
  {
    key: "tenureMonths",
    label: "Preferred tenure (months)",
    type: "number",
    whole: true,
    unit: "months",
  },
];
export const financialDetailFields: DetailField[] = [
  {
    key: "monthlyIncome",
    label: "Monthly income (₹)",
    type: "number",
    currency: true,
  },
  {
    key: "existingEmi",
    label: "Existing EMIs (₹)",
    type: "number",
    currency: true,
  },
  {
    key: "employmentMonths",
    label: "Employment duration (months)",
    type: "number",
    whole: true,
    unit: "months",
  },
  {
    key: "creditScore",
    label: "Credit score",
    type: "number",
    whole: true,
    min: 300,
    max: 900,
  },
];
export const productDetailFields: Record<LoanProduct, DetailField[]> = {
  "Home loan": [
    { key: "propertyLocation", label: "Property location" },
    {
      key: "propertyValue",
      label: "Property value (₹)",
      type: "number",
      currency: true,
    },
    {
      key: "downPayment",
      label: "Down payment (₹)",
      type: "number",
      currency: true,
    },
  ],
  "Personal loan": [],
  "Business loan": [
    { key: "businessType", label: "Business type" },
    {
      key: "yearsInBusiness",
      label: "Years in business",
      type: "number",
      unit: "years",
    },
    {
      key: "annualTurnover",
      label: "Annual turnover (₹)",
      type: "number",
      currency: true,
    },
  ],
  "Vehicle loan": [
    { key: "vehicleType", label: "Vehicle type" },
    {
      key: "vehiclePrice",
      label: "Vehicle price (₹)",
      type: "number",
      currency: true,
    },
    {
      key: "vehicleCondition",
      label: "Vehicle condition",
      type: "select",
      options: ["New", "Used"],
    },
  ],
  "Education loan": [
    { key: "institution", label: "Institution" },
    { key: "course", label: "Course" },
    { key: "studyCountry", label: "Country of study" },
    {
      key: "estimatedFees",
      label: "Estimated fees (₹)",
      type: "number",
      currency: true,
    },
  ],
  "Loan against property": [
    { key: "propertyType", label: "Property type" },
    { key: "propertyLocation", label: "Property location" },
    {
      key: "propertyValue",
      label: "Property value (₹)",
      type: "number",
      currency: true,
    },
    {
      key: "outstandingLoan",
      label: "Outstanding loan (₹)",
      type: "number",
      currency: true,
    },
  ],
};
export const advisorDetailFields: DetailField[] = [
  { key: "notes", label: "Advisor notes", type: "textarea" },
  { key: "nextAction", label: "Next action", type: "textarea" },
];

/** Blank optional fields stay absent; zero is a valid known financial value. */
export function parseApplicationDetails(fields: FormData): ApplicationDetails {
  const parsed: ApplicationDetails = {};
  const allFields = [
    ...generalDetailFields,
    ...financialDetailFields,
    ...Object.values(productDetailFields).flat(),
    ...advisorDetailFields,
  ];
  for (const field of allFields) {
    const entry = fields.get(field.key);
    if (typeof entry !== "string" || !entry.trim()) continue;
    const raw = entry.trim();
    if (field.type === "number") {
      const value = Number(raw);
      if (
        !Number.isFinite(value) ||
        value < (field.min ?? 0) ||
        (field.max !== undefined && value > field.max) ||
        (field.whole && !Number.isInteger(value))
      ) {
        throw new Error(
          field.key === "creditScore"
            ? "Enter a credit score between 300 and 900, or leave it blank."
            : `Enter a valid ${field.label.toLowerCase()}${field.whole ? " in whole units" : ""}, or leave it blank.`,
        );
      }
      Object.assign(parsed, { [field.key]: value });
    } else if (field.type === "select") {
      if (!field.options?.includes(raw))
        throw new Error(`Choose a valid ${field.label.toLowerCase()}.`);
      Object.assign(parsed, { [field.key]: raw });
    } else {
      if (raw.length > (field.type === "textarea" ? 4000 : 300))
        throw new Error(`${field.label} is too long.`);
      Object.assign(parsed, { [field.key]: raw });
    }
  }
  return parsed;
}
