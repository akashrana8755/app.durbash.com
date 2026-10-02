import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { IsoTimestampSchema, UuidSchema } from "./common.js";

// Both the browser and Node provide URL; contracts do not depend on DOM typings.
declare const URL: {
  new (input: string): {
    protocol: string;
    username: string;
    password: string;
    hostname: string;
  };
};

const closed = { additionalProperties: false } as const;
const text = (maxLength: number) => Type.String({ maxLength });
const nonblank = (maxLength: number) =>
  Type.String({ minLength: 1, maxLength, pattern: "\\S" });
export const LoanTemplateStatusSchema = Type.Union(
  (
    [
      "Draft",
      "Pending",
      "Approved",
      "Rejected",
      "Paused",
      "Disabled",
      "Deleted",
      "In appeal",
    ] as const
  ).map((status) => Type.Literal(status)),
);
export const LoanTemplateHeaderSchema = Type.Object(
  {
    format: Type.Union(
      (["TEXT", "IMAGE", "VIDEO", "DOCUMENT"] as const).map((format) =>
        Type.Literal(format),
      ),
    ),
    text: Type.Optional(text(60)),
    exampleHandle: Type.Optional(nonblank(4096)),
    mediaUrl: Type.Optional(nonblank(2048)),
    filename: Type.Optional(nonblank(256)),
  },
  closed,
);
export const LoanTemplateButtonSchema = Type.Object(
  {
    type: Type.Union(
      (["QUICK_REPLY", "URL", "PHONE_NUMBER"] as const).map((kind) =>
        Type.Literal(kind),
      ),
    ),
    text: nonblank(25),
    url: Type.Optional(nonblank(2000)),
    phoneNumber: Type.Optional(nonblank(32)),
  },
  closed,
);
export const LoanTemplateVariableMappingSchema = Type.Object(
  {
    component: Type.Union(
      (["BODY", "HEADER", "BUTTON"] as const).map((component) =>
        Type.Literal(component),
      ),
    ),
    buttonIndex: Type.Optional(Type.Integer({ minimum: 0, maximum: 9 })),
    parameter: Type.String({
      minLength: 1,
      maxLength: 64,
      pattern: "^(?:[1-9][0-9]*|[a-z][a-z0-9_]*)$",
    }),
    source: Type.Union(
      (
        [
          "contact.name",
          "contact.phone",
          "contact.email",
          "contact.city",
          "application.amount",
          "application.lender",
          "application.tenureMonths",
          "campaign.name",
          "campaign.product",
          "campaign.owner",
          "advisor.name",
          "literal",
        ] as const
      ).map((source) => Type.Literal(source)),
    ),
    sample: text(1024),
    value: Type.Optional(text(1024)),
  },
  closed,
);
export const LoanTemplateMetaSchema = Type.Object(
  {
    id: nonblank(128),
    wabaId: nonblank(32),
    connectionId: UuidSchema,
    lastCheckedAt: IsoTimestampSchema,
    submittedAt: Type.Optional(IsoTimestampSchema),
    rejectionReason: Type.Optional(text(1000)),
  },
  closed,
);
export const LoanMessageTemplateSchema = Type.Object(
  {
    id: nonblank(128),
    name: nonblank(512),
    language: nonblank(100),
    category: Type.Union([Type.Literal("Marketing"), Type.Literal("Utility")]),
    status: LoanTemplateStatusSchema,
    // Preserve older local drafts; provider submission enforces Meta's body limit.
    body: nonblank(20_000),
    header: Type.Optional(LoanTemplateHeaderSchema),
    footer: Type.Optional(text(60)),
    buttons: Type.Optional(
      Type.Array(LoanTemplateButtonSchema, { maxItems: 10 }),
    ),
    variableMappings: Type.Optional(
      Type.Array(LoanTemplateVariableMappingSchema, { maxItems: 100 }),
    ),
    meta: Type.Optional(LoanTemplateMetaSchema),
  },
  closed,
);
export type LoanMessageTemplate = Static<typeof LoanMessageTemplateSchema>;
export type LoanTemplateVariableMapping = Static<
  typeof LoanTemplateVariableMappingSchema
>;

export function loanTemplateVariableKey(
  component: string,
  parameter: string,
  buttonIndex?: number,
): string {
  return component === "BUTTON"
    ? `BUTTON:${buttonIndex}:${parameter}`
    : `${component}:${parameter}`;
}
export function loanTemplateParameters(text: string): string[] {
  return [
    ...new Set(
      [...text.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)].map((match) => match[1]!),
    ),
  ];
}
export function loanTemplateVariables(
  template: LoanMessageTemplate,
): Pick<
  LoanTemplateVariableMapping,
  "component" | "parameter" | "buttonIndex"
