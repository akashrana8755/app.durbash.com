import type { MessageTemplate } from "./types";

export const isSimulatorTemplate = (template: MessageTemplate) =>
  template.name.startsWith("simulator_");
export const templateStatusLabel = (template: MessageTemplate) =>
  template.status === "Approved" && isSimulatorTemplate(template)
    ? "Simulator ready"
    : template.status;
