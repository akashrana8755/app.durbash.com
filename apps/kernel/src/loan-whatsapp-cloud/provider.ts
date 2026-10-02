import {
  CloudWhatsappTemplateUnavailableError,
  createCloudWhatsappAdapter,
  type CloudCatalogTemplate,
} from "./adapter.js";
import {
  canonicalCloudTemplate,
  cloudTemplateParameters,
  CloudTemplateDefinitionError,
  type CloudTemplateDefinition,
} from "./template-components.js";
import type {
  LoanWhatsappCloudCredentials,
  LoanWhatsappCloudProvider,
} from "./contracts.js";

const statuses = {
  APPROVED: "Approved",
  PENDING: "Pending",
  REJECTED: "Rejected",
  PAUSED: "Paused",
  DISABLED: "Disabled",
  DELETED: "Deleted",
  PENDING_DELETION: "Deleted",
  IN_APPEAL: "In appeal",
} as const;

/** Keep the full supported definition; examples are never substituted into sends. */
export function cloudTemplateCatalogRow(template: CloudCatalogTemplate) {
  const status = statuses[template.status as keyof typeof statuses];
  if (!status)
    throw new CloudWhatsappTemplateUnavailableError(
      "Unsupported WhatsApp template status",
    );
  const identity = {
    id: template.id,
    name: template.name,
    language: template.language,
    category: template.category,
    status,
    ...(template.rejectionReason
      ? { rejectionReason: template.rejectionReason }
      : {}),
  };
  let definition;
  try {
    if (!["MARKETING", "UTILITY"].includes(template.category))
      throw new CloudTemplateDefinitionError();
    definition = canonicalCloudTemplate(template.components);
  } catch (error) {
    if (!(error instanceof CloudTemplateDefinitionError)) throw error;
    // Preserve identity and lifecycle state for links without inventing a sendable definition.
    return {
      ...identity,
      supported: false,
      body: "",
      parameters: [],
      parameterDescriptors: [],
    };
  }
  const parameters = cloudTemplateParameters(definition.body);
  const parameterDescriptors: {
    component: "BODY" | "HEADER" | "BUTTON";
    parameter: string;
    buttonIndex?: number;
  }[] = parameters.map((parameter) => ({ component: "BODY", parameter }));
  for (const parameter of cloudTemplateParameters(
    definition.header?.text ?? "",
  ))
    parameterDescriptors.push({ component: "HEADER", parameter });
  for (const [buttonIndex, button] of (definition.buttons ?? []).entries())
    for (const parameter of cloudTemplateParameters(button.url ?? ""))
      parameterDescriptors.push({
        component: "BUTTON",
        buttonIndex,
        parameter,
      });
  return {
    ...identity,
    supported: true,
    ...definition,
    parameters,
    parameterDescriptors,
  };
}

/** Provider management never sends messages; only the explicit test action can. */
export function createLoanWhatsappCloudProvider(options: {
  allowLive: boolean;
  fetchImpl?: typeof fetch;
}): LoanWhatsappCloudProvider {
  const adapter = (credentials: LoanWhatsappCloudCredentials) =>
    createCloudWhatsappAdapter(credentials, options.fetchImpl);
  return {
    async validate(credentials) {
      try {
        await adapter(credentials).validateConnection();
        return { success: true, errorCode: null };
      } catch {
        return { success: false, errorCode: "INVALID_CREDENTIALS" };
      }
    },
    async templates(credentials) {
      return (await adapter(credentials).listTemplates())
        .filter((template) => template.status === "APPROVED")
        .map(cloudTemplateCatalogRow)
        .filter((template) => template.supported);
    },
    async catalog(credentials) {
      return (await adapter(credentials).listTemplates()).map(
        cloudTemplateCatalogRow,
      );
    },
    async submitTemplate(credentials, template: CloudTemplateDefinition) {
      const submitted = cloudTemplateCatalogRow(
        await adapter(credentials).submitTemplate(template),
      );
      if (!submitted.supported) throw new CloudTemplateDefinitionError();
      return submitted;
    },
    async uploadTemplateSample(credentials, input) {
      return adapter(credentials).uploadTemplateSample(input);
    },
    async sendTest(credentials, message) {
      if (!options.allowLive)
        return { success: false, errorCode: "LIVE_DISABLED" };
      try {
        const result = await adapter(credentials).sendTemplate({
          recipient: message.recipient,
          template: { name: message.templateName, language: message.language },
          requireStaticBody: true,
        });
        return { success: true, errorCode: null, ...result };
      } catch (error) {
        return {
          success: false,
          errorCode:
            error instanceof CloudWhatsappTemplateUnavailableError
              ? "TEMPLATE_UNAVAILABLE"
              : "PROVIDER_UNAVAILABLE",
        };
      }
    },
  };
}
