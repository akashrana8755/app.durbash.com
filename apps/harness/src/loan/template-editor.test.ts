import { describe, expect, it } from "vitest";
import type { MessageTemplate } from "./types";
import {
  normalizedTemplateMappings,
  templateSampleText,
  templateVariables,
  validateTemplateDraft,
} from "./template-editor";
const template: MessageTemplate = {
  id: "t1",
  name: "loan_welcome",
  language: "en",
  category: "Marketing",
  status: "Draft",
  body: "Hello {{1}}. We can discuss {{2}}. {{1}}",
  header: { format: "TEXT", text: "Welcome {{1}}" },
  footer: "Durbash",
  buttons: [
    { type: "URL", text: "Apply", url: "https://example.com/apply/{{1}}" },
  ],
  variableMappings: [
    {
      component: "HEADER",
      parameter: "1",
      source: "contact.name",
      sample: "Rahul",
    },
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
    {
      component: "BUTTON",
      buttonIndex: 0,
      parameter: "1",
      source: "literal",
      sample: "sample-code",
      value: "campaign-code",
    },
  ],
};
describe("template editor component variables", () => {
  it("uses shared validation for named text with a trailing numbered URL parameter", () => {
    const value: MessageTemplate = {
      ...template,
      header: undefined,
      body: "Hello {{name}}",
      variableMappings: [
        {
          component: "BODY",
          parameter: "name",
          source: "contact.name",
          sample: "Rahul",
        },
        {
          component: "BUTTON",
          buttonIndex: 0,
          parameter: "1",
          source: "literal",
          sample: "code",
          value: "code",
        },
      ],
    };
    expect(validateTemplateDraft(value, true)).toEqual([]);
    expect(
      validateTemplateDraft({
        ...value,
        buttons: [
          {
            type: "URL",
            text: "Apply",
            url: "https://example.com/{{1}}/apply",
          },
        ],
      }),
    ).toEqual(["A dynamic URL supports {{1}} at the end of the URL."]);
    expect(
      validateTemplateDraft({
        ...value,
        header: { format: "TEXT", text: "Welcome {{1}}" },
      }),
    ).toEqual([
      "Use either numbered or named variables in the body and header.",
    ]);
  });

  it("keeps header, body and button parameters separate and deduplicates body variables", () => {
    expect(templateVariables(template)).toEqual([
      { component: "HEADER", parameter: "1" },
      { component: "BODY", parameter: "1" },
      { component: "BODY", parameter: "2" },
      { component: "BUTTON", buttonIndex: 0, parameter: "1" },
    ]);
    expect(templateSampleText(template, template.body, "BODY")).toBe(
      "Hello Rahul. We can discuss Home loan. Rahul",
    );
    expect(
      templateSampleText(template, template.buttons![0]!.url!, "BUTTON", 0),
    ).toBe("https://example.com/apply/sample-code");
    expect(validateTemplateDraft(template, true)).toEqual([]);
  });
  it("drops stale mappings and preserves known legacy name and loan type defaults", () => {
    const value = {
      ...template,
      body: "Hi {{name}}, ask about {{loan_type}}",
      header: undefined,
      buttons: [],
      variableMappings: template.variableMappings,
    };
    expect(normalizedTemplateMappings(value)).toEqual([
      {
        component: "BODY",
        parameter: "name",
        source: "contact.name",
        sample: "Rahul",
      },
      {
        component: "BODY",
        parameter: "loan_type",
        source: "campaign.product",
        sample: "Home loan",
      },
    ]);
  });
  it("blocks malformed definitions and requires samples and literal delivery values only at submission", () => {
    expect(validateTemplateDraft({ ...template, name: "Bad name" })).toContain(
      "Use lowercase letters, numbers and underscores for the template name.",
    );
    expect(validateTemplateDraft({ ...template, body: "Hi {{3}}" })).toContain(
      "Numbered variables must be consecutive, starting at {{1}} in each component. Do not mix named and numbered variables.",
    );
    const missing = {
      ...template,
      header: { format: "DOCUMENT" as const },
      body: "Hi {{1}}",
      buttons: [],
      variableMappings: [],
    };
    expect(validateTemplateDraft(missing)).toEqual([]);
    expect(validateTemplateDraft(missing, true)).toEqual([
      "Upload a sample file for Meta review.",
      "Provide a sample for every variable and a fixed value for each fixed-value mapping.",
    ]);
  });
  it("requires HTTPS destinations and validates phone buttons without accepting variables in footer", () => {
    const issues = validateTemplateDraft({
      ...template,
      footer: "Call {{name}}",
      buttons: [
        { type: "URL", text: "Apply", url: "http://example.com" },
        { type: "PHONE_NUMBER", text: "Call", phoneNumber: "9876543210" },
      ],
    });
    expect(issues).toContain(
      "Footer text must be up to 60 characters and cannot contain variables.",
    );
    expect(issues).toContain("Button 1 needs an HTTPS website URL.");
    expect(issues).toContain(
      "Button 2 needs a phone number with country code, such as +919876543210.",
    );
  });
});
