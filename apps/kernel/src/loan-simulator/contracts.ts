import type { ActorContext } from "@durbash/shared";

export interface SimulatorMessageInput {
  commandId: string;
  leadId: string;
  text: string;
  attachment?: {
    fileName: string;
    mimeType: "application/pdf" | "image/png" | "image/jpeg";
    dataBase64: string;
  };
}
export interface SimulatorCommand {
  commandId: string;
  state: "PENDING" | "PROCESSING" | "DONE" | "FAILED" | "IGNORED";
  errorCode: string | null;
  resultReason: string | null;
}
export interface SimulatorState {
  enabled: true;
  campaigns: {
    id: string;
    name: string;
    status: string;
    enabled: boolean;
    registeredLeadCount: number;
  }[];
  leads: {
    id: string;
    contactId: string;
    name: string;
    phone: string;
    campaignId: string;
    campaignName: string;
    active: boolean;
  }[];
}
export interface SimulatorMessagesQuery {
  leadId: string;
  before?: string;
  limit?: string;
}
export interface SimulatorMessagesPage {
  messages: {
    id: string;
    direction: "inbound" | "outbound";
    text: string;
    at: string;
    sender: string;
    attachment?: {
      id: string;
      fileName: string;
      mimeType: string;
      byteSize: number;
      url: string;
    };
  }[];
  nextCursor: string | null;
}
export interface LoanSimulatorHttpService {
  state(actor: ActorContext): Promise<SimulatorState>;
  enableCampaign(
    actor: ActorContext,
    campaignId: string,
  ): Promise<SimulatorState>;
  enqueue(
    actor: ActorContext,
    input: SimulatorMessageInput,
  ): Promise<SimulatorCommand>;
  command(actor: ActorContext, commandId: string): Promise<SimulatorCommand>;
  listMessages(
    actor: ActorContext,
    query: SimulatorMessagesQuery,
  ): Promise<SimulatorMessagesPage>;
}
