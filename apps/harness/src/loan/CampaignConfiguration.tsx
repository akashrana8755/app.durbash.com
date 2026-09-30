import { useEffect, useRef, type ReactNode } from "react";
import type { Campaign, LoanData } from "./types";
import { Badge, Icon } from "./ui";
import { useWorkspaceActions } from "./WorkspaceActions";
import { loanPageHref } from "./navigation";
import { templateStatusLabel } from "./template-status";
import { useCampaignKnowledgeLinks } from "./campaign-knowledge";
import "./CampaignConfiguration.css";

function InformationRow({
  href,
  label,
  title,
  children,
  action,
}: {
  href: string;
  label: string;
  title: string;
  children: ReactNode;
  action: string;
}) {
  return (
    <div className="cp-info-row">
      <dt>{label}</dt>
      <dd>
        <div className="cp-info-value">
          <a
            className="cp-info-link"
            href={href}
            aria-label={`${action}: ${title}`}
          >
            <span>{title}</span>
            <Icon name="arrow-up-right" size={15} />
          </a>
          <span className="cp-info-meta">{children}</span>
        </div>
      </dd>
    </div>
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
    <div className="cp-info-row cp-info-row-resources">
      <dt>Knowledge databases</dt>
      <dd>
        {state.loading ? (
          <p className="cp-info-description" role="status">
            Loading linked databases…
          </p>
        ) : state.error ? (
          <div className="cp-info-error" role="alert">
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
          <p className="cp-info-description">
            Database links are available in a connected workspace.
          </p>
        ) : state.links?.collections.length ? (
          <ul className="cp-info-resources">
            {state.links.collections.map((collection) => (
              <li key={collection.id}>
                <a
                  className="cp-info-link"
                  href={loanPageHref("Database", { collection: collection.id })}
                  aria-label={`Open database ${collection.name}`}
                >
                  <Icon name="folder" size={17} />
                  <span>{collection.name}</span>
                  <Icon name="arrow-up-right" size={14} />
                </a>
                <small className="cp-info-meta">
                  {collection.readyDocumentCount} of {collection.documentCount}{" "}
                  campaign sources ready
                  {!collection.agentAllowed ? " · Agent access required" : ""}
                </small>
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
        ) : (
          <>
            <p className="cp-info-description">No databases linked</p>
            <p className="cp-info-meta">
              Assigned documents have no knowledge database links yet.
            </p>
          </>
        )}
        {!state.links?.collections.length && (
          <a href={loanPageHref("Database")} className="cp-info-browse">
            Open Database
            <Icon name="arrow-up-right" size={13} />
          </a>
        )}
      </dd>
    </div>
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
        <h2>Campaign information</h2>
        <span className="cp-configuration-product">{campaign.product}</span>
      </div>
      <dl className="cp-information">
        <InformationRow
          label="AI agent"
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
        </InformationRow>
        <InformationRow
          label="Sales funnel"
          title={funnel?.name ?? "No funnel assigned"}
          href={loanPageHref("Funnels", funnel ? { funnel: funnel.id } : {})}
          action={funnel ? "Open funnel" : "Browse funnels"}
        >
          {funnel
            ? `${funnel.stages.length} stages · ${followUpCount} with follow-ups`
            : "Choose the journey for these leads."}
        </InformationRow>
        <InformationRow
          label="Opening template"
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
        </InformationRow>
        <InformationRow
          label="Launch schedule"
          title={
            schedule.scheduled
              ? `${schedule.date} · ${schedule.time}`
              : schedule.date
          }
          href={loanPageHref("Campaigns", {
            campaign: campaign.id,
            view: "schedule",
          })}
          action="View schedule"
        >
          {schedule.scheduled ? "Saved launch preference" : schedule.time}
        </InformationRow>
        <LinkedDatabases key={campaign.id} campaign={campaign} />
        <div className="cp-info-row cp-info-row-documents">
          <dt>
            Shared documents{" "}
            <span className="cp-info-count">{documents.length}</span>
          </dt>
          <dd>
            {documents.length ? (
              <ul className="cp-info-document-list">
                {documents.map(({ id, document }) => (
                  <li key={id}>
                    {document ? (
                      <a
                        className="cp-info-document-link"
                        href={loanPageHref("Library", { document: id })}
                        aria-label={`Open shared document ${document.name}`}
                      >
                        <Icon name="file" size={18} />
                        <span className="cp-info-document-copy">
                          <span className="cp-info-document-name">
                            {document.name}
                          </span>
                          <small className="cp-info-document-purpose">
                            {document.purpose}
                          </small>
                        </span>
                        <Icon name="arrow-up-right" size={14} />
                      </a>
                    ) : (
                      <span className="cp-info-description">
                        Document unavailable
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <>
                <p className="cp-info-description">No documents assigned</p>
                <a href={loanPageHref("Library")} className="cp-info-browse">
                  Open Library
                  <Icon name="arrow-up-right" size={13} />
                </a>
              </>
            )}
          </dd>
        </div>
      </dl>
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
