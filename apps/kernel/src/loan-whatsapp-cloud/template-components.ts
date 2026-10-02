import { boundedWhatsappText } from "../loan-whatsapp/webhook.js";

export interface CloudTemplateHeader {
  format: "TEXT" | "IMAGE" | "VIDEO" | "DOCUMENT";
  text?: string;
  exampleHandle?: string;
  mediaUrl?: string;
  filename?: string;
}
export interface CloudTemplateButton {
  type: "QUICK_REPLY" | "URL" | "PHONE_NUMBER";
  text: string;
  url?: string;
  phoneNumber?: string;
}
export interface CloudTemplateDefinition {
  name: string;
  language: string;
  body: string;
  category?: string;
  header?: CloudTemplateHeader;
  footer?: string;
  buttons?: readonly CloudTemplateButton[];
  variableMappings?: readonly {
    component: "BODY" | "HEADER" | "BUTTON";
    buttonIndex?: number;
    parameter: string;
    sample: string;
  }[];
}

export class CloudTemplateDefinitionError extends Error {
  constructor() {
    super("The WhatsApp template definition or parameters are unsupported");
  }
}
type CanonicalCloudDefinition = {
  body: string;
  header?: CloudTemplateHeader;
  footer?: string;
  buttons?: CloudTemplateButton[];
};
function requireValue(value: unknown): asserts value {
  if (!value) throw new CloudTemplateDefinitionError();
}
function object(value: unknown): Record<string, unknown> {
  requireValue(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function text(value: unknown, max: number): string {
  requireValue(
    typeof value === "string" &&
      value.length > 0 &&
      value.length <= max &&
      !value.includes("\0"),
  );
  return value;
}
export function cloudTemplateParameters(value: string): string[] {
  const names = [
    ...new Set(
      [
        ...value.matchAll(
          /\{\{\s*([a-z_][a-z0-9_]{0,63}|[1-9][0-9]*)\s*\}\}/gu,
        ),
      ].map((m) => m[1]!),
    ),
  ];
  requireValue(
    !/[{}]/u.test(
      value.replace(/\{\{\s*([a-z_][a-z0-9_]{0,63}|[1-9][0-9]*)\s*\}\}/gu, ""),
    ),
  );
  const numbered = names.filter((name) => /^[0-9]+$/u.test(name));
  requireValue(numbered.length === 0 || numbered.length === names.length);
  if (numbered.length) {
    names.sort((a, b) => Number(a) - Number(b));
    requireValue(names.every((name, index) => name === String(index + 1)));
  }
  return names;
}
export function cloudTemplateVariableKey(
  component: string,
  parameter: string,
  buttonIndex?: number,
) {
  return component === "BUTTON"
    ? `BUTTON:${buttonIndex}:${parameter}`
    : `${component}:${parameter}`;
}
function httpsUrl(value: unknown): string {
  const url = text(value, 2048);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CloudTemplateDefinitionError();
  }
  requireValue(
    parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      !/[\s\p{Cc}]/u.test(url),
  );
  return url;
}

/** Only supported components are represented; unknown types must never disappear. */
export function canonicalCloudTemplate(
  components: readonly Record<string, unknown>[],
): CanonicalCloudDefinition {
  requireValue(
    Array.isArray(components) &&
      components.length > 0 &&
      components.length <= 4,
  );
  const result: Partial<CanonicalCloudDefinition> = {};
  const seen = new Set<string>();
  for (const value of components) {
    const component = object(value);
    const type = component["type"];
    requireValue(typeof type === "string" && !seen.has(type));
    seen.add(type);
    if (type === "BODY") {
      result.body = text(component["text"], 20_000);
      cloudTemplateParameters(result.body);
    } else if (type === "HEADER") {
      const format = component["format"];
      requireValue(
        ["TEXT", "IMAGE", "VIDEO", "DOCUMENT"].includes(String(format)),
      );
      if (format === "TEXT") {
        const headerText = text(component["text"], 60);
        requireValue(cloudTemplateParameters(headerText).length <= 1);
        result.header = { format: "TEXT", text: headerText };
      } else {
        requireValue(component["text"] === undefined);
        result.header = { format: format as CloudTemplateHeader["format"] };
        const example = component["example"];
        if (example !== undefined) {
          const handles = object(example)["header_handle"];
          if (handles !== undefined) {
            requireValue(Array.isArray(handles) && handles.length === 1);
            result.header.exampleHandle = text(handles[0], 4096);
          }
        }
      }
    } else if (type === "FOOTER") {
      result.footer = text(component["text"], 60);
      requireValue(cloudTemplateParameters(result.footer).length === 0);
    } else if (type === "BUTTONS") {
      const buttons = component["buttons"];
      requireValue(
        Array.isArray(buttons) && buttons.length > 0 && buttons.length <= 10,
      );
      result.buttons = buttons.map((value) => {
        const button = object(value),
          buttonType = button["type"],
          buttonText = text(button["text"], 25);
        requireValue(cloudTemplateParameters(buttonText).length === 0);
        if (buttonType === "QUICK_REPLY")
          return { type: "QUICK_REPLY", text: buttonText };
        if (buttonType === "URL") {
          const url = text(button["url"], 2000),
            parameters = cloudTemplateParameters(url);
          requireValue(
            parameters.length === 0 ||
              (parameters.length === 1 &&
                parameters[0] === "1" &&
                /\{\{\s*1\s*\}\}$/u.test(url)),
          );
          httpsUrl(url.replace(/\{\{\s*1\s*\}\}/gu, "sample"));
          return { type: "URL", text: buttonText, url };
        }
        requireValue(buttonType === "PHONE_NUMBER");
        const phoneNumber = text(button["phone_number"], 20);
        requireValue(/^\+?[0-9]{5,20}$/u.test(phoneNumber));
        return {
          type: "PHONE_NUMBER",
          text: buttonText,
          phoneNumber: phoneNumber.startsWith("+")
            ? phoneNumber
            : `+${phoneNumber}`,
        };
      });
    } else throw new CloudTemplateDefinitionError();
  }
  requireValue(result.body);
  return result as CanonicalCloudDefinition;
}

export function cloudTemplateDefinitionMatches(
  local: CloudTemplateDefinition,
  components: readonly Record<string, unknown>[],
): boolean {
  const approved = canonicalCloudTemplate(components);
  const definition = (
    template: Pick<
      CloudTemplateDefinition,
      "body" | "header" | "footer" | "buttons"
    >,
  ) => ({
    body: template.body,
    header: template.header
      ? {
          format: template.header.format,
          ...(template.header.format === "TEXT"
            ? { text: template.header.text }
            : {}),
        }
      : null,
    footer: template.footer ?? null,
    buttons: (template.buttons ?? []).map((button) => ({
      type: button.type,
      text: button.text,
      ...(button.type === "URL" ? { url: button.url } : {}),
      ...(button.type === "PHONE_NUMBER"
        ? { phoneNumber: button.phoneNumber }
        : {}),
    })),
  });
  return (
    JSON.stringify(definition(local)) === JSON.stringify(definition(approved))
  );
}

export function cloudTemplateSendComponents(
  template: CloudTemplateDefinition,
  variables: Readonly<Record<string, string>>,
): Record<string, unknown>[] {
  const components: Record<string, unknown>[] = [];
  const parameters = (
    value: string,
    component: "BODY" | "HEADER" | "BUTTON",
    buttonIndex?: number,
  ) =>
    cloudTemplateParameters(value).map((name) => {
      const key = cloudTemplateVariableKey(component, name, buttonIndex);
      const resolved =
        variables[key] ??
        (component === "BODY" && ["name", "loan_type"].includes(name)
          ? variables[name]
          : undefined);
      requireValue(
        typeof resolved === "string" &&
          resolved.trim() &&
          resolved.length <= 1024 &&
          !/[\r\n\t\p{Cc}]/u.test(resolved),
      );
      return {
        type: "text",
        text:
          component === "BUTTON"
            ? encodeURIComponent(resolved)
            : boundedWhatsappText(resolved),
        ...(!/^[0-9]+$/u.test(name) && component !== "BUTTON"
          ? { parameter_name: name }
          : {}),
      };
    });
  if (template.header) {
    const header = template.header;
    if (header.format === "TEXT") {
      const values = parameters(header.text ?? "", "HEADER");
      if (values.length)
        components.push({ type: "header", parameters: values });
    } else {
      const kind = header.format.toLowerCase();
      const media = {
        link: httpsUrl(header.mediaUrl),
        ...(header.format === "DOCUMENT" && header.filename
          ? { filename: text(header.filename, 180) }
          : {}),
      };
      components.push({
        type: "header",
        parameters: [{ type: kind, [kind]: media }],
      });
    }
  }
  const body = parameters(template.body, "BODY");
  if (body.length) components.push({ type: "body", parameters: body });
  for (const [index, button] of (template.buttons ?? []).entries()) {
    if (button.type !== "URL") continue;
    const values = parameters(button.url ?? "", "BUTTON", index);
    if (values.length)
      components.push({
        type: "button",
        sub_type: "url",
        index: String(index),
        parameters: values,
      });
  }
  return components;
}

/** Review examples and runtime values are independent; samples never become customer values. */
export function cloudTemplateCreatePayload(
  template: CloudTemplateDefinition,
): Record<string, unknown> {
  requireValue(
    ["Marketing", "Utility", "MARKETING", "UTILITY"].includes(
      template.category ?? "",
    ),
  );
  const components: Record<string, unknown>[] = [];
  const allTextNames = [
    ...cloudTemplateParameters(template.body),
    ...cloudTemplateParameters(template.header?.text ?? ""),
  ];
  const named = allTextNames.some((name) => !/^[0-9]+$/u.test(name));
  requireValue(!named || allTextNames.every((name) => !/^[0-9]+$/u.test(name)));
  const example = (value: string, component: "BODY" | "HEADER") => {
    const names = cloudTemplateParameters(value);
    if (!names.length) return {};
    const samples = names.map((name) => {
      const entries =
        template.variableMappings?.filter(
          (mapping) =>
            mapping.component === component && mapping.parameter === name,
        ) ?? [];
      requireValue(entries.length === 1);
      return text(entries[0]!.sample, 1024);
    });
    return {
      example: named
        ? {
            [`${component.toLowerCase()}_text_named_params`]: names.map(
              (name, index) => ({ param_name: name, example: samples[index] }),
            ),
          }
        : {
            [`${component.toLowerCase()}_text`]:
              component === "BODY" ? [samples] : samples,
          },
    };
  };
  if (template.header) {
    const header = template.header;
    components.push(
      header.format === "TEXT"
        ? {
            type: "HEADER",
            format: "TEXT",
            text: text(header.text, 60),
            ...example(header.text!, "HEADER"),
          }
        : {
            type: "HEADER",
            format: header.format,
            example: { header_handle: [text(header.exampleHandle, 4096)] },
          },
    );
  }
  components.push({
    type: "BODY",
    text: text(template.body, 1024),
    ...example(template.body, "BODY"),
  });
  if (template.footer)
    components.push({ type: "FOOTER", text: template.footer });
  if (template.buttons?.length)
    components.push({
      type: "BUTTONS",
      buttons: template.buttons.map((button, index) => {
        if (button.type === "QUICK_REPLY")
          return { type: button.type, text: button.text };
        if (button.type === "PHONE_NUMBER")
          return {
            type: button.type,
            text: button.text,
            phone_number: button.phoneNumber,
          };
        const names = cloudTemplateParameters(button.url ?? "");
        const mappings =
          template.variableMappings?.filter(
            (mapping) =>
              mapping.component === "BUTTON" &&
              mapping.buttonIndex === index &&
              mapping.parameter === "1",
          ) ?? [];
        requireValue(!names.length || mappings.length === 1);
        return {
          type: button.type,
          text: button.text,
          url: button.url,
          ...(names.length
            ? {
                example: [
                  (button.url ?? "").replace(
                    /\{\{\s*1\s*\}\}/gu,
                    encodeURIComponent(text(mappings[0]!.sample, 1024)),
                  ),
                ],
              }
            : {}),
        };
      }),
    });
  canonicalCloudTemplate(components);
  return {
    name: template.name,
    language: template.language,
    category: template.category!.toUpperCase(),
    ...(named ? { parameter_format: "NAMED" } : {}),
    components,
  };
}