>[] {
  return [
    ...loanTemplateParameters(template.body).map((parameter) => ({
      component: "BODY" as const,
      parameter,
    })),
    ...(template.header?.format === "TEXT"
      ? loanTemplateParameters(template.header.text ?? "").map((parameter) => ({
          component: "HEADER" as const,
          parameter,
        }))
      : []),
    ...(template.buttons ?? []).flatMap((button, buttonIndex) =>
      button.type === "URL"
        ? loanTemplateParameters(button.url ?? "").map((parameter) => ({
            component: "BUTTON" as const,
            buttonIndex,
            parameter,
          }))
        : [],
    ),
  ];
}
export function loanTemplateHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !!url.hostname &&
      !/[\s\p{Cc}]/u.test(value)
    );
  } catch {
    return false;
  }
}

/** Semantic validation applies at submission/send, while drafts can be incomplete. */
export function validateLoanTemplateDefinition(
  template: LoanMessageTemplate,
  options: { submission?: boolean } = {},
): string | null {
  if (!Value.Check(LoanMessageTemplateSchema, template))
    return "Check the template fields and their length limits.";
  if (
    options.submission &&
    (!/^[a-z0-9_]{1,512}$/.test(template.name) ||
      template.name.startsWith("simulator_"))
  )
    return "Use a Meta template name containing lowercase letters, numbers and underscores.";
  if (
    options.submission &&
    !/^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(template.language)
  )
    return "Choose a Meta language code, such as en or hi, before submitting this draft.";
  if (options.submission && template.body.length > 1024)
    return "The message body must be at most 1,024 characters.";
  if (template.header?.format === "TEXT" && !template.header.text?.trim())
    return "Enter the header text.";
  if (template.header?.format !== "TEXT" && template.header) {
    if (template.header.text)
      return "Media headers cannot contain header text.";
    if (
      options.submission &&
      (!template.header.exampleHandle ||
        /[\s\p{Cc}]/u.test(template.header.exampleHandle))
    )
      return "Upload a media sample for Meta's review.";
    if (
      template.header.mediaUrl &&
      !loanTemplateHttpsUrl(template.header.mediaUrl)
    )
      return "Use a complete HTTPS media URL without credentials.";
  }
  if (
    loanTemplateParameters(template.footer ?? "").length ||
    /[{}]/.test(template.footer ?? "")
  )
    return "Footer text cannot contain variables.";
  const componentTexts = [
    template.body,
    template.header?.text ?? "",
    ...(template.buttons ?? []).map((button) => button.url ?? ""),
  ];
  for (const content of componentTexts) {
    const parameters = loanTemplateParameters(content);
    if (
      /[{}]/.test(
        content.replace(/\{\{\s*(?:[1-9][0-9]*|[a-z][a-z0-9_]*)\s*\}\}/g, ""),
      )
    )
      return "Use valid variables such as {{1}} or {{customer_name}}.";
    const numeric = parameters.filter((key) => /^\d+$/.test(key));
    if (numeric.some((key, index) => key !== String(index + 1)))
      return "Numbered variables must appear in order, starting with {{1}} in each component.";
  }
  const variables = loanTemplateVariables(template);
  const textVariables = variables.filter(
    (variable) => variable.component !== "BUTTON",
  );
  if (
    textVariables.some((v) => /^\d+$/.test(v.parameter)) &&
    textVariables.some((v) => !/^\d+$/.test(v.parameter))
  )
    return "Use either numbered or named variables in the body and header.";
  if (loanTemplateParameters(template.header?.text ?? "").length > 1)
    return "A text header supports one variable.";
  let quickReplies = 0,
    urls = 0,
    phones = 0,
    group: string | undefined;
  const groups = new Set<string>();
  for (const button of template.buttons ?? []) {
    if (/[{}]/.test(button.text))
      return "Button labels cannot contain variables.";
    const next = button.type === "QUICK_REPLY" ? "quick" : "action";
    if (next !== group) {
      if (groups.has(next))
        return "Keep quick replies and action buttons together in separate groups.";
      groups.add(next);
      group = next;
    }
    if (button.type === "QUICK_REPLY") {
      quickReplies++;
      if (button.url || button.phoneNumber)
        return "Quick replies only need a label.";
    }
    if (button.type === "PHONE_NUMBER") {
      phones++;
      if (!/^\+[1-9][0-9]{6,14}$/.test(button.phoneNumber ?? "") || button.url)
        return "Enter a full international phone number for the call button.";
    }
    if (button.type === "URL") {
      urls++;
      const url = button.url ?? "";
      const parameters = loanTemplateParameters(url);
      if (
        !loanTemplateHttpsUrl(
          url.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, "sample"),
        ) ||
        button.phoneNumber
      )
        return "Enter a complete HTTPS URL for the website button.";
      if (
        parameters.length > 1 ||
        (parameters.length && !/\{\{\s*1\s*\}\}$/.test(url))
      )
        return "A dynamic URL supports {{1}} at the end of the URL.";
    }
  }
  if (quickReplies > 10 || urls > 2 || phones > 1)
    return "Use at most ten quick replies, two website buttons and one call button.";
  const mapped = new Set<string>();
  for (const mapping of template.variableMappings ?? []) {
    const key = loanTemplateVariableKey(
      mapping.component,
      mapping.parameter,
      mapping.buttonIndex,
    );
    if (mapped.has(key)) return "Each variable must have one mapping.";
    if (
      (mapping.component === "BUTTON") !==
      (mapping.buttonIndex !== undefined)
    )
      return "Check the button variable mapping.";
    mapped.add(key);
  }
  if (options.submission) {
    for (const variable of variables) {
      const key = loanTemplateVariableKey(
        variable.component,
        variable.parameter,
        variable.buttonIndex,
      );
      const mapping = template.variableMappings?.find(
        (item) =>
          loanTemplateVariableKey(
            item.component,
            item.parameter,
            item.buttonIndex,
          ) === key,
      );
      if (
        !mapping?.sample.trim() ||
        (mapping.source === "literal" && !mapping.value?.trim())
      )
        return `Choose a field and review sample for ${key}.`;
    }
    if (mapped.size !== variables.length)
      return "Remove mappings for variables that are no longer used.";
  }
  return null;
}

