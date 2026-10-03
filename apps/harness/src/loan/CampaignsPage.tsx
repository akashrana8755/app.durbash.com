import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode,
} from "react";
import {
  applicationStages,
  compactINR,
  loanProducts,
  makeId,
  type Campaign,
  type Contact,
  type LibraryDocument,
  type LoanApplication,
  type LoanData,
  type LoanProduct,
  type WorkspacePageProps,
} from "./types";
import { Avatar, Badge, EmptyState, Icon, PageHeader } from "./ui";
import { importCampaignAudience, type AudienceImport } from "./campaigns-utils";
import { createLead, initialCampaignStage } from "./campaign-leads";
import { useWorkspaceActions } from "./WorkspaceActions";
import { campaignLaunchSummary } from "./outbound-api";
import { useCampaignLaunch } from "./useCampaignLaunch";
import { useStaff } from "./Staff";
import { templateStatusLabel } from "./template-status";
import {
  supportsTemplateLanguage,
  templateLanguageLabel,
} from "./template-language";
import { loanPageHref, useLoanLocation } from "./navigation";
import {
  CampaignConfiguration,
  CampaignScheduleDialog,
} from "./CampaignConfiguration";
import "./CampaignsPage.css";

const statusTone = (status: Campaign["status"]) =>
  status === "Active" || status === "Completed"
    ? "green"
    : status === "Scheduled"
      ? "blue"
      : status === "Paused"
        ? "orange"
        : "neutral";
const dateLabel = (date: string) =>
  !date || Number.isNaN(Date.parse(date))
    ? "Not scheduled"
    : new Intl.DateTimeFormat("en-IN", {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone: "Asia/Kolkata",
      }).format(new Date(date));
const rate = (numerator: number, denominator: number) =>
  denominator ? Math.round((numerator / denominator) * 100) : 0;
const personName = (owner: string) => owner || "Unassigned";
function campaignStats(campaign: Campaign, data: LoanData) {
  const applications = campaign.leads.flatMap((lead) => {
    const application = data.applications.find(
      (item) => item.id === lead.applicationId,
    );
    return application ? [application] : [];
  });
  return {
    total: campaign.leads.length,
    delivered: campaign.leads.filter(
      (lead) => lead.delivery === "Delivered" || lead.delivery === "Read",
    ).length,
    read: campaign.leads.filter((lead) => lead.delivery === "Read").length,
    replies: campaign.leads.filter((lead) => lead.replied).length,
    submitted: applications.filter((application) =>
      [
        "Application submitted",
        "Under review",
        "Approved",
        "Disbursed",
      ].includes(application.stage),
    ).length,
    disbursed: applications.filter(
      (application) => application.stage === "Disbursed",
    ).length,
    value: applications
      .filter((application) => application.stage === "Disbursed")
      .reduce((sum, application) => sum + application.amount, 0),
  };
}

