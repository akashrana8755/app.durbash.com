import { useMemo, useState, type FormEvent } from "react";
import { Avatar, Badge, EmptyState, Icon, PageHeader } from "./ui";
import {
  applicationStages,
  compactINR,
  formatINR,
  loanProducts,
  makeId,
  type ApplicationStage,
  type Contact,
  type WorkspacePageProps,
} from "./types";
import "./OperationsPages.css";
import { ApplicationExtraFields, CustomerProfile } from "./CustomerProfile";
import { parseApplicationDetails } from "./crm-details";
import { createLead } from "./campaign-leads";
import { NeedsHumanReply } from "./NeedsHumanReply";
import {
  activeApplicationStages,
  applicationOutcome,
  changeApplicationStage,
  isApplicationClosed,
} from "./application-lifecycle";

const getString = (fields: FormData, key: string, fallback = "") => {
  const value = fields.get(key);
  return typeof value === "string" ? value : fallback;
};
const stageTone = (
  stage: string,
): "orange" | "green" | "blue" | "red" | "neutral" =>
  stage === "Disbursed" || stage === "Approved"
    ? "green"
    : stage === "Closed"
      ? "neutral"
      : stage === "Documents pending"
        ? "orange"
        : "blue";
const ownerNames = (contacts: Contact[]) => [
  ...new Set(["Unassigned", ...contacts.map((contact) => contact.owner)]),
];
const dueLabel = (date: string) => {
  const parsed = new Date(date);
  return Number.isNaN(parsed.getTime())
    ? date
    : parsed.toLocaleDateString("en-IN", {
        day: "numeric",
        month: "short",
        timeZone: "Asia/Kolkata",
      });
};

