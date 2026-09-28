import {
  applicationOutcome,
  isApplicationClosed,
} from "./application-lifecycle";
import {
  applicationStages,
  loanProducts,
  type ApplicationStage,
  type Campaign,
  type Contact,
  type LoanApplication,
  type LoanData,
  type LoanProduct,
  type WorkTask,
} from "./types";

export interface DashboardModel {
  campaigns: Campaign[];
  applications: LoanApplication[];
  openApplications: LoanApplication[];
  closedApplications: LoanApplication[];
  pipelineValue: number;
  disbursedApplications: LoanApplication[];
  /** Requested loan amounts on disbursed leads, not verified payment totals. */
  disbursedRequestedValue: number;
  stages: { stage: ApplicationStage; count: number; amount: number }[];
  products: { product: LoanProduct; count: number; amount: number }[];
  tasks: WorkTask[];
  openTasks: WorkTask[];
  overdueTasks: WorkTask[];
  todayTasks: WorkTask[];
  undatedTasks: WorkTask[];
  documentGaps: {
    application: LoanApplication;
    contact: Contact;
    missing: number;
    unverified: number;
  }[];
  missingDocumentCount: number;
  pendingVerificationCount: number;
  campaignRows: {
    campaign: Campaign;
    openCount: number;
    closedCount: number;
    disbursedCount: number;
    /** Requested amount of open leads, consistent with pipelineValue. */
    requestedValue: number;
  }[];
}

const dayMilliseconds = 86_400_000;
const indiaOffset = 5.5 * 60 * 60 * 1_000;
const campaignPriority: Record<Campaign["status"], number> = {
  Active: 0,
  Scheduled: 1,
  Paused: 2,
  Draft: 3,
  Completed: 4,
};

function uniqueById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

function requestedAmount(application: LoanApplication): number {
  return Number.isFinite(application.amount) && application.amount > 0
    ? application.amount
    : 0;
}

function requestedTotal(applications: LoanApplication[]): number {
  return applications.reduce(
    (total, application) =>
      Math.min(Number.MAX_VALUE, total + requestedAmount(application)),
    0,
  );
}

/** Date-only due dates and timestamps without an offset mean India local time. */
export function taskDueTimestamp(due: string): number {
  const value = due.trim();
  const date = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NaN;
  const midnight = Date.parse(`${date}T00:00:00Z`);
  // Date.parse normalizes some impossible dates (for example February 30).
  if (
    !Number.isFinite(midnight) ||
    new Date(midnight).toISOString().slice(0, 10) !== date
  )
    return NaN;
  if (value === date) return midnight - indiaOffset;
  if (
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i.test(
      value,
    )
  )
    return NaN;
  return Date.parse(
    /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : `${value}+05:30`,
  );
}

function indiaDay(timestamp: number): number {
  return Math.floor((timestamp + indiaOffset) / dayMilliseconds);
}

function campaignApplications(
  campaign: Campaign,
  applicationsById: Map<string, LoanApplication>,
): LoanApplication[] {
  return uniqueById(
    campaign.leads.flatMap((lead) => {
      const application = lead.applicationId
        ? applicationsById.get(lead.applicationId)
        : undefined;
      return application && application.contactId === lead.contactId
        ? [application]
        : [];
    }),
  );
}

