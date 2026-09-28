import { useEffect, useRef, type ReactNode } from "react";
import type { Campaign, LoanData } from "./types";
import { Badge, Icon } from "./ui";
import { useWorkspaceActions } from "./WorkspaceActions";
import { loanPageHref } from "./navigation";
import { templateStatusLabel } from "./template-status";
import { useCampaignKnowledgeLinks } from "./campaign-knowledge";
import "./CampaignConfiguration.css";

function SetupCard({
  href,
  icon,
  label,
  title,
  children,
  action,
}: {
  href: string;
  icon: string;
  label: string;
  title: string;
  children: ReactNode;
  action: string;
}) {
  return (
    <a
      className="cp-setup-card cp-setup-link"
      href={href}
      aria-label={`${action}: ${title}`}
    >
      <span className="cp-setup-top">
        <span className="cp-setup-icon">
          <Icon name={icon} size={18} />
        </span>
        <span className="ln-campaign-label">{label}</span>
        <Icon name="arrow-up-right" size={16} />
      </span>
      <strong className="cp-setup-title">{title}</strong>
      <span className="cp-setup-description">{children}</span>
      <span className="cp-setup-action">
        {action}
        <Icon name="arrow-right" size={13} />
      </span>
    </a>
  );
}

export function campaignScheduleLabel(campaign: Campaign) {
  const scheduled = Boolean(
    campaign.schedule && Number.isFinite(Date.parse(campaign.schedule)),
  );
  return {
    scheduled,
    date: scheduled
      ? new Date(campaign.schedule).toLocaleDateString("en-IN", {
          day: "numeric",
          month: "short",
          year: "numeric",
          timeZone: "Asia/Kolkata",
        })
      : "Manual launch",
    time: scheduled
      ? new Date(campaign.schedule).toLocaleTimeString("en-IN", {
          hour: "2-digit",
          minute: "2-digit",
          timeZone: "Asia/Kolkata",
        }) + " IST"
      : campaign.status === "Draft"
        ? "Not started yet"
        : `Campaign ${campaign.status.toLowerCase()}`,
  };
}

function LinkedDatabases({ campaign }: { campaign: Campaign }) {
  const workspace = useWorkspaceActions();
  const state = useCampaignKnowledgeLinks(workspace?.token ?? "", campaign.id);
  return <CampaignDatabaseCard connected={Boolean(workspace)} state={state} />;
}