export function DashboardPage({
  data,
  onNavigate,
  onOpenContact,
}: WorkspacePageProps) {
  const openTasks = data.tasks.filter((task) => !task.completed);
  const activeApplications = data.applications.filter(
    (application) => !["Disbursed", "Closed"].includes(application.stage),
  );
  const disbursed = data.applications.filter(
    (application) => application.stage === "Disbursed",
  );
  const pipelineValue = activeApplications.reduce(
    (sum, application) => sum + application.amount,
    0,
  );
  const stageCounts = applicationStages.map((stage) => ({
    stage,
    count: data.applications.filter(
      (application) => application.stage === stage,
    ).length,
  }));
  const maxStageCount = Math.max(1, ...stageCounts.map((item) => item.count));
  const productCounts = loanProducts
    .map((product) => ({
      product,
      count: data.applications.filter(
        (application) => application.product === product,
      ).length,
    }))
    .filter((item) => item.count > 0);
  return (
    <div className="op-page">
      <PageHeader
        eyebrow="YOUR WORKSPACE AT A GLANCE"
        title="Dashboard"
        description="Every conversation. Every lead. One clear view."
        action={
          <button
            className="ln-button ln-button-primary"
            onClick={() => onNavigate("Daily work")}
          >
            <Icon name="check" size={16} /> Open daily work
          </button>
        }
      />
      <div className="op-summary-band">
        <div className="op-summary-icon">
          <Icon name="messages" size={23} />
        </div>
        <div>
          <strong>Your next move, made clear.</strong>
          <p>
            {openTasks.length
              ? `${openTasks.length} open tasks need your team’s attention across WhatsApp conversations and leads.`
              : "Your work queue is clear. Keep conversations moving from your inbox."}
          </p>
        </div>
        <button
          className="ln-button-ghost op-arrow-action"
          aria-label="View work queue"
          onClick={() => onNavigate("Daily work")}
        >
          <Icon name="arrow-right" size={20} />
        </button>
      </div>
      <div className="ln-metrics op-metrics">
        <div className="ln-metric">
          <span className="op-metric-label">
            Active leads <Icon name="users" size={18} />
          </span>
          <strong>{activeApplications.length}</strong>
          <span className="ln-muted">
            Across{" "}
            {
              new Set(
                activeApplications.map((application) => application.product),
              ).size
            }{" "}
            loan products
          </span>
        </div>
        <div className="ln-metric">
          <span className="op-metric-label">
            Requested loan value <Icon name="arrow-up-right" size={18} />
          </span>
          <strong>{compactINR(pipelineValue)}</strong>
          <span className="ln-muted">Open lead amounts</span>
        </div>
        <div className="ln-metric">
          <span className="op-metric-label">
            Active campaigns <Icon name="megaphone" size={18} />
          </span>
          <strong>
            {
              data.campaigns.filter((campaign) => campaign.status === "Active")
                .length
            }
          </strong>
          <span className="ln-muted">
            {
              data.campaigns.filter(
                (campaign) => campaign.status === "Scheduled",
              ).length
            }{" "}
            scheduled to start
          </span>
        </div>
        <div className="ln-metric">
          <span className="op-metric-label">
            Recorded disbursals <Icon name="check" size={18} />
          </span>
          <strong>
            {compactINR(
              disbursed.reduce(
                (sum, application) => sum + application.amount,
                0,
              ),
            )}
          </strong>
          <span className="ln-muted">
            {disbursed.length} {disbursed.length === 1 ? "lead" : "leads"}{" "}
            marked disbursed
          </span>
        </div>
      </div>
      <div className="op-dashboard-grid">
        <section className="ln-panel op-funnel-panel">
          <div className="op-panel-heading">
            <div>
              <h2>Lead pipeline</h2>
              <p>Where your leads stand right now</p>
            </div>
            <Badge>{data.applications.length} leads</Badge>
          </div>
          <div className="op-stage-chart">
            {stageCounts.map(({ stage, count }) => (
              <div className="op-stage-row" key={stage}>
                <span>{stage}</span>
                <div className="op-stage-track">
                  <div
                    className={`op-stage-fill ${stage === "Disbursed" ? "op-stage-fill-green" : ""}`}
                    style={{ width: `${(count / maxStageCount) * 100}%` }}
                  />
                </div>
                <strong>{count}</strong>
              </div>
            ))}
          </div>
          <button
            className="ln-button-ghost op-panel-link"
            onClick={() => onNavigate("CRM")}
          >
            Explore CRM <Icon name="arrow-right" size={15} />
          </button>
        </section>
        <section className="ln-panel op-attention-panel">
          <div className="op-panel-heading">
            <div>
              <h2>Needs attention</h2>
              <p>A small nudge moves things forward</p>
            </div>
            <span className="op-count-bubble">{openTasks.length}</span>
          </div>
          {openTasks.length ? (
            <div className="op-attention-list">
              {openTasks.slice(0, 4).map((task) => {
                const contact = data.contacts.find(
                  (item) => item.id === task.contactId,
                );
                return (
                  <button
                    className="op-attention-row"
                    key={task.id}
                    onClick={() =>
                      onOpenContact(task.contactId, task.applicationId)
                    }
                  >
                    <Avatar name={contact?.name ?? "Customer"} small />
                    <span>
                      <strong>{contact?.name ?? "Customer"}</strong>
                      <span>{task.title}</span>
                    </span>
                    <Icon name="chevron-right" size={16} />
                  </button>
                );
              })}
            </div>
          ) : (
            <EmptyState
              title="All caught up"
              description="There are no open follow-ups in your queue."
            />
          )}
          <button
            className="ln-button-ghost op-panel-link"
            onClick={() => onNavigate("Daily work")}
          >
            View all tasks <Icon name="arrow-right" size={15} />
          </button>
        </section>
        <section className="ln-panel op-campaign-panel">
          <div className="op-panel-heading">
            <div>
              <h2>Recent campaigns</h2>
              <p>Your latest customer outreach</p>
            </div>
            <button
              className="ln-button-ghost"
              onClick={() => onNavigate("Campaigns")}
            >
              View all <Icon name="arrow-right" size={14} />
            </button>
          </div>
          {data.campaigns.length ? (
            <div className="op-campaign-list">
              {[...data.campaigns]
                .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
                .slice(0, 3)
                .map((campaign) => (
                  <button
                    className="op-campaign-row"
                    key={campaign.id}
                    onClick={() => onNavigate("Campaigns")}
                  >
                    <span className="op-campaign-icon">
                      <Icon name="megaphone" size={19} />
                    </span>
                    <span className="op-campaign-info">
                      <strong>{campaign.name}</strong>
                      <span>
                        {campaign.product} <span aria-hidden="true">·</span>{" "}
                        {campaign.leads.length} contacts
                      </span>
                    </span>
                    <Badge
                      tone={
                        campaign.status === "Active"
                          ? "green"
                          : campaign.status === "Draft"
                            ? "neutral"
                            : "blue"
                      }
                    >
                      {campaign.status}
                    </Badge>
                  </button>
                ))}
            </div>
          ) : (
            <EmptyState
              title="Your first campaign starts here"
              description="Bring an audience, an agent, and a loan product together."
              action={
                <button
                  className="ln-button-secondary"
                  onClick={() => onNavigate("Campaigns")}
                >
                  Go to campaigns
                </button>
              }
            />
          )}
        </section>
        <section className="ln-panel op-product-panel">
          <div className="op-panel-heading">
            <div>
              <h2>Loan products</h2>
              <p>Leads by product</p>
            </div>
          </div>
          {productCounts.length ? (
            <div className="op-product-list">
              {productCounts.map(({ product, count }, index) => (
                <div className="op-product-row" key={product}>
                  <span
                    className={`op-product-dot op-product-dot-${index % 6}`}
                  />
                  <span>{product}</span>
                  <strong>{count}</strong>
                  <span className="ln-muted">
                    {Math.round((count / data.applications.length) * 100)}%
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState
              title="No leads yet"
              description="Add a campaign lead in CRM to see your product mix."
            />
          )}
        </section>
      </div>
    </div>
  );
}

export function DailyWorkPage({
  data,
  onChange,
  onOpenContact,
}: WorkspacePageProps) {
  const [owner, setOwner] = useState("All owners");
  const [kind, setKind] = useState("All work");
  const [completed, setCompleted] = useState(false);
  const [search, setSearch] = useState("");
  const pending = data.tasks.filter((task) => !task.completed);
  const displayed = data.tasks
    .filter((task) => {
      const contact = data.contacts.find((item) => item.id === task.contactId);
      return (
        task.completed === completed &&
        (owner === "All owners" || contact?.owner === owner) &&
        (kind === "All work" || task.kind === kind) &&
        `${contact?.name} ${contact?.phone} ${task.title}`
          .toLowerCase()
          .includes(search.toLowerCase())
      );
    })
    .sort((a, b) => a.due.localeCompare(b.due));
  const toggleTask = (id: string) =>
    onChange((current) => ({
      ...current,
      tasks: current.tasks.map((task) =>
        task.id === id ? { ...task, completed: !task.completed } : task,
      ),
    }));
  return (
    <div className="op-page">
      <PageHeader
        eyebrow="MAKE EVERY FOLLOW-UP COUNT"
        title="Daily work"
        description="Conversations that need your team, followed by your task list."
      />
      <NeedsHumanReply data={data} onOpen={onOpenContact} />
      <div className="op-work-metrics">
        {[
          {
            label: "Open tasks",
            value: pending.length,
            kind: "All work",
            icon: "check",
          },
          {
            label: "Reply tasks",
            value: pending.filter((task) => task.kind === "Reply needed")
              .length,
            kind: "Reply needed",
            icon: "messages",
          },
          {
            label: "Follow-ups",
            value: pending.filter((task) => task.kind === "Follow-up").length,
            kind: "Follow-up",
            icon: "clock",
          },
          {
            label: "Document requests",
            value: pending.filter((task) => task.kind === "Documents").length,
            kind: "Documents",
            icon: "file",
          },
        ].map((metric) => (
          <button
            className={`ln-panel op-work-metric ${kind === metric.kind && !completed ? "is-selected" : ""}`}
            key={metric.label}
            onClick={() => {
              setKind(metric.kind);
              setCompleted(false);
            }}
          >
            <span className="op-work-metric-icon">
              <Icon name={metric.icon} size={18} />
            </span>
            <span>
              {metric.label}
              <strong>{metric.value}</strong>
            </span>
          </button>
        ))}
      </div>
      <section className="ln-panel op-work-panel">
        <div className="op-work-header">
          <div className="ln-tabs" role="tablist" aria-label="Task status">
            <button
              className={`ln-tab ${!completed ? "is-active" : ""}`}
              role="tab"
              aria-selected={!completed}
              onClick={() => setCompleted(false)}
            >
              To do <span>{pending.length}</span>
            </button>
            <button
              className={`ln-tab ${completed ? "is-active" : ""}`}
              role="tab"
              aria-selected={completed}
              onClick={() => setCompleted(true)}
            >
              Completed <span>{data.tasks.length - pending.length}</span>
            </button>
          </div>
        </div>
        <div className="ln-toolbar op-toolbar">
          <label className="op-search">
            <Icon name="search" size={17} />
            <input
              aria-label="Search work queue"
              placeholder="Search customer or task…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </label>
          <select
            aria-label="Filter tasks by owner"
            value={owner}
            onChange={(event) => setOwner(event.target.value)}
          >
            <option>All owners</option>
            {ownerNames(data.contacts).map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
          <select
            aria-label="Filter task type"
            value={kind}
            onChange={(event) => setKind(event.target.value)}
          >
            <option>All work</option>
            <option>Reply needed</option>
            <option>Follow-up</option>
            <option>Documents</option>
          </select>
        </div>
        {displayed.length ? (
          <div className="op-task-list">
            {displayed.map((task) => {
              const contact = data.contacts.find(
                (item) => item.id === task.contactId,
              );
              const application = data.applications.find(
                (item) => item.id === task.applicationId,
              );
              return (
                <article
                  className={`op-task-row ${task.completed ? "is-completed" : ""}`}
                  key={task.id}
                >
                  <button
                    className={`op-complete-toggle ${task.completed ? "is-checked" : ""}`}
                    aria-label={`${task.completed ? "Reopen" : "Complete"} ${task.title} for ${contact?.name ?? "customer"}`}
                    title={task.completed ? "Reopen task" : "Mark complete"}
                    onClick={() => toggleTask(task.id)}
                  >
                    {task.completed && <Icon name="check" size={14} />}
                  </button>
                  <Avatar name={contact?.name ?? "Customer"} small />
                  <div className="op-task-main">
                    <button
                      className="op-text-button"
                      onClick={() =>
                        onOpenContact(task.contactId, task.applicationId)
                      }
                    >
                      {contact?.name ?? "Customer"}
                    </button>
                    <p>{task.title}</p>
                    <div className="op-task-meta">
                      <span>{application?.product ?? "General enquiry"}</span>
                      <span>{contact?.owner ?? "Unassigned"}</span>
                    </div>
                  </div>
                  <div className="op-task-context">
                    <Badge
                      tone={
                        task.kind === "Reply needed"
                          ? "orange"
                          : task.kind === "Documents"
                            ? "blue"
                            : "neutral"
                      }
                    >
                      {task.kind}
                    </Badge>
                    <span className="ln-muted">Due {dueLabel(task.due)}</span>
                  </div>
                  <button
                    className="ln-button-secondary op-task-open"
                    onClick={() =>
                      onOpenContact(task.contactId, task.applicationId)
                    }
                  >
                    <Icon name="messages" size={15} /> Open chat
                  </button>
                </article>
              );
            })}
          </div>
        ) : (
          <EmptyState
            title={
              completed ? "No completed tasks here" : "Your queue is clear"
            }
            description={
              owner !== "All owners" || kind !== "All work" || search
                ? "Try changing the filters to see more tasks."
                : completed
                  ? "Tasks you complete will appear here. You can reopen them anytime."
                  : "There are no open tasks to work on right now."
            }
          />
        )}
        <div className="op-list-footer">
          {displayed.length} {displayed.length === 1 ? "task" : "tasks"} shown{" "}
          <span>Completion is saved to this workspace</span>
        </div>
      </section>
    </div>
  );
}

export function CRMPage({
  data,
  onChange,
  onOpenContact,
  onNavigate,
}: WorkspacePageProps) {
  const [tab, setTab] = useState<"Contacts" | "Applications" | "Groups">(
    "Contacts",
  );
  const [search, setSearch] = useState("");
  const [product, setProduct] = useState("All products");
  const [stage, setStage] = useState("All stages");
  const [group, setGroup] = useState("All groups");
  const [form, setForm] = useState<"contact" | "application" | null>(null);
  const [profile, setProfile] = useState<{
    contactId: string;
    applicationId?: string;
  } | null>(null);
  const [applicationView, setApplicationView] = useState<
    "Active" | "Closed" | "All"
  >("Active");
  const [outcome, setOutcome] = useState("All outcomes");
  const [owner, setOwner] = useState("All advisors");
  const [campaignId, setCampaignId] = useState("");
  const [funnelId, setFunnelId] = useState("");
  const [closedFrom, setClosedFrom] = useState("");
  const [closedTo, setClosedTo] = useState("");
  const [newCampaignId, setNewCampaignId] = useState("");
  const availableCampaigns = data.campaigns.filter(
    (campaign) => campaign.status !== "Completed",
  );
  const newCampaign = availableCampaigns.find(
    (campaign) => campaign.id === newCampaignId,
  );
  const newFunnel = data.funnels.find(
    (funnel) => funnel.id === newCampaign?.funnelId,
  );
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const groups = [
    ...new Set(data.contacts.map((contact) => contact.group || "Ungrouped")),
  ].sort();
  const owners = ownerNames(data.contacts);
  const contactMatches = (contact: Contact) =>
    `${contact.name} ${contact.phone} ${contact.city} ${contact.owner} ${contact.email ?? ""} ${contact.state ?? ""}`
      .toLowerCase()
      .includes(search.toLowerCase()) &&
    (group === "All groups" || (contact.group || "Ungrouped") === group) &&
    (owner === "All advisors" || contact.owner === owner);
  const applicationMatches = (
    application: (typeof data.applications)[number],
  ) =>
    (product === "All products" || application.product === product) &&
    (stage === "All stages" || application.stage === stage);
  const contacts = data.contacts.filter(
    (contact) =>
      contactMatches(contact) &&
      ((product === "All products" && stage === "All stages") ||
        data.applications.some(
          (application) =>
            application.contactId === contact.id &&
            applicationMatches(application),
        )),
  );
  const applications = data.applications.filter(
    (application) =>
      applicationMatches(application) &&
      (applicationView === "All" ||
        isApplicationClosed(application) === (applicationView === "Closed")) &&
      (outcome === "All outcomes" ||
        (isApplicationClosed(application) &&
          applicationOutcome(application) === outcome)) &&
      (!campaignId ||
        data.campaigns.some(
          (campaign) =>
            campaign.id === campaignId &&
            campaign.leads.some(
              (lead) => lead.applicationId === application.id,
            ),
        )) &&
      (!funnelId ||
        data.campaigns.some(
          (campaign) =>
            campaign.funnelId === funnelId &&
            campaign.leads.some(
              (lead) => lead.applicationId === application.id,
            ),
        )) &&
      ((!closedFrom && !closedTo) ||
        Boolean(
          application.closure?.closedAt &&
          (!closedFrom ||
            Date.parse(application.closure.closedAt) >=
              Date.parse(`${closedFrom}T00:00:00+05:30`)) &&
          (!closedTo ||
            Date.parse(application.closure.closedAt) <
              Date.parse(`${closedTo}T00:00:00+05:30`) + 86_400_000),
        )) &&
      data.contacts.some(
        (contact) =>
          contact.id === application.contactId && contactMatches(contact),
      ),
  );
  const groupDetails = useMemo(
    () =>
      groups.map((name) => {
        const members = data.contacts.filter(
          (contact) => (contact.group || "Ungrouped") === name,
        );
        return {
          name,
          count: members.length,
          optedIn: members.filter((contact) => contact.consent === "Opted in")
            .length,
          applications: data.applications.filter((application) =>
            members.some((member) => member.id === application.contactId),
          ).length,
        };
      }),
    [data.contacts, data.applications, groups.join("|")],
  );
  const setContactOwner = (id: string, owner: string) =>
    onChange((current) => ({
      ...current,
      contacts: current.contacts.map((contact) =>
        contact.id === id ? { ...contact, owner } : contact,
      ),
    }));
  const openForm = (next: "contact" | "application") => {
    setForm(next);
    setError("");
    setNotice("");
    setNewCampaignId("");
  };
  const selectApplicationView = (next: "Active" | "Closed" | "All") => {
    setTab("Applications");
    setApplicationView(next);
    setStage("All stages");
    setOutcome("All outcomes");
    setClosedFrom("");
    setClosedTo("");
  };
  const addContact = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const digits = getString(fields, "phone", "").replace(/\D/g, "");
    const normalised = digits.length === 10 ? `91${digits}` : digits;
    if (!/^91[6-9]\d{9}$/.test(normalised)) {
      setError(
        "Enter a valid Indian mobile number: 10 digits or +91 followed by 10 digits.",
      );
      return;
    }
    if (
      data.contacts.some(
        (contact) =>
          contact.phone.replace(/\D/g, "").slice(-10) === normalised.slice(-10),
      )
    ) {
      setError(
        "A contact with this mobile number already exists. Search CRM to add another lead for that customer.",
      );
      return;
    }
    const name = getString(fields, "name", "").trim();
    if (!name) {
      setError("Enter the customer’s name.");
      return;
    }
    const contact: Contact = {
      id: makeId(),
      name,
      phone: `+${normalised}`,
      city: getString(fields, "city", "").trim(),
      language: getString(fields, "language", "Hindi"),
      group: getString(fields, "group", "").trim() || "Ungrouped",
      owner: getString(fields, "owner", "Unassigned"),
      consent: fields.get("consent") as Contact["consent"],
      email: getString(fields, "email").trim() || undefined,
      state: getString(fields, "state").trim() || undefined,
      occupation: getString(fields, "occupation").trim() || undefined,
      employer: getString(fields, "employer").trim() || undefined,
    };
    onChange((current) => ({
      ...current,
      contacts: [contact, ...current.contacts],
    }));
    setForm(null);
    setTab("Contacts");
    setSearch("");
    setProduct("All products");
    setStage("All stages");
    setGroup("All groups");
    setOwner("All advisors");
    setNotice(`${name} was added to your contacts.`);
  };
  const addApplication = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const amountText = getString(fields, "amount").trim();
    const amount = amountText ? Number(amountText) : 0;
    const contactId = getString(fields, "contactId", "");
    if (
      !Number.isFinite(amount) ||
      (amountText && amount <= 0) ||
      !data.contacts.some((contact) => contact.id === contactId)
    ) {
      setError(
        "Select a customer. If provided, the requested amount must be greater than ₹0.",
      );
      return;
    }
    try {
      const details = parseApplicationDetails(fields);
      onChange(
        createLead(data, getString(fields, "campaignId"), {
          id: makeId(),
          contactId,
          amount,
          lender: getString(fields, "lender").trim() || "Not assigned",
          details,
          now: new Date().toISOString(),
        }),
      );
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Check the lead details.",
      );
      return;
    }
    setForm(null);
    setTab("Applications");
    setSearch("");
    setProduct("All products");
    setStage("All stages");
    setGroup("All groups");
    setOwner("All advisors");
    setCampaignId("");
    setFunnelId("");
    selectApplicationView("Active");
    setNotice(
      `New lead added to ${newCampaign?.name}. Open the customer to manage their conversation.`,
    );
  };
  if (profile)
    return (
      <CustomerProfile
        key={`${profile.contactId}-${profile.applicationId ?? "customer"}`}
        data={data}
        onChange={onChange}
        onNavigate={onNavigate}
        contactId={profile.contactId}
        initialApplicationId={profile.applicationId}
        initialTab={profile.applicationId ? "Applications" : "Overview"}
        onClose={() => setProfile(null)}
        onOpenContact={(id, selectedId) => {
          setProfile(null);
          onOpenContact(id, selectedId);
        }}
      />
    );
  return (
    <div className="op-page">
      <PageHeader
        eyebrow="RELATIONSHIPS, WITH CONTEXT"
        title="CRM"
        description="One customer record. Each lead connected to a campaign."
        action={
          <div className="op-header-actions">
            <button
              className="ln-button-secondary"
              onClick={() => openForm("contact")}
            >
              <Icon name="plus" size={16} /> Add contact
            </button>
            <button
              className="ln-button ln-button-primary"
              disabled={!data.contacts.length}
              onClick={() => openForm("application")}
            >
              <Icon name="plus" size={16} /> New lead
            </button>
          </div>
        }
      />
      {notice && (
        <div role="status" className="op-notice">
          <Icon name="check" size={16} />
          <span>{notice}</span>
          <button
            aria-label="Dismiss notification"
            className="ln-button-ghost"
            onClick={() => setNotice("")}
          >
            <Icon name="x" size={15} />
          </button>
        </div>
      )}
      {form && (
        <section className="ln-panel op-create-panel">
          <div className="op-panel-heading">
            <div>
              <h2>{form === "contact" ? "Add a customer" : "Create a lead"}</h2>
              <p>
                {form === "contact"
                  ? "Keep a single record for each customer, across every campaign."
                  : "Choose a campaign and customer. The campaign supplies the loan product and sales funnel."}
              </p>
            </div>
            <button
              className="ln-button-ghost"
              aria-label="Close form"
              onClick={() => setForm(null)}
            >
              <Icon name="x" size={18} />
            </button>
          </div>
          <form
            key={form}
            onSubmit={form === "contact" ? addContact : addApplication}
            className="op-create-form"
          >
            <div className="ln-form-grid">
              {form === "contact" ? (
                <>
                  <label className="ln-field">
                    Full name
                    <input
                      name="name"
                      required
                      placeholder="Customer’s full name"
                      autoFocus
                    />
                  </label>
                  <label className="ln-field">
                    WhatsApp mobile number
                    <input
                      name="phone"
                      required
                      type="tel"
                      placeholder="+91 98765 43210"
                    />
                  </label>
                  <label className="ln-field">
                    City
                    <input name="city" placeholder="e.g. Mumbai" />
                  </label>
                  <label className="ln-field">
                    Preferred language
                    <select name="language" defaultValue="Hindi">
                      {[
                        "Hindi",
                        "English",
                        "Marathi",
                        "Gujarati",
                        "Tamil",
                        "Telugu",
                        "Kannada",
                        "Malayalam",
                        "Bengali",
                        "Punjabi",
                      ].map((language) => (
                        <option key={language}>{language}</option>
                      ))}
                    </select>
                  </label>
                  <label className="ln-field">
                    Customer group
                    <input
                      name="group"
                      list="crm-group-options"
                      placeholder="e.g. Home loan enquiries"
                    />
                    <datalist id="crm-group-options">
                      {groups.map((name) => (
                        <option key={name} value={name} />
                      ))}
                    </datalist>
                  </label>
                  <label className="ln-field">
                    Assigned owner
                    <select name="owner" defaultValue="Unassigned">
                      {owners.map((name) => (
                        <option key={name}>{name}</option>
                      ))}
                    </select>
                  </label>
                  <label className="ln-field">
                    WhatsApp consent
                    <select name="consent" defaultValue="Unknown">
                      <option>Unknown</option>
                      <option>Opted in</option>
                      <option>Opted out</option>
                    </select>
                    <small>
                      Record “Opted in” only when the customer has given
                      permission.
                    </small>
                  </label>
                </>
              ) : (
                <>
                  <label className="ln-field">
                    Campaign
                    <select
                      name="campaignId"
                      aria-label="Campaign"
                      required
                      value={newCampaignId}
                      onChange={(event) => {
                        setNewCampaignId(event.target.value);
                        setError("");
                      }}
                    >
                      <option disabled value="">
                        Select a campaign
                      </option>
                      {availableCampaigns.map((campaign) => (
                        <option value={campaign.id} key={campaign.id}>
                          {campaign.name}
                        </option>
                      ))}
                    </select>
                    <small>Every new lead belongs to one campaign.</small>
                  </label>
                  <label className="ln-field">
                    Customer
                    <select name="contactId" required defaultValue="">
                      <option disabled value="">
                        Select an existing customer
                      </option>
                      {data.contacts.map((contact) => (
                        <option value={contact.id} key={contact.id}>
                          {contact.name} · {contact.phone}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="ln-field">
                    Loan product
                    <input
                      readOnly
                      value={newCampaign?.product ?? ""}
                      placeholder="Select a campaign first"
                    />
                  </label>
                  <label className="ln-field">
                    Sales funnel
                    <input
                      readOnly
                      value={newFunnel?.name ?? ""}
                      placeholder="Selected by the campaign"
                    />
                  </label>
                  <label className="ln-field">
                    Requested amount (₹)
                    <input
                      name="amount"
                      aria-label="Requested amount (₹)"
                      type="number"
                      min="1"
                      step="1"
                      placeholder="e.g. 500000"
                    />
                    <small>Optional · add the amount when known</small>
                  </label>
                  <label className="ln-field">
                    Lender <span className="ln-muted">Optional</span>
                    <input name="lender" placeholder="Add lender when known" />
                  </label>
                </>
              )}
            </div>
            {form === "contact" ? (
              <details className="op-optional-fields">
                <summary>
                  Additional customer information <span>Optional</span>
                </summary>
                <div className="ln-form-grid">
                  <label className="ln-field">
                    Email
                    <input
                      name="email"
                      type="email"
                      maxLength={254}
                      placeholder="customer@example.com"
                    />
                  </label>
                  <label className="ln-field">
                    State
                    <input
                      name="state"
                      maxLength={100}
                      placeholder="e.g. Maharashtra"
                    />
                  </label>
                  <label className="ln-field">
                    Occupation
                    <input
                      name="occupation"
                      maxLength={120}
                      placeholder="e.g. Salaried, self-employed, student"
                    />
                  </label>
                  <label className="ln-field">
                    Employer or business name
                    <input
                      name="employer"
                      maxLength={160}
                      placeholder="Add when known"
                    />
                  </label>
                </div>
              </details>
            ) : newCampaign ? (
              <ApplicationExtraFields product={newCampaign.product} />
            ) : null}
            {form === "application" && !availableCampaigns.length && (
              <div className="op-notice" role="status">
                <span>Create a campaign before adding a lead.</span>
                <button
                  type="button"
                  className="ln-button-secondary"
                  onClick={() => onNavigate("Campaigns")}
                >
                  Go to campaigns
                </button>
              </div>
            )}
            {error && (
              <p className="op-form-error" role="alert">
                {error}
              </p>
            )}
            <div className="op-form-actions">
              <button
                className="ln-button-secondary"
                type="button"
                onClick={() => setForm(null)}
              >
                Cancel
              </button>
              <button
                className="ln-button ln-button-primary"
                type="submit"
                disabled={form === "application" && !availableCampaigns.length}
              >
                {form === "contact" ? "Save customer" : "Create lead"}
              </button>
            </div>
          </form>
        </section>
      )}
      <div className="op-crm-summary" aria-label="Lead overview">
        {(["Active", "Closed", "All"] as const).map((view) => (
          <button
            key={view}
            className={`ln-panel op-crm-summary-item ${tab === "Applications" && applicationView === view ? "is-selected" : ""}`}
            onClick={() => selectApplicationView(view)}
          >
            <span>
              <Icon
                name={
                  view === "Active"
                    ? "briefcase"
                    : view === "Closed"
                      ? "check"
                      : "folder"
                }
                size={18}
              />
              {view} leads
            </span>
            <strong>
              {
                data.applications.filter(
                  (application) =>
                    view === "All" ||
                    isApplicationClosed(application) === (view === "Closed"),
                ).length
              }
            </strong>
          </button>
        ))}
      </div>
      <section className="ln-panel op-crm-panel">
        <div className="op-crm-header">
          <div className="ln-tabs" role="tablist" aria-label="CRM views">
            {(["Contacts", "Applications", "Groups"] as const).map((item) => (
              <button
                className={`ln-tab ${tab === item ? "is-active" : ""}`}
                role="tab"
                aria-selected={tab === item}
                key={item}
                onClick={() => setTab(item)}
              >
                {item === "Applications" ? "Leads" : item}
                <span>
                  {item === "Contacts"
                    ? data.contacts.length
                    : item === "Applications"
                      ? data.applications.length
                      : groups.length}
                </span>
              </button>
            ))}
          </div>
        </div>
        {tab === "Applications" && (
          <div className="op-application-views">
            <div className="ln-tabs" role="tablist" aria-label="Lead status">
              {(["Active", "Closed", "All"] as const).map((view) => (
                <button
                  key={view}
                  role="tab"
                  aria-selected={applicationView === view}
                  className={`ln-tab ${applicationView === view ? "is-active" : ""}`}
                  onClick={() => selectApplicationView(view)}
                >
                  {view}
                </button>
              ))}
            </div>
            <p>
              {applicationView === "Closed"
                ? "Completed and closed leads, with their outcomes and history."
                : applicationView === "Active"
                  ? "Every ongoing enquiry, including approved loans awaiting disbursement."
                  : "All leads, across their full history."}
            </p>
          </div>
        )}
        {tab !== "Groups" && (
          <div className="ln-toolbar op-toolbar">
            <label className="op-search">
              <Icon name="search" size={17} />
              <input
                aria-label="Search CRM"
                placeholder="Search name, phone, email or city…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </label>
            <select
              aria-label="Filter by loan product"
              value={product}
              onChange={(event) => setProduct(event.target.value)}
            >
              <option>All products</option>
              {loanProducts.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
            <select
              aria-label="Filter by lead stage"
              value={stage}
              onChange={(event) => setStage(event.target.value)}
            >
              <option>All stages</option>
              {applicationStages.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
            <select
              aria-label="Filter by customer group"
              value={group}
              onChange={(event) => setGroup(event.target.value)}
            >
              <option>All groups</option>
              {groups.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
            <select
              aria-label="Filter by advisor"
              value={owner}
              onChange={(event) => setOwner(event.target.value)}
            >
              <option>All advisors</option>
              {owners.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </div>
        )}
        {tab === "Applications" && (
          <div className="ln-toolbar op-toolbar op-application-filters">
            <select
              aria-label="Filter by campaign"
              value={campaignId}
              onChange={(event) => setCampaignId(event.target.value)}
            >
              <option value="">All campaigns</option>
              {data.campaigns.map((campaign) => (
                <option value={campaign.id} key={campaign.id}>
                  {campaign.name}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by funnel"
              value={funnelId}
              onChange={(event) => setFunnelId(event.target.value)}
            >
              <option value="">All funnels</option>
              {data.funnels.map((funnel) => (
                <option value={funnel.id} key={funnel.id}>
                  {funnel.name}
                </option>
              ))}
            </select>
            {applicationView !== "Active" && (
              <>
                <select
                  aria-label="Filter by closure outcome"
                  value={outcome}
                  onChange={(event) => setOutcome(event.target.value)}
                >
                  {[
                    "All outcomes",
                    "Disbursed",
                    "Declined",
                    "Withdrawn",
                    "Not interested",
                    "Unspecified",
                  ].map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
                <label className="ln-field">
                  Closed from (IST)
                  <input
                    type="date"
                    value={closedFrom}
                    max={closedTo || undefined}
                    onChange={(event) => setClosedFrom(event.target.value)}
                  />
                </label>
                <label className="ln-field">
                  Closed to (IST)
                  <input
                    type="date"
                    value={closedTo}
                    min={closedFrom || undefined}
                    onChange={(event) => setClosedTo(event.target.value)}
                  />
                </label>
              </>
            )}
          </div>
        )}
        {tab === "Contacts" &&
          (contacts.length ? (
            <div className="ln-table-wrap">
              <table className="ln-table op-crm-table">
                <thead>
                  <tr>
                    <th>Customer</th>
                    <th>Leads</th>
                    <th>Group</th>
                    <th>WhatsApp consent</th>
                    <th>Owner</th>
                    <th>
                      <span className="op-sr-only">Action</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {contacts.map((contact) => {
                    const contactApplications = data.applications.filter(
                      (application) => application.contactId === contact.id,
                    );
                    return (
                      <tr key={contact.id}>
                        <td>
                          <div className="op-customer-cell">
                            <Avatar name={contact.name} small />
                            <div>
                              <button
                                className="op-text-button"
                                onClick={() =>
                                  setProfile({ contactId: contact.id })
                                }
                              >
                                {contact.name}
                              </button>
                              <span>
                                {contact.phone}{" "}
                                {contact.city && `· ${contact.city}`}
                              </span>
                            </div>
                          </div>
                        </td>
                        <td>
                          <strong className="op-cell-strong">
                            {contactApplications.length}{" "}
                            {contactApplications.length === 1
                              ? "lead"
                              : "leads"}
                          </strong>
                          <span className="op-cell-secondary">
                            {[
                              ...new Set(
                                contactApplications.map(
                                  (application) => application.product,
                                ),
                              ),
                            ].join(", ") || "No loan enquiry yet"}
                          </span>
                        </td>
                        <td>
                          <span className="op-group-label">
                            {contact.group || "Ungrouped"}
                          </span>
                        </td>
                        <td>
                          <Badge
                            tone={
                              contact.consent === "Opted in"
                                ? "green"
                                : contact.consent === "Opted out"
                                  ? "red"
                                  : "neutral"
                            }
                          >
                            {contact.consent}
                          </Badge>
                        </td>
                        <td>
                          <select
                            className="op-inline-select"
                            aria-label={`Owner for ${contact.name}`}
                            value={contact.owner}
                            onChange={(event) =>
                              setContactOwner(contact.id, event.target.value)
                            }
                          >
                            {owners.map((name) => (
                              <option key={name}>{name}</option>
                            ))}
                          </select>
                        </td>
                        <td>
                          <button
                            className="ln-button-ghost"
                            aria-label={`Open ${contact.name} conversation`}
                            onClick={() => onOpenContact(contact.id)}
                          >
                            <Icon name="messages" size={18} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState
              title="No customers found"
              description="Adjust your filters or add your first customer to get started."
              action={
                <button
                  className="ln-button-secondary"
                  onClick={() => openForm("contact")}
                >
                  Add contact
                </button>
              }
            />
          ))}
        {tab === "Applications" &&
          (applications.length ? (
            <div className="ln-table-wrap">
              <table className="ln-table op-crm-table">
                <thead>
                  <tr>
                    <th>Customer</th>
                    <th>Campaign</th>
                    <th>Loan product</th>
                    <th>Requested amount</th>
                    <th>Stage</th>
                    <th>Owner</th>
                    <th>Documents</th>
                    {applicationView !== "Active" && <th>Closure details</th>}
                    <th>
                      <span className="op-sr-only">Action</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {applications.map((application) => {
                    const contact = data.contacts.find(
                      (item) => item.id === application.contactId,
                    )!;
                    const linkedCampaigns = data.campaigns.filter((campaign) =>
                      campaign.leads.some(
                        (lead) => lead.applicationId === application.id,
                      ),
                    );
                    return (
                      <tr key={application.id}>
                        <td>
                          <div className="op-customer-cell">
                            <Avatar name={contact.name} small />
                            <div>
                              <button
                                className="op-text-button"
                                onClick={() =>
                                  setProfile({
                                    contactId: contact.id,
                                    applicationId: application.id,
                                  })
                                }
                              >
                                {contact.name}
                              </button>
                              <span>{contact.phone}</span>
                            </div>
                          </div>
                        </td>
                        <td>
                          <strong className="op-cell-strong">
                            {linkedCampaigns
                              .map((campaign) => campaign.name)
                              .join(", ") || "Unassigned campaign"}
                          </strong>
                          <span className="op-cell-secondary">
                            {linkedCampaigns
                              .map(
                                (campaign) =>
                                  data.funnels.find(
                                    (funnel) => funnel.id === campaign.funnelId,
                                  )?.name ?? "Funnel unavailable",
                              )
                              .join(", ")}
                          </span>
                        </td>
                        <td>
                          <strong className="op-cell-strong">
                            {application.product}
                          </strong>
                          <span className="op-cell-secondary">
                            {application.lender}
                          </span>
                        </td>
                        <td className="op-amount-cell">
                          {application.amount > 0
                            ? formatINR(application.amount)
                            : "Not provided"}
                        </td>
                        <td>
                          {isApplicationClosed(application) ? (
                            <div className="op-closed-stage">
                              <Badge
                                tone={
                                  application.stage === "Disbursed"
                                    ? "green"
                                    : "neutral"
                                }
                              >
                                {applicationOutcome(application)}
                              </Badge>
                              <button
                                className="op-text-button"
                                onClick={() =>
                                  setProfile({
                                    contactId: contact.id,
                                    applicationId: application.id,
                                  })
                                }
                              >
                                Review / reopen
                              </button>
                            </div>
                          ) : (
                            <select
                              className={`op-stage-select op-stage-${stageTone(application.stage)}`}
                              aria-label={`Stage for ${contact.name} ${application.product}`}
                              value={application.stage}
                              onChange={(event) => {
                                const nextStage = event.target
                                  .value as ApplicationStage;
                                onChange((current) => ({
                                  ...current,
                                  applications: current.applications.map(
                                    (item) =>
                                      item.id === application.id
                                        ? changeApplicationStage(
                                            item,
                                            nextStage,
                                          )
                                        : item,
                                  ),
                                }));
                              }}
                            >
                              {activeApplicationStages.map((item) => (
                                <option key={item}>{item}</option>
                              ))}
                            </select>
                          )}
                        </td>
                        <td>
                          <select
                            className="op-inline-select"
                            aria-label={`Owner for ${contact.name} ${application.product}`}
                            value={contact.owner}
                            onChange={(event) =>
                              setContactOwner(contact.id, event.target.value)
                            }
                          >
                            {owners.map((name) => (
                              <option key={name}>{name}</option>
                            ))}
                          </select>
                        </td>
                        <td>
                          <span className="op-document-count">
                            {
                              application.documents.filter(
                                (document) => document.received,
                              ).length
                            }
                            /{application.documents.length}
                          </span>
                        </td>
                        {applicationView !== "Active" && (
                          <td className="op-closure-cell">
                            {isApplicationClosed(application) ? (
                              <>
                                <strong className="op-cell-strong">
                                  {application.closure?.closedAt
                                    ? dueLabel(application.closure.closedAt)
                                    : "Date not recorded"}
                                </strong>
                                <span className="op-cell-secondary">
                                  {application.closure?.reason ||
                                    "Reason not recorded"}
                                </span>
                              </>
                            ) : (
                              <span className="ln-muted">Active lead</span>
                            )}
                          </td>
                        )}
                        <td>
                          <button
                            className="ln-button-ghost"
                            aria-label={`Open ${contact.name} lead`}
                            onClick={() =>
                              onOpenContact(contact.id, application.id)
                            }
                          >
                            <Icon name="arrow-right" size={17} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState
              title="No leads found"
              description="Try different filters or create a campaign lead for an existing customer."
              action={
                data.contacts.length ? (
                  <button
                    className="ln-button-secondary"
                    onClick={() => openForm("application")}
                  >
                    New lead
                  </button>
                ) : (
                  <button
                    className="ln-button-secondary"
                    onClick={() => openForm("contact")}
                  >
                    Add a customer first
                  </button>
                )
              }
            />
          ))}
        {tab === "Groups" && (
          <div className="op-groups-grid">
            {groupDetails.length ? (
              groupDetails.map((item) => (
                <button
                  className="op-group-card"
                  key={item.name}
                  onClick={() => {
                    setGroup(item.name);
                    setTab("Contacts");
                    setSearch("");
                    setProduct("All products");
                    setStage("All stages");
                  }}
                >
                  <span className="op-group-icon">
                    <Icon name="users" size={22} />
                  </span>
                  <h3>{item.name}</h3>
                  <p>
                    {item.count} {item.count === 1 ? "customer" : "customers"} ·{" "}
                    {item.applications} leads
                  </p>
                  <div>
                    <Badge tone="green">{item.optedIn} opted in</Badge>
                    <Icon name="arrow-right" size={17} />
                  </div>
                </button>
              ))
            ) : (
              <EmptyState
                title="Build your first customer group"
                description="Assign a group when adding a customer. Groups can become campaign audiences."
                action={
                  <button
                    className="ln-button-secondary"
                    onClick={() => openForm("contact")}
                  >
                    Add contact
                  </button>
                }
              />
            )}
          </div>
        )}
        <div className="op-list-footer">
          {tab === "Contacts"
            ? `${contacts.length} customers shown`
            : tab === "Applications"
              ? `${applications.length} leads shown`
              : `${groups.length} customer groups`}
          <span>
            {tab === "Applications"
              ? "Owner is shared across a customer’s leads"
              : tab === "Groups"
                ? "Select a group to view its customers"
                : "One customer can have a separate lead in each campaign"}
          </span>
        </div>
      </section>
    </div>
  );
}