/** Uses workspace records only; a paginated message cache cannot establish totals. */
export function buildDashboardModel(
  data: LoanData,
  campaignId = "",
  now = Date.now(),
): DashboardModel {
  const allApplications = uniqueById(data.applications);
  const allApplicationsById = new Map(
    allApplications.map((application) => [application.id, application]),
  );
  const campaigns = uniqueById(data.campaigns).filter(
    (campaign) => !campaignId || campaign.id === campaignId,
  );
  const applications = campaignId
    ? uniqueById(
        campaigns.flatMap((campaign) =>
          campaignApplications(campaign, allApplicationsById),
        ),
      )
    : allApplications;
  const applicationsById = new Map(
    applications.map((application) => [application.id, application]),
  );
  const contactsById = new Map(
    data.contacts.map((contact) => [contact.id, contact]),
  );
  const openApplications = applications.filter(
    (application) => !isApplicationClosed(application),
  );
  const closedApplications = applications.filter(isApplicationClosed);
  const disbursedApplications = closedApplications.filter(
    (application) => applicationOutcome(application) === "Disbursed",
  );
  const tasks = uniqueById(data.tasks).filter((task) => {
    const application = applicationsById.get(task.applicationId);
    return (
      application?.contactId === task.contactId &&
      contactsById.has(task.contactId)
    );
  });
  const dueByTask = new Map(
    tasks.map((task) => [task.id, taskDueTimestamp(task.due)]),
  );
  const openTasks = tasks
    .filter((task) => !task.completed)
    .sort((left, right) => {
      const leftDue = dueByTask.get(left.id)!;
      const rightDue = dueByTask.get(right.id)!;
      const leftValid = Number.isFinite(leftDue);
      const rightValid = Number.isFinite(rightDue);
      if (leftValid !== rightValid) return leftValid ? -1 : 1;
      if (leftValid && leftDue !== rightDue) return leftDue - rightDue;
      return left.id.localeCompare(right.id, "en");
    });
  const today = indiaDay(now);
  const isOverdue = (task: WorkTask): boolean => {
    const due = dueByTask.get(task.id)!;
    if (!Number.isFinite(due)) return false;
    // A date-only deadline permits work throughout that India calendar day.
    // A timestamp is an exact deadline, including one earlier today.
    return /^\d{4}-\d{2}-\d{2}$/.test(task.due.trim())
      ? indiaDay(due) < today
      : due < now;
  };
  const documentGaps = openApplications.flatMap((application) => {
    const contact = contactsById.get(application.contactId);
    if (!contact) return [];
    const missing = application.documents.filter(
      (document) => !document.received,
    ).length;
    const unverified = application.documents.filter(
      (document) => document.received && !document.verified,
    ).length;
    return missing || unverified
      ? [{ application, contact, missing, unverified }]
      : [];
  });
  const campaignRows = campaigns
    .map((campaign) => {
      const leads = campaignApplications(campaign, allApplicationsById);
      const open = leads.filter((lead) => !isApplicationClosed(lead));
      const closed = leads.filter(isApplicationClosed);
      return {
        campaign,
        openCount: open.length,
        closedCount: closed.length,
        disbursedCount: closed.filter(
          (lead) => applicationOutcome(lead) === "Disbursed",
        ).length,
        requestedValue: requestedTotal(open),
      };
    })
    .sort((left, right) => {
      const statusOrder =
        campaignPriority[left.campaign.status] -
        campaignPriority[right.campaign.status];
      if (statusOrder) return statusOrder;
      const leftCreated = Date.parse(left.campaign.createdAt);
      const rightCreated = Date.parse(right.campaign.createdAt);
      const dateOrder =
        (Number.isFinite(rightCreated) ? rightCreated : 0) -
        (Number.isFinite(leftCreated) ? leftCreated : 0);
      return (
        dateOrder || left.campaign.id.localeCompare(right.campaign.id, "en")
      );
    });

  return {
    campaigns,
    applications,
    openApplications,
    closedApplications,
    pipelineValue: requestedTotal(openApplications),
    disbursedApplications,
    disbursedRequestedValue: requestedTotal(disbursedApplications),
    stages: applicationStages.map((stage) => {
      const matching = applications.filter((lead) => lead.stage === stage);
      return {
        stage,
        count: matching.length,
        amount: requestedTotal(matching),
      };
    }),
    products: loanProducts.flatMap((product) => {
      const matching = openApplications.filter(
        (lead) => lead.product === product,
      );
      return matching.length
        ? [
            {
              product,
              count: matching.length,
              amount: requestedTotal(matching),
            },
          ]
        : [];
    }),
    tasks,
    openTasks,
    overdueTasks: openTasks.filter(isOverdue),
    todayTasks: openTasks.filter(
      (task) => indiaDay(dueByTask.get(task.id)!) === today && !isOverdue(task),
    ),
    undatedTasks: openTasks.filter(
      (task) => !Number.isFinite(dueByTask.get(task.id)!),
    ),
    documentGaps,
    missingDocumentCount: documentGaps.reduce(
      (sum, gap) => sum + gap.missing,
      0,
    ),
    pendingVerificationCount: documentGaps.reduce(
      (sum, gap) => sum + gap.unverified,
      0,
    ),
    campaignRows,
  };
}