export function CampaignDatabaseCard({
  connected,
  state,
}: {
  connected: boolean;
  state: ReturnType<typeof useCampaignKnowledgeLinks>;
}) {
  return (
    <article className="cp-setup-card">
      <a
        href={loanPageHref("Database")}
        className="cp-setup-top cp-setup-heading-link"
        aria-label="Open knowledge databases"
      >
        <span className="cp-setup-icon">
          <Icon name="folder" size={18} />
        </span>
        <span className="ln-campaign-label">Knowledge databases</span>
        <Icon name="arrow-up-right" size={16} />
      </a>
      {state.loading ? (
        <p className="cp-setup-description" role="status">
          Loading linked databases…
        </p>
      ) : state.error ? (
        <div className="cp-setup-error" role="alert">
          <p>{state.error}</p>
          <button
            type="button"
            className="ln-button-ghost"
            onClick={state.refresh}
          >
            Try again
          </button>
        </div>
      ) : !connected ? (
        <p className="cp-setup-description">
          Database links are available in a connected workspace.
        </p>
      ) : state.links?.collections.length ? (
        <>
          <strong className="cp-setup-title">
            {state.links.collections.length} linked database
            {state.links.collections.length === 1 ? "" : "s"}
          </strong>
          <ul className="cp-setup-resources">
            {state.links.collections.map((collection) => (
              <li key={collection.id}>
                <a
                  href={loanPageHref("Database", { collection: collection.id })}
                  aria-label={`Open database ${collection.name}`}
                >
                  <span>
                    <span className="cp-resource-name">{collection.name}</span>
                    <small>
                      {collection.readyDocumentCount} of{" "}
                      {collection.documentCount} campaign sources ready
                      {!collection.agentAllowed
                        ? " · Agent access required"
                        : ""}
                    </small>
                  </span>
                  <Icon name="arrow-up-right" size={14} />
                </a>
                {collection.status !== "READY" && (
                  <Badge tone="orange">
                    {collection.status === "PARTIAL"
                      ? "Partly ready"
                      : "Needs attention"}
                  </Badge>
                )}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <>
          <strong className="cp-setup-title">No databases linked</strong>
          <p className="cp-setup-description">
            Assigned documents have no knowledge database links yet.
          </p>
        </>
      )}
      <a href={loanPageHref("Database")} className="cp-setup-action">
        Open Database
        <Icon name="arrow-right" size={13} />
      </a>
    </article>
  );
}

export function CampaignConfiguration({
  campaign,
  data,
}: {
  campaign: Campaign;
  data: LoanData;
}) {
  const agent = data.agents.find((item) => item.id === campaign.agentId);
  const funnel = data.funnels.find((item) => item.id === campaign.funnelId);
  const template = data.templates.find(
    (item) => item.id === campaign.templateId,
  );
  const documents = campaign.documentIds.map((id) => ({
    id,
    document: data.documents.find((item) => item.id === id),
  }));
  const followUpCount = Object.values(funnel?.followUps ?? {}).filter(
    (sequence) => sequence?.enabled,
  ).length;
  const schedule = campaignScheduleLabel(campaign);
  return (
    <section className="cp-configuration" aria-label="Campaign configuration">
      <div className="cp-configuration-heading">
        <div>
          <h2>Campaign setup</h2>
          <p>Open the resources and settings behind this campaign.</p>
        </div>
        <span className="cp-configuration-product">{campaign.product}</span>
      </div>
      <div className="cp-setup-grid">
        <SetupCard
          label="AI agent"
          icon="bot"
          title={agent?.name ?? "No agent assigned"}
          href={loanPageHref("AI Agents", agent ? { agent: agent.id } : {})}
          action={agent ? "Open agent" : "Browse agents"}
        >
          <span
            className={`cp-agent-status ${agent?.active ? "is-active" : ""}`}
          >
            <span />
            {agent ? (agent.active ? "Enabled" : "Disabled") : "Unassigned"}
          </span>
          <span>Human owner: {campaign.owner || "Unassigned"}</span>
        </SetupCard>
        <SetupCard
          label="Sales funnel"
          icon="filter"
          title={funnel?.name ?? "No funnel assigned"}
          href={loanPageHref("Funnels", funnel ? { funnel: funnel.id } : {})}
          action={funnel ? "Open funnel" : "Browse funnels"}
        >
          {funnel
            ? `${funnel.stages.length} stages · ${followUpCount} with follow-ups`
            : "Choose the journey for these leads."}
        </SetupCard>
        <SetupCard
          label="Opening template"
          icon="messages"
          title={template?.name ?? "No template selected"}
          href={loanPageHref(
            "Templates",
            template ? { template: template.id } : {},
          )}
          action={template ? "Open template" : "Browse templates"}
        >
          {template
            ? `${template.language} · ${templateStatusLabel(template)}`
            : "Select the campaign’s first message."}
        </SetupCard>
        <LinkedDatabases key={campaign.id} campaign={campaign} />
        <article className="cp-setup-card">
          <a
            href={loanPageHref("Library")}
            className="cp-setup-top cp-setup-heading-link"
            aria-label="Open shared document library"
          >
            <span className="cp-setup-icon">
              <Icon name="file" size={18} />
            </span>
            <span className="ln-campaign-label">Shared documents</span>
            <Icon name="arrow-up-right" size={16} />
          </a>
          <strong className="cp-setup-title">
            {documents.length
              ? `${documents.length} assigned document${documents.length === 1 ? "" : "s"}`
              : "No documents assigned"}
          </strong>
          {documents.length ? (
            <ul className="cp-setup-resources">
              {documents.map(({ id, document }) => (
                <li key={id}>
                  {document ? (
                    <a
                      href={loanPageHref("Library", { document: id })}
                      aria-label={`Open shared document ${document.name}`}
                    >
                      <span>
                        <span className="cp-resource-name">
                          {document.name}
                        </span>
                        <small>{document.purpose}</small>
                      </span>
                      <Icon name="arrow-up-right" size={14} />
                    </a>
                  ) : (
                    <span className="cp-setup-description">
                      Document unavailable
                    </span>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="cp-setup-description">
              Reference materials and customer handouts will appear here.
            </p>
          )}
          <a href={loanPageHref("Library")} className="cp-setup-action">
            Open Library
            <Icon name="arrow-right" size={13} />
          </a>
        </article>
        <SetupCard
          label="Schedule · IST"
          icon="calendar"
          title={schedule.date}
          href={loanPageHref("Campaigns", {
            campaign: campaign.id,
            view: "schedule",
          })}
          action="View schedule"
        >
          {schedule.time}
          <span>
            {schedule.scheduled
              ? "Saved launch preference"
              : "Opening message is sent when the campaign is started."}
          </span>
        </SetupCard>
      </div>
      {campaign.objective && (
        <p className="cp-setup-objective">
          <span>Objective</span>
          {campaign.objective}
        </p>
      )}
    </section>
  );
}

export function CampaignScheduleDialog({
  campaign,
  data,
  onClose,
}: {
  campaign: Campaign;
  data: LoanData;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const schedule = campaignScheduleLabel(campaign);
  const funnel = data.funnels.find((item) => item.id === campaign.funnelId);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.current?.focus();
    return () => {
      document.body.style.overflow = previousOverflow;
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  return (
    <div className="ln-wizard-overlay cp-schedule-overlay">
      <div
        className="cp-schedule-dialog"
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="campaign-schedule-title"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          }
          if (event.key === "Tab") {
            const items = dialog.current?.querySelectorAll<HTMLElement>(
              'a[href], button:not([disabled]), [tabindex="0"]',
            );
            const first = items?.[0],
              last = items?.[items.length - 1];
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
        <header>
          <div>
            <span className="ln-campaign-label">Schedule · IST</span>
            <h2 id="campaign-schedule-title">Campaign schedule</h2>
            <p>{campaign.name}</p>
          </div>
          <button
            type="button"
            className="ln-icon-button"
            aria-label="Close campaign schedule"
            onClick={onClose}
          >
            <Icon name="x" size={20} />
          </button>
        </header>
        <dl>
          <div>
            <dt>Launch preference</dt>
            <dd>
              {schedule.date}
              {schedule.scheduled ? ` · ${schedule.time}` : ""}
            </dd>
          </div>
          <div>
            <dt>Campaign status</dt>
            <dd>
              <Badge tone={campaign.status === "Active" ? "green" : "neutral"}>
                {campaign.status}
              </Badge>
            </dd>
          </div>
          <div>
            <dt>Follow-up funnel</dt>
            <dd>{funnel?.name ?? "No funnel assigned"}</dd>
          </div>
        </dl>
        <p className="cp-schedule-note">
          The launch date is a saved preference. Opening messages are sent using
          Start campaign. Stage follow-ups use the delays and sending hours
          configured in the sales funnel.
        </p>
        <footer>
          <button
            type="button"
            className="ln-button-secondary"
            onClick={onClose}
          >
            Back to campaign
          </button>
          <a
            className="ln-button ln-button-primary"
            href={loanPageHref("Funnels", funnel ? { funnel: funnel.id } : {})}
          >
            View follow-up schedule
            <Icon name="arrow-up-right" size={15} />
          </a>
        </footer>
      </div>
    </div>
  );
}
