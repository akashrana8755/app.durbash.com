import { validateLoanTemplateDefinition } from "@durbash/contracts";
import type { MessageTemplate } from "./types";

export type TemplateMapping = NonNullable<
  MessageTemplate["variableMappings"]
>[number];
export type TemplateVariable = Pick<
  TemplateMapping,
  "component" | "buttonIndex" | "parameter"
>;
export const templateStatuses: MessageTemplate["status"][] = [
  "Draft",
  "Pending",
  "Approved",
  "Rejected",
  "Paused",
  "Disabled",
  "Deleted",
  "In appeal",
];
export const templateSources: {
  value: TemplateMapping["source"];
  label: string;
}[] = [
  { value: "contact.name", label: "Customer name" },
  { value: "contact.phone", label: "Customer phone" },
  { value: "contact.email", label: "Customer email" },
  { value: "contact.city", label: "Customer city" },
  { value: "application.amount", label: "Loan amount" },
  { value: "application.lender", label: "Lender" },
  { value: "application.tenureMonths", label: "Loan tenure (months)" },
  { value: "campaign.name", label: "Campaign name" },
  { value: "campaign.product", label: "Loan product" },
  { value: "campaign.owner", label: "Campaign owner" },
  { value: "advisor.name", label: "Assigned advisor name" },
  { value: "literal", label: "Fixed value" },
];
export function templateVariableKey(variable: TemplateVariable): string {
  return `${variable.component}:${variable.buttonIndex ?? ""}:${variable.parameter}`;
}
export function templateVariables(
  template: Pick<MessageTemplate, "body" | "header" | "buttons">,
): TemplateVariable[] {
  const result: TemplateVariable[] = [];
  const add = (
    text: string,
    component: TemplateVariable["component"],
    buttonIndex?: number,
  ) => {
    const seen = new Set<string>();
    for (const match of text.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)) {
      const parameter = match[1]!;
      if (!seen.has(parameter))
        result.push({
          component,
          parameter,
          ...(buttonIndex === undefined ? {} : { buttonIndex }),
        });
      seen.add(parameter);
    }
  };
  if (template.header?.format === "TEXT")
    add(template.header.text ?? "", "HEADER");
  add(template.body, "BODY");
  template.buttons?.forEach((button, index) => {
    if (button.type === "URL") add(button.url ?? "", "BUTTON", index);
  });
  return result;
}
export function defaultTemplateMapping(
  variable: TemplateVariable,
): TemplateMapping {
  const name = variable.parameter === "name";
  const product = variable.parameter === "loan_type";
  return {
    ...variable,
    source: name ? "contact.name" : product ? "campaign.product" : "literal",
    sample: name ? "Rahul" : product ? "Home loan" : "",
    ...(!name && !product ? { value: "" } : {}),
  };
}
export function templateSampleText(
  template: MessageTemplate,
  text: string,
  component: TemplateVariable["component"],
  buttonIndex?: number,
): string {
  return text.replace(
    /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g,
    (placeholder, parameter: string) => {
      const variable = {
        component,
        parameter,
        ...(buttonIndex === undefined ? {} : { buttonIndex }),
      };
      const mapping =
        template.variableMappings?.find(
          (item) => templateVariableKey(item) === templateVariableKey(variable),
        ) ?? defaultTemplateMapping(variable);
      return (
        mapping.sample ||
        (mapping.source === "literal" ? mapping.value : "") ||
        placeholder
      );
    },
  );
}
export function normalizedTemplateMappings(
  template: MessageTemplate,
): TemplateMapping[] {
  return templateVariables(template).map(
    (variable) =>
      template.variableMappings?.find(
        (mapping) =>
          templateVariableKey(mapping) === templateVariableKey(variable),
      ) ?? defaultTemplateMapping(variable),
  );
}
export function validateTemplateDraft(
  template: MessageTemplate,
  submitting = false,
): string[] {
  const errors: string[] = [];
  if (!/^[a-z0-9_]{1,512}$/.test(template.name))
    errors.push(
      "Use lowercase letters, numbers and underscores for the template name.",
    );
  if (!template.body.trim() || template.body.length > 1024)
    errors.push("Enter a message body of up to 1,024 characters.");
  if (
    template.header?.format === "TEXT" &&
    (!(template.header.text ?? "").trim() ||
      (template.header.text?.length ?? 0) > 60)
  )
    errors.push("Enter header text of up to 60 characters.");
  if (
    (template.footer?.length ?? 0) > 60 ||
    /\{\{|\}\}/.test(template.footer ?? "")
  )
    errors.push(
      "Footer text must be up to 60 characters and cannot contain variables.",
    );
  const components = [
    template.body,
    template.header?.format === "TEXT" ? (template.header.text ?? "") : "",
    ...(template.buttons
      ?.filter((button) => button.type === "URL")
      .map((button) => button.url ?? "") ?? []),
  ];
  if (
    components.some((text) =>
      /\{\{|\}\}/.test(text.replace(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g, "")),
    )
  )
    errors.push("Use variables in the format {{name}} or {{1}}.");
  for (const text of components) {
    const parameters = [
      ...new Set(
        [...text.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)].map(
          (match) => match[1]!,
        ),
      ),
    ];
    const numeric = parameters.filter((parameter) => /^\d+$/.test(parameter));
    if (
      numeric.length &&
      (numeric.length !== parameters.length ||
        numeric.some((parameter, index) => Number(parameter) !== index + 1))
    )
      errors.push(
        "Numbered variables must be consecutive, starting at {{1}} in each component. Do not mix named and numbered variables.",
      );
  }
  if ((template.buttons?.length ?? 0) > 10)
    errors.push("Add no more than 10 buttons.");
  template.buttons?.forEach((button, index) => {
    if (!button.text.trim() || button.text.length > 25)
      errors.push(`Button ${index + 1} needs a label of up to 25 characters.`);
    if (button.type === "URL" && !/^https:\/\/[^\s]+$/i.test(button.url ?? ""))
      errors.push(`Button ${index + 1} needs an HTTPS website URL.`);
    if (
      button.type === "PHONE_NUMBER" &&
      !/^\+[1-9]\d{6,14}$/.test(button.phoneNumber ?? "")
    )
      errors.push(
        `Button ${index + 1} needs a phone number with country code, such as +919876543210.`,
      );
  });
  if (
    template.header &&
    template.header.format !== "TEXT" &&
    template.header.mediaUrl &&
    !/^https:\/\/[^\s]+$/i.test(template.header.mediaUrl)
  )
    errors.push("Use an HTTPS media URL for customer delivery.");
  if (submitting) {
    if (
      template.header &&
      template.header.format !== "TEXT" &&
      !template.header.exampleHandle
    )
      errors.push("Upload a sample file for Meta review.");
    if (
      normalizedTemplateMappings(template).some(
        (mapping) =>
          !mapping.sample.trim() ||
          (mapping.source === "literal" && !mapping.value?.trim()),
      )
    )
      errors.push(
        "Provide a sample for every variable and a fixed value for each fixed-value mapping.",
      );
  }
  if (!errors.length) {
    const sharedError = validateLoanTemplateDefinition(template, {
      submission: submitting,
    });
    if (sharedError) errors.push(sharedError);
  }
  return [...new Set(errors)];
}
