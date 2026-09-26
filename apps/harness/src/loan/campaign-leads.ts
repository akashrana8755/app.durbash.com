import type {
  ApplicationDetails,
  ApplicationStage,
  Campaign,
  LoanData,
} from "./types";

export function initialCampaignStage(
  data: LoanData,
  campaign: Campaign,
): ApplicationStage {
  const funnel = data.funnels.find((item) => item.id === campaign.funnelId);
  if (!funnel || funnel.product !== campaign.product) {
    throw new Error(
      "Choose a campaign with a matching sales funnel for this lead.",
    );
  }
  const stage = funnel.stages.find(
    (item) => item !== "Disbursed" && item !== "Closed",
  );
  if (!stage) {
    throw new Error(
      "This campaign needs an active funnel stage before adding leads.",
    );
  }
  return stage;
}

export function createLead(
  data: LoanData,
  campaignId: string,
  values: {
    id: string;
    contactId: string;
    amount: number;
    lender: string;
    details?: ApplicationDetails;
    now: string;
  },
): LoanData {
  const campaign = data.campaigns.find((item) => item.id === campaignId);
  if (!campaign) throw new Error("Select a campaign for this lead.");
  if (campaign.status === "Completed") {
    throw new Error("Choose an open campaign to add a new lead.");
  }
  if (!data.contacts.some((contact) => contact.id === values.contactId)) {
    throw new Error("Select a customer for this lead.");
  }
  if (campaign.leads.some((lead) => lead.contactId === values.contactId)) {
    throw new Error("This customer already has a lead in this campaign.");
  }
  if (!values.id || data.applications.some((item) => item.id === values.id)) {
    throw new Error("This lead already exists. Please try again.");
  }
  if (!Number.isFinite(values.amount) || values.amount < 0) {
    throw new Error("Enter a valid requested amount for this lead.");
  }
  if (Number.isNaN(Date.parse(values.now))) {
    throw new Error("A valid creation date is required for this lead.");
  }
  const stage = initialCampaignStage(data, campaign);
  return {
    ...data,
    applications: [
      {
        id: values.id,
        contactId: values.contactId,
        product: campaign.product,
        amount: values.amount,
        lender: values.lender.trim() || "Not assigned",
        stage,
        stageEnteredAt: values.now,
        documents: [],
        details: values.details,
      },
      ...data.applications,
    ],
    campaigns: data.campaigns.map((item) =>
      item.id === campaign.id
        ? {
            ...item,
            leads: [
              ...item.leads,
              {
                contactId: values.contactId,
                applicationId: values.id,
                delivery: "Pending",
                replied: false,
              },
            ],
          }
        : item,
    ),
  };
}
