import type { Dispatch, SetStateAction } from "react";
import type { AgentDocument } from "./agent-json";

export const loanProducts = [
  "Home loan",
  "Personal loan",
  "Business loan",
  "Vehicle loan",
  "Education loan",
  "Loan against property",
] as const;
export type LoanProduct = (typeof loanProducts)[number];
export const applicationStages = [
  "New enquiry",
  "Interested",
  "Documents pending",
  "Application submitted",
  "Under review",
  "Approved",
  "Disbursed",
  "Closed",
] as const;
export type ApplicationStage = (typeof applicationStages)[number];
export type Page =
  | "Dashboard"
  | "Daily work"
  | "Inbox"
  | "CRM"
  | "Campaigns"
  | "Funnels"
  | "AI Agents"
  | "Templates"
  | "Library"
  | "Database"
  | "Profile"
  | "Settings";
export interface Contact {
  id: string;
  name: string;
  phone: string;
  city: string;
  language: string;
  group: string;
  consent: "Opted in" | "Opted out" | "Unknown";
  owner: string;
  email?: string;
  state?: string;
  occupation?: string;
  employer?: string;
}
export type ClosureOutcome =
  "Disbursed" | "Declined" | "Withdrawn" | "Not interested";
export interface ApplicationDetails {
  purpose?: string;
  tenureMonths?: number;
  monthlyIncome?: number;
  existingEmi?: number;
  employmentMonths?: number;
  creditScore?: number;
  notes?: string;
  nextAction?: string;
  propertyLocation?: string;
  propertyValue?: number;
  downPayment?: number;
  businessType?: string;
  yearsInBusiness?: number;
  annualTurnover?: number;
  vehicleType?: string;
  vehiclePrice?: number;
  vehicleCondition?: "New" | "Used";
  institution?: string;
  course?: string;
  studyCountry?: string;
  estimatedFees?: number;
  propertyType?: string;
  outstandingLoan?: number;
}
export interface LoanApplication {
  id: string;
  contactId: string;
  product: LoanProduct;
  amount: number;
  stage: ApplicationStage;
  stageEnteredAt?: string;
  lender: string;
  documents: { name: string; received: boolean; verified?: boolean }[];
  details?: ApplicationDetails;
  closure?: {
    outcome: ClosureOutcome;
    reason: string;
    closedAt: string;
    previousStage: ApplicationStage;
  };
  lifecycleHistory?: {
    type: "closed" | "reopened";
    at: string;
    reason: string;
    outcome?: ClosureOutcome;
    stage: ApplicationStage;
  }[];
}
export interface CampaignLead {
  contactId: string;
  applicationId?: string;
  delivery: "Pending" | "Delivered" | "Read" | "Failed";
  replied: boolean;
}
export interface Campaign {
  id: string;
  name: string;
  product: LoanProduct;
  objective: string;
  status: "Draft" | "Scheduled" | "Active" | "Paused" | "Completed";
  agentId: string;
  owner: string;
  audience: string;
  leads: CampaignLead[];
  documentIds: string[];
  funnelId: string;
  templateId: string;
  schedule: string;
  createdAt: string;
}
export interface Agent {
  id: string;
  name: string;
  role: string;
  initials: string;
  active: boolean;
  languages: string[];
  handoff: string;
  configuration?: {
    document: AgentDocument;
    fileName: string;
    importedAt: string;
    revision: number;
  };
}
export interface MessageTemplate {
  id: string;
  name: string;
  language: string;
  category: "Marketing" | "Utility";
  status:
    | "Draft"
    | "Pending"
    | "Approved"
    | "Rejected"
    | "Paused"
    | "Disabled"
    | "Deleted"
    | "In appeal";
  body: string;
  header?: {
    format: "TEXT" | "IMAGE" | "VIDEO" | "DOCUMENT";
    text?: string;
    exampleHandle?: string;
    mediaUrl?: string;
    filename?: string;
  };
  footer?: string;
  buttons?: {
    type: "QUICK_REPLY" | "URL" | "PHONE_NUMBER";
    text: string;
    url?: string;
    phoneNumber?: string;
  }[];
  variableMappings?: {
    component: "BODY" | "HEADER" | "BUTTON";
    buttonIndex?: number;
    parameter: string;
    source:
      | "contact.name"
      | "contact.phone"
      | "contact.email"
      | "contact.city"
      | "application.amount"
      | "application.lender"
      | "application.tenureMonths"
      | "campaign.name"
      | "campaign.product"
      | "campaign.owner"
      | "advisor.name"
      | "literal";
    sample: string;
    value?: string;
  }[];
  meta?: {
    id: string;
    wabaId: string;
    connectionId: string;
    lastCheckedAt: string;
    submittedAt?: string;
    rejectionReason?: string;
  };
}
export interface LibraryDocument {
  id: string;
  name: string;
  product: LoanProduct | "All products";
  purpose: "Agent reference" | "Customer handout";
  size: string;
  updatedAt: string;
}
export interface Funnel {
  id: string;
  name: string;
  product: LoanProduct;
  stages: ApplicationStage[];
  readyForAdvisorStage?: ApplicationStage;
  followUps?: Partial<Record<ApplicationStage, StageFollowUp>>;
}
export interface FollowUpStep {
  id: string;
  templateId: string;
  language: string;
  delay: number;
  unit: "hours" | "days";
}
export interface StageFollowUp {
  enabled: boolean;
  steps: FollowUpStep[];
  sendingWindow: {
    start: string;
    end: string;
    days: number[];
  };
  afterLast: {
    action: "task" | "stop";
    delay: number;
    unit: "hours" | "days";
  };
}
export interface WorkTask {
  id: string;
  contactId: string;
  applicationId: string;
  title: string;
  kind: "Reply needed" | "Follow-up" | "Documents";
  due: string;
  completed: boolean;
}
export interface ConversationMessage {
  id: string;
  contactId: string;
  text: string;
  direction: "inbound" | "outbound" | "note";
  sender: string;
  at: string;
  templateId?: string;
  deliveryStatus?: "sent" | "delivered" | "read" | "failed";
  deliveryUpdatedAt?: string;
  channel?: "whap" | "whatsapp-cloud";
  documentAttachment?: {
    libraryDocumentId: string;
    fileName: string;
    mimeType: string;
    byteSize: number;
  };
}
export interface LoanData {
  version: 1;
  contacts: Contact[];
  applications: LoanApplication[];
  campaigns: Campaign[];
  agents: Agent[];
  templates: MessageTemplate[];
  documents: LibraryDocument[];
  funnels: Funnel[];
  tasks: WorkTask[];
  messages: ConversationMessage[];
}
export interface WorkspacePageProps {
  data: LoanData;
  onChange: Dispatch<SetStateAction<LoanData>>;
  onOpenContact: (id: string, applicationId?: string) => void;
  onNavigate: (page: Page) => void;
}
export const formatINR = (amount: number) =>
  new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(amount);
export const compactINR = (amount: number) =>
  amount >= 10000000
    ? `₹${(amount / 10000000).toFixed(1)} Cr`
    : amount >= 100000
      ? `₹${(amount / 100000).toFixed(1)} L`
      : formatINR(amount);
export const initials = (name: string) =>
  name
    .split(" ")
    .slice(0, 2)
    .map((part) => part[0])
    .join("");
export const makeId = () => crypto.randomUUID();