/** Checks delivery setup without requiring review examples on imported templates. */
export function validateLoanTemplateDelivery(
  template: LoanMessageTemplate,
): string | null {
  const definitionError = validateLoanTemplateDefinition(template);
  if (definitionError) return definitionError;
  if (template.header && template.header.format !== "TEXT") {
    if (
      !template.header.mediaUrl ||
      !loanTemplateHttpsUrl(template.header.mediaUrl)
    )
      return "Set a valid HTTPS media URL in this template before sending its header.";
    if (
      template.header.filename &&
      (template.header.filename.length > 180 ||
        /[\\/\p{Cc}]/u.test(template.header.filename))
    )
      return "Use a document filename of up to 180 characters without path separators.";
  }
  return null;
}

export interface LoanTemplateValueContext {
  contact: { name: string; phone: string; email?: string; city?: string };
  application?: {
    amount?: number;
    lender?: string;
    details?: { tenureMonths?: number };
  };
  campaign?: { name: string; product: string; owner: string };
  advisorName?: string;
}
export class LoanTemplateValueError extends Error {
  readonly code = "TEMPLATE_VARIABLE_MISSING";
  constructor(readonly variable: string) {
    super(
      `Missing value for template variable ${variable}. Check its mapping and the lead's information.`,
    );
  }
}
export function resolveLoanTemplateValues(
  template: LoanMessageTemplate,
  context: LoanTemplateValueContext,
): Record<string, string> {
  const sources: Record<string, string | number | undefined> = {
    "contact.name": context.contact.name,
    "contact.phone": context.contact.phone,
    "contact.email": context.contact.email,
    "contact.city": context.contact.city,
    "application.amount":
      context.application?.amount && context.application.amount > 0
        ? context.application.amount
        : undefined,
    "application.lender":
      context.application?.lender && context.application.lender !== "Unassigned"
        ? context.application.lender
        : undefined,
    "application.tenureMonths": context.application?.details?.tenureMonths,
    "campaign.name": context.campaign?.name,
    "campaign.product": context.campaign?.product,
    "campaign.owner": context.campaign?.owner,
    "advisor.name": context.advisorName,
  };
  const result: Record<string, string> = {
    name: context.contact.name,
    loan_type: context.campaign?.product ?? "",
  };
  for (const variable of loanTemplateVariables(template)) {
    const key = loanTemplateVariableKey(
      variable.component,
      variable.parameter,
      variable.buttonIndex,
    );
    const mapping = template.variableMappings?.find(
      (item) =>
        loanTemplateVariableKey(
          item.component,
          item.parameter,
          item.buttonIndex,
        ) === key,
    );
    const value = mapping
      ? mapping.source === "literal"
        ? mapping.value
        : sources[mapping.source]
      : variable.component === "BODY"
        ? result[variable.parameter]
        : undefined;
    if (
      value === undefined ||
      !String(value).trim() ||
      /[\r\n\t\p{Cc}]/u.test(String(value)) ||
      String(value).length > 1024
    )
      throw new LoanTemplateValueError(key);
    result[key] = String(value);
  }
  return result;
}
export function renderLoanTemplateText(
  text: string,
  component: "BODY" | "HEADER" | "BUTTON",
  values: Record<string, string>,
  buttonIndex?: number,
): string {
  return text.replace(
    /\{\{\s*([^{}]+?)\s*\}\}/g,
    (_match: string, parameter: string) => {
      const key = loanTemplateVariableKey(component, parameter, buttonIndex);
      const value =
        values[key] ?? (component === "BODY" ? values[parameter] : undefined);
      if (!value?.trim()) throw new LoanTemplateValueError(key);
      return component === "BUTTON" ? encodeURIComponent(value) : value;
    },
  );
}
