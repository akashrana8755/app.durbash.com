import { describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import {
  LoanMessageTemplateSchema,
  loanTemplateVariables,
  renderLoanTemplateText,
  resolveLoanTemplateValues,
  validateLoanTemplateDefinition,
  validateLoanTemplateDelivery,
  type LoanMessageTemplate,
} from "./loan-template.js";

const draft = (): LoanMessageTemplate => ({
  id: "draft",
  name: "loan_intro",
  language: "en",
  category: "Marketing",
  status: "Draft",
  body: "Hello {{1}}, ask about {{2}}.",
  variableMappings: [
    {
      component: "BODY",
      parameter: "1",
      source: "contact.name",
      sample: "Rahul",
    },
    {
      component: "BODY",
      parameter: "2",
      source: "campaign.product",
      sample: "Home loan",
    },
  ],
});
const context = {
  contact: {
    name: "Real customer",
    phone: "+919000000001",
    email: "real@example.test",
  },
  application: {
    amount: 500000,
    lender: "Test lender",
    details: { tenureMonths: 60 },
  },
  campaign: {
    name: "Actual campaign",
    product: "Personal loan",
    owner: "Owner",
  },
  advisorName: "Actual advisor",
};

describe("loan template definitions and deterministic variables", () => {
  it("accepts old body-only records without requiring a migration", () => {
    const template: LoanMessageTemplate = {
      id: "legacy",
      name: "welcome",
      language: "English",
      category: "Marketing",
      status: "Approved",
      body: "Hi {{name}}, about {{loan_type}}",
    };
    expect(Value.Check(LoanMessageTemplateSchema, template)).toBe(true);
    expect(
      renderLoanTemplateText(
        template.body,
        "BODY",
        resolveLoanTemplateValues(template, context),
      ),
    ).toBe("Hi Real customer, about Personal loan");
  });
  it("uses real CRM values rather than review samples", () => {
    const template = draft();
    expect(
      validateLoanTemplateDefinition(template, { submission: true }),
    ).toBeNull();
    expect(
      renderLoanTemplateText(
        template.body,
        "BODY",
        resolveLoanTemplateValues(template, context),
      ),
    ).toBe("Hello Real customer, ask about Personal loan.");
  });
  it("resolves component-scoped variables independently and supports CRM/application/advisor fields", () => {
    const template = draft();
    template.header = { format: "TEXT", text: "For {{1}}" };
    template.buttons = [
      { type: "URL", text: "View", url: "https://example.test/loan/{{1}}" },
    ];
    template.variableMappings!.push(
      {
        component: "HEADER",
        parameter: "1",
        source: "advisor.name",
        sample: "Sample advisor",
      },
      {
        component: "BUTTON",
        buttonIndex: 0,
        parameter: "1",
        source: "contact.email",
        sample: "sample@example.test",
      },
    );
    const values = resolveLoanTemplateValues(template, context);
    expect(
      validateLoanTemplateDefinition(template, { submission: true }),
    ).toBeNull();
    expect(
      renderLoanTemplateText(template.header.text!, "HEADER", values),
    ).toBe("For Actual advisor");
    expect(
      renderLoanTemplateText(template.buttons[0]!.url!, "BUTTON", values, 0),
    ).toBe("https://example.test/loan/real%40example.test");
    expect(loanTemplateVariables(template)).toHaveLength(4);
  });
  it("allows the positional URL suffix required by Meta with a named body", () => {
    const template = draft();
    template.body = "Hello {{customer}}";
    template.buttons = [
      { type: "URL", text: "View", url: "https://example.test/{{1}}" },
    ];
    template.variableMappings = [
      {
        component: "BODY",
        parameter: "customer",
        source: "contact.name",
        sample: "Rahul",
      },
      {
        component: "BUTTON",
        buttonIndex: 0,
        parameter: "1",
        source: "literal",
        sample: "offer",
        value: "offer",
      },
    ];
    expect(
      validateLoanTemplateDefinition(template, { submission: true }),
    ).toBeNull();
  });
  it("lets drafts omit mappings but blocks submission and sending", () => {
    const template = draft();
    delete template.variableMappings;
    expect(validateLoanTemplateDefinition(template)).toBeNull();
    expect(
      validateLoanTemplateDefinition(template, { submission: true }),
    ).toContain("review sample");
    expect(() => resolveLoanTemplateValues(template, context)).toThrow(
      "BODY:1",
    );
  });
  it("blocks absent CRM values instead of filling from review examples", () => {
    const template = draft();
    template.variableMappings![0]!.source = "advisor.name";
    expect(() =>
      resolveLoanTemplateValues(template, {
        contact: context.contact,
        campaign: context.campaign,
      }),
    ).toThrow("BODY:1");
    template.variableMappings![0]!.source = "application.amount";
    expect(() =>
      resolveLoanTemplateValues(template, {
        contact: context.contact,
        application: { amount: 0 },
      }),
    ).toThrow("BODY:1");
  });
  it("supports explicit literal mappings and keeps their live value distinct from review sample", () => {
    const template = draft();
    template.variableMappings![0] = {
      component: "BODY",
      parameter: "1",
      source: "literal",
      sample: "Review",
      value: "Live",
    };
    expect(resolveLoanTemplateValues(template, context)["BODY:1"]).toBe("Live");
  });
  it.each([
    [
      "skipped numbered variable",
      (template: LoanMessageTemplate) => {
        template.body = "Hello {{2}}";
      },
    ],
    [
      "invalid variable",
      (template: LoanMessageTemplate) => {
        template.body = "Hello {{invalid-key}}";
      },
    ],
    [
      "mixed text variables",
      (template: LoanMessageTemplate) => {
        template.header = { format: "TEXT", text: "Hello {{person}}" };
      },
    ],
    [
      "footer variables",
      (template: LoanMessageTemplate) => {
        template.footer = "{{1}}";
      },
    ],
    [
      "header without review sample",
      (template: LoanMessageTemplate) => {
        template.header = {
          format: "IMAGE",
          mediaUrl: "https://example.test/sample.jpg",
        };
      },
    ],
    [
      "insecure media URL",
      (template: LoanMessageTemplate) => {
        template.header = {
          format: "IMAGE",
          exampleHandle: "review",
          mediaUrl: "http://example.test/sample.jpg",
        };
      },
    ],
    [
      "URL credentials",
      (template: LoanMessageTemplate) => {
        template.buttons = [
          { type: "URL", text: "View", url: "https://user:pass@example.test" },
        ];
      },
    ],
    [
      "unbounded call button",
      (template: LoanMessageTemplate) => {
        template.buttons = [
          { type: "PHONE_NUMBER", text: "Call", phoneNumber: "123" },
        ];
      },
    ],
    [
      "URL variable in middle",
      (template: LoanMessageTemplate) => {
        template.buttons = [
          { type: "URL", text: "View", url: "https://example.test/{{1}}/loan" },
        ];
      },
    ],
    [
      "duplicate mapping",
      (template: LoanMessageTemplate) => {
        template.variableMappings!.push({ ...template.variableMappings![0]! });
      },
    ],
  ])("rejects %s", (_label, mutate) => {
    const template = draft();
    mutate(template);
    expect(
      validateLoanTemplateDefinition(template, { submission: true }),
    ).toEqual(expect.any(String));
  });
  it("allows non-approved provider states to remain structurally readable", () => {
    for (const status of [
      "Pending",
      "Paused",
      "Rejected",
      "Disabled",
      "Deleted",
      "In appeal",
    ] as const)
      expect(
        Value.Check(LoanMessageTemplateSchema, { ...draft(), status }),
      ).toBe(true);
  });
  it("blocks a legacy language label before reserving a Meta submission", () => {
    expect(
      validateLoanTemplateDefinition(
        { ...draft(), language: "English" },
        { submission: true },
      ),
    ).toContain("language code");
  });
  it("separates review media from the media required for actual delivery", () => {
    const template = {
      ...draft(),
      header: { format: "IMAGE" as const, exampleHandle: "review-handle" },
    };
    expect(
      validateLoanTemplateDefinition(template, { submission: true }),
    ).toBeNull();
    expect(validateLoanTemplateDelivery(template)).toContain("media URL");
    expect(
      validateLoanTemplateDelivery({
        ...template,
        header: {
          ...template.header,
          mediaUrl: "https://example.test/welcome.jpg",
        },
      }),
    ).toBeNull();
  });
});