export function CampaignsPage({
  data,
  onChange,
  onOpenContact,
  onNavigate,
}: WorkspacePageProps) {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("All campaigns");
  const [product, setProduct] = useState("All loan products");
  const location = useLoanLocation();
  const selectedId = location.params.get("campaign");
  const [wizard, setWizard] = useState(false);
  const [notice, setNotice] = useState("");
  const workspace = useWorkspaceActions();
  const [leadSearch, setLeadSearch] = useState("");
  const [stage, setStage] = useState("All stages");
  const [owner, setOwner] = useState("All owners");
  const [reply, setReply] = useState("All replies");
  const selected = data.campaigns.find(
    (campaign) => campaign.id === selectedId,
  );
  const staff = useStaff();
  const launch = useCampaignLaunch(
    workspace,
    selected,
    staff?.session.user.principalId ?? "",
  );
  const launching = launch.busy && launch.enabled;
  const openCampaign = (id: string) => {
    window.location.hash = loanPageHref("Campaigns", { campaign: id });
    setLeadSearch("");
    setStage("All stages");
    setOwner("All owners");
    setReply("All replies");
    setNotice("");
  };
  const list = data.campaigns.filter(
    (campaign) =>
      (status === "All campaigns" || campaign.status === status) &&
      (product === "All loan products" || campaign.product === product) &&
      `${campaign.name} ${campaign.owner} ${campaign.audience}`
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  const totalReplies = data.campaigns.reduce(
    (sum, campaign) => sum + campaignStats(campaign, data).replies,
    0,
  );
  const totalDelivered = data.campaigns.reduce(
    (sum, campaign) => sum + campaignStats(campaign, data).delivered,
    0,
  );
  const updateStatus = (campaign: Campaign, next: Campaign["status"]) => {
    onChange((current) => ({
      ...current,
      campaigns: current.campaigns.map((item) =>
        item.id === campaign.id ? { ...item, status: next } : item,
      ),
    }));
    setNotice(
      workspace?.capabilities
        ? `“${campaign.name}” is ${next.toLowerCase()}. Automated sending follows the campaign’s saved status.`
        : `“${campaign.name}” is ${next.toLowerCase()} in this workspace. No message was sent.`,
    );
  };

  let content: ReactNode;
  if (selected) {
    const stats = campaignStats(selected, data);
    const leads = selected.leads.flatMap((lead) => {
      const contact = data.contacts.find((item) => item.id === lead.contactId);
      const application = data.applications.find(
        (item) => item.id === lead.applicationId,
      );
      if (
        !contact ||
        (stage !== "All stages" &&
          (application?.stage ?? "New enquiry") !== stage) ||
        (owner !== "All owners" && contact.owner !== owner) ||
        (reply === "Replied" && !lead.replied) ||
        (reply === "Awaiting reply" && lead.replied) ||
        !`${contact.name} ${contact.phone} ${contact.city}`
          .toLowerCase()
          .includes(leadSearch.toLowerCase())
      )
        return [];
      return [{ lead, contact, application }];
    });
    const owners = [
      ...new Set(
        selected.leads
          .map(
            (lead) =>
              data.contacts.find((contact) => contact.id === lead.contactId)
                ?.owner,
          )
          .filter((name): name is string => !!name),
      ),
    ];
    content = (
      <>
        <button
          className="ln-button-ghost ln-campaign-back"
          onClick={() => {
            window.location.hash = loanPageHref("Campaigns");
          }}
        >
          <Icon name="arrow-left" size={16} /> All campaigns
        </button>
        <PageHeader
          eyebrow="CAMPAIGN OVERVIEW"
          title={selected.name}
          description={`${selected.product} · ${selected.audience} · Created ${dateLabel(selected.createdAt)}`}
          action={
            <div className="ln-campaign-actions">
              <Badge tone={statusTone(selected.status)}>
                {selected.status}
              </Badge>
              {(selected.status === "Draft" ||
                selected.status === "Scheduled" ||
                launch.commandId !== null ||
                launch.launch !== null) && (
                <button
                  className="ln-button ln-button-primary"
                  disabled={
                    launching ||
                    !launch.enabled ||
                    !launch.discovered ||
                    launch.denied
                  }
                  title={
                    launch.commandId || launch.launch
                      ? "Check the saved launch without submitting another request"
                      : workspace?.capabilities?.campaignLaunch
                        ? "Queue eligible leads for the opening template through the campaign’s connection"
                        : "Connect a workspace with outbound delivery to start this campaign"
                  }
                  onClick={launch.start}
                >
                  <Icon name="play" size={15} />{" "}
                  {launching
                    ? launch.discovered
                      ? "Checking launch…"
                      : "Checking previous launch…"
                    : launch.commandId !== null || launch.launch !== null
                      ? "Check launch"
                      : "Start campaign"}
                </button>
              )}
              {selected.status === "Active" ? (
                <button
                  className="ln-button-secondary"
                  disabled={launching || Boolean(workspace && !workspace.ready)}
                  onClick={() => updateStatus(selected, "Paused")}
                >
                  <Icon name="pause" size={15} /> Pause campaign
                </button>
              ) : selected.status === "Paused" ? (
                <button
                  className="ln-button ln-button-primary"
                  disabled={launching || Boolean(workspace && !workspace.ready)}
                  onClick={() => updateStatus(selected, "Active")}
                >
                  <Icon name="play" size={15} /> Resume campaign
                </button>
              ) : null}
            </div>
          }
        />
        {launch.enabled &&
          (launch.launch || launch.error || launch.commandId) && (
            <div
              className="ln-campaign-notice"
              role={launch.error ? "alert" : "status"}
              aria-label="Campaign launch status"
            >
              <div>
                {launch.error ? (
                  <p>{launch.error}</p>
                ) : launch.launch ? (
                  <p>{campaignLaunchSummary(launch.launch)}</p>
                ) : (
                  <p>
                    Submitting the campaign launch. No delivery has been
                    confirmed yet.
                  </p>
                )}
                {launch.error && launch.commandId && (
                  <p>
                    Request {launch.commandId} is retained. Checking its status
                    will not resend messages.
                  </p>
                )}
              </div>
              {launch.retryAvailable && !launch.denied && (
                <button
                  className="ln-button-secondary"
                  disabled={launch.busy}
                  onClick={launch.retry}
                >
                  Retry same launch request
                </button>
              )}
              {!launch.denied && (launch.error || launch.launch) && (
                <button
                  className="ln-button-secondary"
                  disabled={launch.busy}
                  onClick={launch.check}
                >
                  Refresh launch status
                </button>
              )}
            </div>
          )}
        <div className="ln-campaign-metrics">
          <Metric
            label="Audience"
            value={stats.total.toLocaleString("en-IN")}
            hint="Eligible campaign contacts"
            icon="users"
          />
          <Metric
            label="Delivered"
            value={stats.delivered.toLocaleString("en-IN")}
            hint={`${rate(stats.delivered, stats.total)}% delivery rate`}
            icon="check-check"
          />
          <Metric
            label="Replies"
            value={stats.replies.toLocaleString("en-IN")}
            hint={`${rate(stats.replies, stats.delivered)}% of delivered messages`}
            icon="message-circle"
          />
          <Metric
            label="Applications submitted"
            value={String(stats.submitted)}
            hint="Includes approved and disbursed"
            icon="file-text"
          />
          <Metric
            label="Disbursed"
            value={compactINR(stats.value)}
            hint={`${stats.disbursed} recorded disbursals`}
            icon="arrow-up-right"
          />
        </div>
        <CampaignConfiguration campaign={selected} data={data} />
        {location.params.get("view") === "schedule" && (
          <CampaignScheduleDialog
            campaign={selected}
            data={data}
            onClose={() => {
              window.location.hash = loanPageHref("Campaigns", {
                campaign: selected.id,
              });
            }}
          />
        )}
        <section className="ln-panel ln-campaign-leads">
          <div className="ln-campaign-section-head">
            <div>
              <h2>
                Campaign leads{" "}
                <span className="ln-count">{selected.leads.length}</span>
              </h2>
              <p className="ln-muted">
                Every conversation, with the lead context you need.
              </p>
            </div>
            <button
              className="ln-button-ghost"
              onClick={() => onNavigate("CRM")}
            >
              Open CRM <Icon name="arrow-up-right" size={16} />
            </button>
          </div>
          <div className="ln-toolbar ln-campaign-filters">
            <Search
              value={leadSearch}
              onChange={setLeadSearch}
              placeholder="Search name, phone or city"
              label="Search campaign leads"
            />
            <select
              aria-label="Filter leads by stage"
              value={stage}
              onChange={(event) => setStage(event.target.value)}
            >
              <option>All stages</option>
              {applicationStages.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
            <select
              aria-label="Filter leads by owner"
              value={owner}
              onChange={(event) => setOwner(event.target.value)}
            >
              <option>All owners</option>
              {owners.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
            <select
              aria-label="Filter leads by reply"
              value={reply}
              onChange={(event) => setReply(event.target.value)}
            >
              <option>All replies</option>
              <option>Replied</option>
              <option>Awaiting reply</option>
            </select>
          </div>
          {leads.length ? (
            <div className="ln-table-wrap">
              <table className="ln-table ln-campaign-table">
                <thead>
                  <tr>
                    <th>Customer</th>
                    <th>Lead stage</th>
                    <th>Loan amount</th>
                    <th>Delivery / reply</th>
                    <th>Owner</th>
                    <th>
                      <span className="ln-sr-only">Conversation</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {leads.map(({ lead, contact, application }) => (
                    <tr key={contact.id}>
                      <td>
                        <button
                          className="ln-customer-link"
                          onClick={() =>
                            onOpenContact(contact.id, lead.applicationId)
                          }
                        >
                          <Avatar name={contact.name} />
                          <span>
                            <strong>{contact.name}</strong>
                            <small>
                              {contact.phone} · {contact.city}
                            </small>
                          </span>
                        </button>
                      </td>
                      <td>
                        <Badge
                          tone={
                            application?.stage === "Disbursed" ||
                            application?.stage === "Approved"
                              ? "green"
                              : application?.stage === "Documents pending"
                                ? "orange"
                                : "neutral"
                          }
                        >
                          {application?.stage ?? "New enquiry"}
                        </Badge>
                      </td>
                      <td>
                        {application && application.amount > 0
                          ? compactINR(application.amount)
                          : "Not provided"}
                      </td>
                      <td>
                        <span
                          className={
                            lead.delivery === "Read"
                              ? "ln-campaign-read"
                              : "ln-muted"
                          }
                        >
                          {lead.delivery === "Read" ||
                          lead.delivery === "Delivered" ? (
                            <Icon name="check-check" size={14} />
                          ) : null}{" "}
                          {lead.delivery}
                        </span>
                        <small className="ln-table-subtext">
                          {lead.replied ? "Replied" : "Awaiting reply"}
                        </small>
                      </td>
                      <td>{personName(contact.owner)}</td>
                      <td>
                        <button
                          className="ln-button-ghost ln-campaign-chat-button"
                          aria-label={`Open WhatsApp conversation with ${contact.name}`}
                          onClick={() =>
                            onOpenContact(contact.id, lead.applicationId)
                          }
                        >
                          <Icon name="message-circle" size={17} /> Open chat
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState
              title="No leads match these filters"
              description="Try another name, lead stage, owner or reply status."
              action={
                <button
                  className="ln-button-secondary"
                  onClick={() => {
                    setLeadSearch("");
                    setStage("All stages");
                    setOwner("All owners");
                    setReply("All replies");
                  }}
                >
                  Clear filters
                </button>
              }
            />
          )}
          <div className="ln-campaign-table-footer">
            Showing {leads.length} of {selected.leads.length} leads{" "}
            <span>Click a customer to continue the conversation</span>
          </div>
        </section>
      </>
    );
  } else
    content = (
      <>
        <PageHeader
          eyebrow="REACH THE RIGHT CUSTOMERS"
          title="Campaigns"
          description="More meaningful conversations. More loan applications moving forward."
          action={
            <button
              className="ln-button ln-button-primary"
              onClick={() => setWizard(true)}
            >
              <Icon name="plus" size={17} /> Create campaign
            </button>
          }
        />
        <div className="ln-campaign-metrics ln-campaign-metrics-four">
          <Metric
            label="Total campaigns"
            value={String(data.campaigns.length).padStart(2, "0")}
            hint={`${data.campaigns.filter((item) => item.status === "Draft").length} drafts ready to shape`}
            icon="megaphone"
          />
          <Metric
            label="Active campaigns"
            value={String(
              data.campaigns.filter((item) => item.status === "Active").length,
            ).padStart(2, "0")}
            hint="Conversations in progress"
            icon="activity"
          />
          <Metric
            label="Customer replies"
            value={totalReplies.toLocaleString("en-IN")}
            hint={`${rate(totalReplies, totalDelivered)}% reply rate on delivered messages`}
            icon="message-circle"
          />
          <Metric
            label="Applications generated"
            value={String(
              data.campaigns.reduce(
                (sum, item) => sum + campaignStats(item, data).submitted,
                0,
              ),
            )}
            hint="Submitted or further along"
            icon="file-text"
          />
        </div>
        <section className="ln-panel ln-campaign-list">
          <div className="ln-campaign-section-head">
            <div>
              <h2>Your campaigns</h2>
              <p className="ln-muted">One channel. Every customer journey.</p>
            </div>
            <span className="ln-whatsapp-label">
              <Icon name="message-circle" size={15} /> WhatsApp
            </span>
          </div>
          <div
            className="ln-campaign-tabs"
            role="group"
            aria-label="Campaign status"
          >
            {[
              "All campaigns",
              "Active",
              "Scheduled",
              "Draft",
              "Paused",
              "Completed",
            ].map((item) => (
              <button
                key={item}
                className={`ln-campaign-tab ${status === item ? "is-active" : ""}`}
                aria-pressed={status === item}
                onClick={() => setStatus(item)}
              >
                {item}
                <span>
                  {item === "All campaigns"
                    ? data.campaigns.length
                    : data.campaigns.filter(
                        (campaign) => campaign.status === item,
                      ).length}
                </span>
              </button>
            ))}
          </div>
          <div className="ln-toolbar ln-campaign-filters">
            <Search
              value={search}
              onChange={setSearch}
              placeholder="Search campaigns"
              label="Search campaigns"
            />
            <select
              aria-label="Filter campaigns by loan product"
              value={product}
              onChange={(event) => setProduct(event.target.value)}
            >
              <option>All loan products</option>
              {loanProducts.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
            <span className="ln-campaign-result-count">
              {list.length} campaigns
            </span>
          </div>
          {list.length ? (
            <div className="ln-table-wrap">
              <table className="ln-table ln-campaign-table">
                <thead>
                  <tr>
                    <th>Campaign name</th>
                    <th>Status</th>
                    <th>Audience</th>
                    <th>Agent</th>
                    <th>Performance</th>
                    <th>Created</th>
                    <th>
                      <span className="ln-sr-only">View</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((campaign) => {
                    const stats = campaignStats(campaign, data);
                    const agent = data.agents.find(
                      (item) => item.id === campaign.agentId,
                    );
                    return (
                      <tr key={campaign.id}>
                        <td>
                          <button
                            className="ln-campaign-name"
                            onClick={() => openCampaign(campaign.id)}
                          >
                            <span
                              className={`ln-campaign-product-icon ln-product-${loanProducts.indexOf(campaign.product)}`}
                            >
                              <Icon
                                name={
                                  campaign.product === "Home loan"
                                    ? "home"
                                    : campaign.product === "Business loan"
                                      ? "briefcase"
                                      : "file-text"
                                }
                                size={20}
                              />
                            </span>
                            <span>
                              <strong>{campaign.name}</strong>
                              <small>{campaign.product}</small>
                            </span>
                          </button>
                        </td>
                        <td>
                          <Badge tone={statusTone(campaign.status)}>
                            {campaign.status}
                          </Badge>
                        </td>
                        <td>
                          <strong>{campaign.leads.length} contacts</strong>
                          <small className="ln-table-subtext">
                            {campaign.audience}
                          </small>
                        </td>
                        <td>
                          <span className="ln-campaign-agent">
                            <span className="ln-agent-dot" />
                            {agent?.name ?? "Unassigned"}
                          </span>
                          <small className="ln-table-subtext">
                            {campaign.owner}
                          </small>
                        </td>
                        <td>
                          <strong>{stats.replies} replies</strong>
                          <div className="ln-campaign-progress">
                            <span
                              style={{
                                width: `${rate(stats.replies, stats.total)}%`,
                              }}
                            />
                          </div>
                          <small className="ln-table-subtext">
                            {stats.submitted} applications
                          </small>
                        </td>
                        <td className="ln-muted">
                          {dateLabel(campaign.createdAt)}
                        </td>
                        <td>
                          <button
                            className="ln-button-ghost"
                            aria-label={`View campaign ${campaign.name}`}
                            onClick={() => openCampaign(campaign.id)}
                          >
                            <Icon name="arrow-right" size={18} />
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
              title="No campaigns found"
              description={
                search || product !== "All loan products"
                  ? "Try a different search or loan product."
                  : "Create a campaign to bring your next customer journey to life."
              }
              action={
                <button
                  className="ln-button-secondary"
                  onClick={() => {
                    setSearch("");
                    setProduct("All loan products");
                    setStatus("All campaigns");
                  }}
                >
                  Show all campaigns
                </button>
              }
            />
          )}
          <div className="ln-campaign-table-footer">
            Showing {list.length} of {data.campaigns.length} campaigns
            <span>All times are in IST</span>
          </div>
        </section>
        <div className="ln-campaign-guidance">
          <span className="ln-campaign-guidance-icon">
            <Icon name="sparkles" size={19} />
          </span>
          <div>
            <strong>A good conversation starts with the right audience.</strong>
            <p>
              Choose one loan product, a customer group with WhatsApp consent,
              and an agent that speaks their language.
            </p>
          </div>
        </div>
      </>
    );

  return (
    <div className="ln-campaign-page">
      {notice && (
        <div className="ln-campaign-notice" role="status">
          <Icon name="check" size={16} />
          {notice}
          <button
            aria-label="Dismiss notification"
            onClick={() => setNotice("")}
          >
            <Icon name="x" size={16} />
          </button>
        </div>
      )}
      {content}
      {wizard && (
        <CampaignWizard
          data={data}
          onClose={() => setWizard(false)}
          onSave={(campaign, contacts, documents, applications) => {
            onChange((current) => ({
              ...current,
              contacts: [
                ...current.contacts,
                ...contacts.filter(
                  (contact) =>
                    !current.contacts.some((item) => item.id === contact.id),
                ),
              ],
              documents: [...current.documents, ...documents],
              applications: [...applications, ...current.applications],
              campaigns: [campaign, ...current.campaigns],
            }));
            setWizard(false);
            openCampaign(campaign.id);
            setNotice(
              "Campaign draft saved to this workspace. No WhatsApp messages were sent.",
            );
          }}
        />
      )}
    </div>
  );
}

function Metric({
  label,
  value,
  hint,
  icon,
}: {
  label: string;
  value: string;
  hint: string;
  icon: string;
}) {
  return (
    <div className="ln-panel ln-campaign-metric">
      <div>
        <span>{label}</span>
        <Icon name={icon} size={18} />
      </div>
      <strong>{value}</strong>
      <small>{hint}</small>
    </div>
  );
}
function Search({
  value,
  onChange,
  placeholder,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label: string;
}) {
  return (
    <label className="ln-campaign-search">
      <Icon name="search" size={17} />
      <input
        value={value}
        aria-label={label}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
      {value && (
        <button
          type="button"
          aria-label={`Clear ${label.toLowerCase()}`}
          onClick={() => onChange("")}
        >
          <Icon name="x" size={14} />
        </button>
      )}
    </label>
  );
}

interface WizardProps {
  data: LoanData;
  onClose: () => void;
  onSave: (
    campaign: Campaign,
    contacts: Contact[],
    documents: LibraryDocument[],
    applications: LoanApplication[],
  ) => void;
}
function CampaignWizard({ data, onClose, onSave }: WizardProps) {
  const dialog = useRef<HTMLDivElement>(null);
  const [step, setStep] = useState(0);
  const [name, setName] = useState("");
  const [product, setProduct] = useState<LoanProduct>("Home loan");
  const [objective, setObjective] = useState("Generate new applications");
  const [source, setSource] = useState<"group" | "import">("group");
  const groups = [...new Set(data.contacts.map((contact) => contact.group))];
  const [group, setGroup] = useState(groups[0] ?? "");
  const [imported, setImported] = useState<AudienceImport | null>(null);
  const [importName, setImportName] = useState("");
  const [importBusy, setImportBusy] = useState(false);
  const owners = [
    ...new Set(data.contacts.map((contact) => contact.owner).filter(Boolean)),
  ];
  const [agentId, setAgentId] = useState(
    data.agents.find((agent) => agent.active)?.id ?? "",
  );
  const [owner, setOwner] = useState(owners[0] ?? "");
  const [documentIds, setDocumentIds] = useState<string[]>([]);
  const [uploads, setUploads] = useState<LibraryDocument[]>([]);
  const [uploadPurpose, setUploadPurpose] =
    useState<LibraryDocument["purpose"]>("Agent reference");
  const [funnelId, setFunnelId] = useState(
    data.funnels.find((funnel) => funnel.product === "Home loan")?.id ?? "",
  );
  const languages = [
    ...new Set(
      data.templates
        .filter((template) => template.status === "Approved")
        .map((template) => template.language),
    ),
  ];
  const [language, setLanguage] = useState(languages[0] ?? "English");
  const [templateId, setTemplateId] = useState(
    data.templates.find(
      (template) =>
        template.status === "Approved" &&
        template.language === (languages[0] ?? "English"),
    )?.id ?? "",
  );
  const [scheduleMode, setScheduleMode] = useState("later");
  const [schedule, setSchedule] = useState("");
  const [error, setError] = useState("");
  const selectedTemplate = data.templates.find(
    (template) => template.id === templateId,
  );
  const agent = data.agents.find((item) => item.id === agentId);
  const groupContacts = data.contacts.filter(
    (contact) => contact.group === group,
  );
  const eligibleIds =
    source === "group"
      ? groupContacts
          .filter((contact) => contact.consent === "Opted in")
          .map((contact) => contact.id)
      : (imported?.eligibleIds ?? []);
  const documents = [...data.documents, ...uploads].filter(
    (document) =>
      document.product === product || document.product === "All products",
  );
  const templates = data.templates.filter(
    (template) =>
      template.status === "Approved" && template.language === language,
  );
  const steps = [
    "Campaign",
    "Audience",
    "Agent & documents",
    "Message & schedule",
    "Review",
  ];
  const previewName =
    source === "group"
      ? groupContacts.find((contact) => eligibleIds.includes(contact.id))?.name
      : (imported?.contacts[0]?.name ??
        data.contacts.find((contact) => contact.id === eligibleIds[0])?.name);
  const preview = (
    selectedTemplate?.body ?? "Select a ready template to preview your message."
  )
    .replace(
      /\{\{\s*(1|name|customer_name)\s*\}\}/g,
      previewName?.split(" ")[0] ?? "Anita",
    )
    .replace(
      /\{\{\s*(2|loan_product|loan_type|product)\s*\}\}/g,
      product.toLowerCase(),
    );

  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.current?.focus();
    return () => {
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus();
    };
  }, []);
  useEffect(() => {
    dialog.current
      ?.querySelector<HTMLElement>(".ln-wizard-content h3")
      ?.focus();
  }, [step]);
  const validateStep = (target: number) => {
    if (target === 0 && (!name.trim() || !objective.trim()))
      return "Enter a campaign name and objective.";
    if (target === 1 && !eligibleIds.length)
      return "Choose an audience with at least one customer who has opted in to WhatsApp messages.";
    if (target === 2 && (!agent?.active || !owner.trim()))
      return "Select an active AI agent and a responsible human owner.";
    if (
      target === 2 &&
      !data.funnels.some(
        (funnel) => funnel.id === funnelId && funnel.product === product,
      )
    )
      return "Choose a sales funnel for this loan product.";
    if (
      target === 3 &&
      (!selectedTemplate || selectedTemplate.status !== "Approved")
    )
      return "Select a ready message template.";
    if (
      target === 3 &&
      agent &&
      !supportsTemplateLanguage(agent.languages, language)
    )
      return `${agent.name} does not support ${templateLanguageLabel(language)}. Choose a supported template language or a different agent.`;
    if (
      target === 3 &&
      scheduleMode === "scheduled" &&
      (!schedule ||
        Number.isNaN(Date.parse(`${schedule}+05:30`)) ||
        Date.parse(`${schedule}+05:30`) <= Date.now())
    )
      return "Choose a future date and time in IST.";
    return "";
  };
  const next = () => {
    const message = validateStep(step);
    setError(message);
    if (!message) setStep((current) => current + 1);
  };
  const save = () => {
    for (let target = 0; target < 4; target++) {
      const message = validateStep(target);
      if (message) {
        setError(message);
        setStep(target);
        return;
      }
    }
    const newContacts =
      source === "import"
        ? (imported?.contacts ?? []).map((contact) => ({
            ...contact,
            owner,
            group: importName ? `Import: ${importName}` : "Campaign import",
          }))
        : [];
    const campaign: Campaign = {
      id: makeId(),
      name: name.trim(),
      product,
      objective,
      status: "Draft",
      agentId,
      owner: owner.trim(),
      audience: source === "group" ? group : `Import: ${importName}`,
      leads: [],
      documentIds,
      funnelId,
      templateId,
      schedule: scheduleMode === "scheduled" ? `${schedule}+05:30` : "",
      createdAt: new Date().toISOString(),
    };
    try {
      initialCampaignStage(data, campaign);
      let withLeads: LoanData = {
        ...data,
        contacts: [...data.contacts, ...newContacts],
        campaigns: [campaign, ...data.campaigns],
      };
      const applications: LoanApplication[] = [];
      for (const contactId of eligibleIds) {
        withLeads = createLead(withLeads, campaign.id, {
          id: makeId(),
          contactId,
          amount: 0,
          lender: "Not assigned",
          now: campaign.createdAt,
        });
        applications.push(withLeads.applications[0]!);
      }
      onSave(
        withLeads.campaigns[0]!,
        newContacts,
        uploads.filter((document) => documentIds.includes(document.id)),
        applications,
      );
    } catch (issue) {
      setError(
        issue instanceof Error
          ? issue.message
          : "Could not create campaign leads.",
      );
    }
  };
  const importCSV = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setImported(null);
    setImportName("");
    setError("");
    setImportBusy(true);
    try {
      if (file.size > 1024 * 1024)
        throw new Error("Please upload a CSV smaller than 1 MB.");
      const result = importCampaignAudience(
        await file.text(),
        data.contacts,
        owner,
        makeId,
      );
      setImported(result);
      setImportName(file.name);
    } catch (issue) {
      setError(
        issue instanceof Error
          ? issue.message
          : "Could not read that file. Please choose a CSV.",
      );
    } finally {
      setImportBusy(false);
      event.target.value = "";
    }
  };
  const uploadFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.target.files ?? [])];
    const entries: LibraryDocument[] = files.map((file) => ({
      id: makeId(),
      name: file.name,
      product,
      purpose: uploadPurpose,
      size:
        file.size < 1024 * 1024
          ? `${Math.max(1, Math.round(file.size / 1024))} KB`
          : `${(file.size / (1024 * 1024)).toFixed(1)} MB`,
      updatedAt: new Date().toISOString(),
    }));
    setUploads((current) => [...current, ...entries]);
    setDocumentIds((current) => [
      ...current,
      ...entries.map((entry) => entry.id),
    ]);
    event.target.value = "";
  };
  const changeProduct = (value: LoanProduct) => {
    setProduct(value);
    setFunnelId(
      data.funnels.find((funnel) => funnel.product === value)?.id ?? "",
    );
    setDocumentIds([]);
  };

  return (
    <div className="ln-wizard-overlay">
      <div
        className="ln-campaign-wizard"
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ln-create-title"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          }
          if (event.key === "Tab") {
            const items = dialog.current?.querySelectorAll<HTMLElement>(
              'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]',
            );
            const first = items?.[0];
            const last = items?.[items.length - 1];
            if (
              event.shiftKey &&
              (document.activeElement === first ||
                document.activeElement === dialog.current)
            ) {
              event.preventDefault();
              last?.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
              event.preventDefault();
              first?.focus();
            }
          }
        }}
      >
        <header className="ln-wizard-header">
          <div>
            <span className="ln-campaign-label">WHATSAPP CAMPAIGN</span>
            <h2 id="ln-create-title">Create a little momentum.</h2>
            <p>Build a campaign around your next customer journey.</p>
          </div>
          <button
            className="ln-button-ghost"
            aria-label="Close campaign creator"
            onClick={onClose}
          >
            <Icon name="x" size={21} />
          </button>
        </header>
        <nav
          className="ln-wizard-steps"
          aria-label="Campaign creation progress"
        >
          {steps.map((label, index) => (
            <button
              key={label}
              disabled={index > step}
              aria-current={index === step ? "step" : undefined}
              onClick={() => {
                setStep(index);
                setError("");
              }}
              className={
                index === step ? "is-active" : index < step ? "is-complete" : ""
              }
            >
              <span>
                {index < step ? <Icon name="check" size={13} /> : index + 1}
              </span>
              {label}
            </button>
          ))}
        </nav>
        <div className="ln-wizard-content">
          {error && (
            <div className="ln-wizard-error" role="alert">
              {error}
            </div>
          )}
          {step === 0 && (
            <>
              <h3 tabIndex={-1}>Start with the essentials</h3>
              <p className="ln-muted">
                One loan product per campaign keeps the conversation relevant.
              </p>
              <label className="ln-field">
                Campaign name
                <input
                  autoComplete="off"
                  maxLength={90}
                  placeholder="e.g. September home loan enquiries"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <div className="ln-form-grid">
                <label className="ln-field">
                  Loan product
                  <select
                    value={product}
                    onChange={(event) =>
                      changeProduct(event.target.value as LoanProduct)
                    }
                  >
                    {loanProducts.map((item) => (
                      <option key={item}>{item}</option>
                    ))}
                  </select>
                </label>
                <label className="ln-field">
                  Campaign objective
                  <select
                    value={objective}
                    onChange={(event) => setObjective(event.target.value)}
                  >
                    <option>Generate new applications</option>
                    <option>Reconnect with interested customers</option>
                    <option>Complete pending documentation</option>
                    <option>Share application updates</option>
                  </select>
                </label>
              </div>
              <div className="ln-wizard-tip">
                <Icon name="sparkles" size={20} />
                <div>
                  <strong>A focused campaign goes further.</strong>
                  <p>
                    Your loan product determines the available sales funnels and
                    documents.
                  </p>
                </div>
              </div>
            </>
          )}
          {step === 1 && (
            <>
              <h3 tabIndex={-1}>Who would you like to reach?</h3>
              <p className="ln-muted">
                Only customers with explicit WhatsApp opt-in will be included.
              </p>
              <div className="ln-wizard-choice">
                <button
                  type="button"
                  aria-pressed={source === "group"}
                  className={source === "group" ? "is-selected" : ""}
                  onClick={() => {
                    setSource("group");
                    setError("");
                  }}
                >
                  <Icon name="users" size={21} />
                  <strong>Customer group</strong>
                  <span>Choose from your CRM</span>
                </button>
                <button
                  type="button"
                  aria-pressed={source === "import"}
                  className={source === "import" ? "is-selected" : ""}
                  onClick={() => {
                    setSource("import");
                    setError("");
                  }}
                >
                  <Icon name="upload" size={21} />
                  <strong>Import customers</strong>
                  <span>Upload a CSV file</span>
                </button>
              </div>
              {source === "group" ? (
                <>
                  <label className="ln-field">
                    Customer group
                    <select
                      value={group}
                      onChange={(event) => setGroup(event.target.value)}
                    >
                      <option value="" disabled>
                        Select a group
                      </option>
                      {groups.map((item) => (
                        <option key={item}>{item}</option>
                      ))}
                    </select>
                  </label>
                  <div className="ln-audience-summary">
                    <span>
                      <strong>{eligibleIds.length}</strong> eligible customers
                    </span>
                    <span>
                      {groupContacts.length - eligibleIds.length} excluded ·
                      consent missing or withdrawn
                    </span>
                  </div>
                  <div className="ln-wizard-customer-preview">
                    {groupContacts
                      .filter((contact) => contact.consent === "Opted in")
                      .slice(0, 3)
                      .map((contact) => (
                        <div key={contact.id}>
                          <Avatar name={contact.name} small />
                          <span>
                            {contact.name}
                            <small>{contact.phone}</small>
                          </span>
                          <Badge tone="green">Opted in</Badge>
                        </div>
                      ))}
                  </div>
                </>
              ) : (
                <>
                  <label className="ln-wizard-upload">
                    <Icon name="upload" size={24} />
                    <strong>
                      {importBusy
                        ? "Reading your CSV…"
                        : importName || "Choose a customer CSV"}
                    </strong>
                    <span>CSV · up to 1 MB and 2,000 rows</span>
                    <input
                      type="file"
                      accept=".csv,text/csv"
                      aria-label="Upload customer CSV"
                      onChange={(event) => {
                        void importCSV(event);
                      }}
                      disabled={importBusy}
                    />
                  </label>
                  <p className="ln-wizard-small">
                    Required columns: <code>name, phone, consent</code>.
                    Optional: <code>city, language</code>. Consent must be
                    “opted in”, “yes”, “true” or “1”. Existing CRM opt-outs and
                    unknown consent remain excluded.
                  </p>
                  <pre className="ln-csv-example">
                    name,phone,consent,city,language{"\n"}Anita
                    Sharma,9876543210,yes,Pune,English
                  </pre>
                  {imported && (
                    <div className="ln-import-results" role="status">
                      <strong>
                        {imported.eligibleIds.length} eligible of{" "}
                        {imported.total} rows
                      </strong>
                      <span>
                        {imported.contacts.length} new contacts ·{" "}
                        {imported.matched} matched in CRM
                      </span>
                      <span>
                        {imported.duplicates} duplicates · {imported.invalid}{" "}
                        invalid · {imported.excludedConsent} excluded by consent
                      </span>
                    </div>
                  )}
                </>
              )}
            </>
          )}
          {step === 2 && (
            <>
              <h3 tabIndex={-1}>Give your agent the right context</h3>
              <p className="ln-muted">
                Pair your AI agent with a human owner and a product-specific
                funnel.
              </p>
              <div className="ln-form-grid">
                <label className="ln-field">
                  AI agent
                  <select
                    value={agentId}
                    onChange={(event) => setAgentId(event.target.value)}
                  >
                    <option value="" disabled>
                      Select an active agent
                    </option>
                    {data.agents
                      .filter((item) => item.active)
                      .map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name} · {item.languages.join(", ")}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="ln-field">
                  Human owner
                  <select
                    value={owner}
                    onChange={(event) => setOwner(event.target.value)}
                  >
                    <option value="" disabled>
                      Select an owner
                    </option>
                    {owners.map((item) => (
                      <option key={item}>{item}</option>
                    ))}
                  </select>
                </label>
              </div>
              <label className="ln-field">
                Sales funnel
                <select
                  value={funnelId}
                  onChange={(event) => setFunnelId(event.target.value)}
                >
                  <option value="" disabled>
                    Select a {product.toLowerCase()} funnel
                  </option>
                  {data.funnels
                    .filter((item) => item.product === product)
                    .map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                </select>
              </label>
              <div className="ln-wizard-doc-header">
                <strong>
                  Shared documents <span className="ln-muted">· optional</span>
                </strong>
                <span>{documentIds.length} selected</span>
              </div>
              <p className="ln-wizard-small">
                Agent references provide context. Customer handouts are intended
                to be shared. Private applicant documents belong to their lead
                record.
              </p>
              <div className="ln-wizard-documents">
                {documents.map((document) => (
                  <label key={document.id}>
                    <input
                      type="checkbox"
                      checked={documentIds.includes(document.id)}
                      onChange={(event) =>
                        setDocumentIds((current) =>
                          event.target.checked
                            ? [...current, document.id]
                            : current.filter((id) => id !== document.id),
                        )
                      }
                    />
                    <span className="ln-doc-file-icon">
                      <Icon name="file-text" size={19} />
                    </span>
                    <span>
                      <strong>{document.name}</strong>
                      <small>
                        {document.purpose} · {document.size}
                        {uploads.some((item) => item.id === document.id)
                          ? " · Demo file metadata"
                          : ""}
                      </small>
                    </span>
                  </label>
                ))}
                {!documents.length && (
                  <p className="ln-muted">
                    No shared documents for this loan product yet.
                  </p>
                )}
              </div>
              <div className="ln-wizard-file-row">
                <label className="ln-field">
                  Uploaded document purpose
                  <select
                    value={uploadPurpose}
                    onChange={(event) =>
                      setUploadPurpose(
                        event.target.value as LibraryDocument["purpose"],
                      )
                    }
                  >
                    <option>Agent reference</option>
                    <option>Customer handout</option>
                  </select>
                </label>
                <label className="ln-button-secondary ln-file-button">
                  <Icon name="upload" size={16} /> Add files
                  <input
                    type="file"
                    multiple
                    accept=".pdf,.doc,.docx,.txt,.png,.jpg,.jpeg"
                    onChange={uploadFiles}
                    aria-label="Add shared document files"
                  />
                </label>
              </div>
              <p className="ln-wizard-small">
                Uploads save the file name, size and purpose to this workspace.
                File contents are not uploaded or retained.
              </p>
            </>
          )}
          {step === 3 && (
            <>
              <h3 tabIndex={-1}>Make the first message count</h3>
              <p className="ln-muted">
                Choose a ready message template and preview the conversation.
              </p>
              <div className="ln-wizard-message-layout">
                <div>
                  <label className="ln-field">
                    Template language
                    <select
                      value={language}
                      onChange={(event) => {
                        setLanguage(event.target.value);
                        setTemplateId(
                          data.templates.find(
                            (item) =>
                              item.status === "Approved" &&
                              item.language === event.target.value,
                          )?.id ?? "",
                        );
                      }}
                    >
                      {languages.map((item) => (
                        <option key={item} value={item}>
                          {templateLanguageLabel(item)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="ln-field">
                    Message template
                    <select
                      value={templateId}
                      onChange={(event) => setTemplateId(event.target.value)}
                    >
                      <option value="" disabled>
                        Select a template
                      </option>
                      {templates.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name} · {templateStatusLabel(item)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <p className="ln-wizard-small">
                    {agent?.name} supports{" "}
                    {agent?.languages.join(", ") || "no configured languages"}.
                  </p>
                  <label className="ln-field">
                    Schedule
                    <select
                      value={scheduleMode}
                      onChange={(event) => setScheduleMode(event.target.value)}
                    >
                      <option value="later">Decide later</option>
                      <option value="scheduled">Choose a date and time</option>
                    </select>
                  </label>
                  {scheduleMode === "scheduled" && (
                    <label className="ln-field">
                      Date and time · India Standard Time (UTC+05:30)
                      <input
                        type="datetime-local"
                        value={schedule}
                        onChange={(event) => setSchedule(event.target.value)}
                      />
                    </label>
                  )}
                  <p className="ln-wizard-small">
                    Your campaign is saved as a draft. Use Start campaign on its
                    detail page to activate its leads and send the first
                    message. A saved date is a planning preference; it does not
                    start the campaign automatically.
                  </p>
                </div>
                <div className="ln-template-phone">
                  <div className="ln-template-phone-header">
                    <img
                      className="ln-template-logo"
                      src="/durbash-icon.png"
                      alt=""
                      width={32}
                      height={32}
                    />
                    <div>
                      <strong>Durbash</strong>
                      <small>WhatsApp message preview</small>
                    </div>
                  </div>
                  <div className="ln-template-conversation">
                    <span className="ln-template-day">TODAY</span>
                    <div className="ln-template-bubble">
                      {preview}
                      <small>
                        10:30 <Icon name="check-check" size={13} />
                      </small>
                    </div>
                  </div>
                  <div className="ln-template-preview-footer">
                    Sample personalization ·{" "}
                    {selectedTemplate?.category ?? "Template"}
                  </div>
                </div>
              </div>
            </>
          )}
          {step === 4 && (
            <>
              <h3 tabIndex={-1}>Ready for a final look?</h3>
              <p className="ln-muted">
                Check the essentials, then save your campaign draft.
              </p>
              <div className="ln-wizard-review-title">
                <span className="ln-campaign-product-icon">
                  <Icon name="megaphone" size={24} />
                </span>
                <div>
                  <h4>{name}</h4>
                  <span>
                    {product} · {objective}
                  </span>
                </div>
                <Badge>Draft</Badge>
              </div>
              <div className="ln-review-grid">
                <ReviewItem
                  label="Audience"
                  value={`${eligibleIds.length} opted-in customers`}
                  detail={source === "group" ? group : importName}
                />
                <ReviewItem
                  label="AI agent / human owner"
                  value={agent?.name ?? "—"}
                  detail={owner}
                />
                <ReviewItem
                  label="Sales funnel"
                  value={
                    data.funnels.find((item) => item.id === funnelId)?.name ??
                    "—"
                  }
                  detail={product}
                />
                <ReviewItem
                  label="Shared documents"
                  value={`${documentIds.length} selected`}
                  detail={
                    documents
                      .filter((item) => documentIds.includes(item.id))
                      .map((item) => item.name)
                      .join(", ") || "No documents attached"
                  }
                />
                <ReviewItem
                  label="WhatsApp template"
                  value={selectedTemplate?.name ?? "—"}
                  detail={`${templateLanguageLabel(language)} · ${selectedTemplate ? templateStatusLabel(selectedTemplate) : "Ready template"}`}
                />
                <ReviewItem
                  label="Schedule preference"
                  value={
                    scheduleMode === "scheduled"
                      ? dateLabel(`${schedule}+05:30`)
                      : "Decide later"
                  }
                  detail={
                    scheduleMode === "scheduled"
                      ? `${schedule.split("T")[1]} IST · draft only`
                      : "No send scheduled"
                  }
                />
              </div>
              <div className="ln-wizard-tip">
                <Icon name="check" size={20} />
                <div>
                  <strong>Your draft stays in this workspace.</strong>
                  <p>
                    Customer consent is checked and duplicate contacts are
                    removed. Saving a draft does not send WhatsApp messages.
                  </p>
                </div>
              </div>
            </>
          )}
        </div>
        <footer className="ln-wizard-footer">
          <span className="ln-wizard-step-count">
            Step {step + 1} of {steps.length}
          </span>
          <div>
            <button
              className="ln-button-secondary"
              onClick={() =>
                step ? (setStep(step - 1), setError("")) : onClose()
              }
            >
              {step ? "Back" : "Cancel"}
            </button>
            {step === 4 ? (
              <button className="ln-button ln-button-primary" onClick={save}>
                <Icon name="check" size={16} /> Save campaign draft
              </button>
            ) : (
              <button
                className="ln-button ln-button-primary"
                disabled={importBusy}
                onClick={next}
              >
                Continue <Icon name="arrow-right" size={16} />
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
function ReviewItem({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail: string;
}) {
  return (
    <div>
      <span className="ln-campaign-label">{label}</span>
      <strong>{value}</strong>
      <small>{detail}</small>
    </div>
  );
}
