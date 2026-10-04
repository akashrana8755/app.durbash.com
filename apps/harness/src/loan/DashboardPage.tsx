import { useEffect, useMemo, useState } from "react";
import { Badge, EmptyState, Icon, PageHeader } from "./ui";
import { useStaff } from "./Staff";
import { useWorkspaceActions } from "./WorkspaceActions";
import { buildDashboardModel } from "./dashboard-model";
import { applicationOutcome, closureOutcomes } from "./application-lifecycle";
import { loanPageHref, useLoanLocation } from "./navigation";
import { MessagingActivity } from "./MessagingActivity";
import {
  dashboardFilterHref,
  messagingPeriod,
} from "./messaging-metrics-filters";
import { compactINR, formatINR, type WorkspacePageProps } from "./types";
import "./DashboardPage.css";

export function DashboardPage({ data, onNavigate }: WorkspacePageProps) {
  const staff = useStaff();
  const workspace = useWorkspaceActions();
  const advisor = staff?.session.user.role === "ADVISOR";
  const { params } = useLoanLocation();
  const campaignId = params.get("campaign") ?? "";
  const messagePeriod = messagingPeriod(params.get("messagingPeriod"));
  const [refreshing, setRefreshing] = useState(false);
  const [metricsRefreshVersion, setMetricsRefreshVersion] = useState(0);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const selectedCampaign = data.campaigns.find(
    (item) => item.id === campaignId,
  );
  const scope = selectedCampaign?.id ?? "";
  const model = useMemo(
    () => buildDashboardModel(data, scope, now),
    [data, scope, now],
  );
  const stages = model.stages.filter(
    (item) => !["Closed", "Disbursed"].includes(item.stage),
  );
  const maxStage = Math.max(1, ...stages.map((item) => item.count));
  const leadingStage = [...stages].sort((a, b) => b.count - a.count)[0];
  const campaignStatuses = (
    ["Active", "Scheduled", "Paused", "Draft", "Completed"] as const
  ).map((status) => ({
    status,
    count: model.campaigns.filter((campaign) => campaign.status === status)
      .length,
  }));
  const outcomes = [...closureOutcomes, "Unspecified" as const].map(
    (outcome) => ({
      outcome,
      count: model.closedApplications.filter(
        (lead) => applicationOutcome(lead) === outcome,
      ).length,
    }),
  );
  const activeCampaigns = model.campaigns.filter(
    (item) => item.status === "Active",
  ).length;
  const checklist = model.openApplications.flatMap((lead) => lead.documents);
  const verified = checklist.filter(
    (item) => item.received && item.verified,
  ).length;
  const received = checklist.filter(
    (item) => item.received && !item.verified,
  ).length;
  const missing = checklist.filter((item) => !item.received).length;
  const noChecklist = model.openApplications.filter(
    (lead) => lead.documents.length === 0,
  ).length;
  const workHref = (view: string, due?: string) =>
    loanPageHref("Daily work", {
      view,
      ...(scope ? { campaign: scope } : {}),
      ...(due ? { due } : {}),
    });
  async function refresh() {
    if (!workspace || refreshing) return;
    setRefreshing(true);
    setMetricsRefreshVersion((value) => value + 1);
    try {
      await workspace.refreshMetadata();
    } catch {
      // The workspace connection reports metadata refresh failures.
    } finally {
      setRefreshing(false);
    }
  }
  return (
    <div className="db-page">
      <PageHeader
        eyebrow="BUSINESS OVERVIEW"
        title="Dashboard"
        description={
          advisor
            ? "A summary of your assigned leads and loan pipeline."
            : "Your loan pipeline, campaign activity, and results at a glance."
        }
        action={
          <div className="db-controls">
            <label>
              Campaign
              <select
                aria-label="Filter dashboard by campaign"
                value={scope}
                onChange={(event) => {
                  window.location.hash = dashboardFilterHref(
                    params,
                    "campaign",
                    event.target.value,
                  );
                }}
              >
                <option value="">All campaigns</option>
                {data.campaigns.map((campaign) => (
                  <option value={campaign.id} key={campaign.id}>
                    {campaign.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="db-period-control">
              Message period · IST
              <select
                aria-label="Filter message activity by date"
                aria-describedby="dashboard-message-period-note"
                value={messagePeriod}
                onChange={(event) => {
                  window.location.hash = dashboardFilterHref(
                    params,
                    "messagingPeriod",
                    event.target.value,
                  );
                }}
              >
                <option value="today">Today</option>
                <option value="7d">Last 7 days</option>
                <option value="30d">Last 30 days</option>
              </select>
            </label>
            {workspace && (
              <button
                className="ln-button-secondary db-refresh"
                disabled={refreshing || !workspace.ready}
                onClick={() => void refresh()}
              >
                <Icon name="refresh" size={15} />
                {refreshing ? "Refreshing…" : "Refresh"}
              </button>
            )}
            <button
              className="ln-button ln-button-primary"
              onClick={() => onNavigate("Daily work")}
            >
              <Icon name="arrow-right" size={16} /> Open daily work
            </button>
          </div>
        }
      />
      <p className="db-period-note" id="dashboard-message-period-note">
        The date filter applies to messaging activity. Pipeline and campaign
        summaries show their current state.
      </p>
      <div className="db-metrics" aria-label="Portfolio KPIs">
        <article className="ln-panel db-metric">
          <span>
            Open leads <Icon name="users" />
          </span>
          <strong>
            {model.openApplications.length.toLocaleString("en-IN")}
          </strong>
          <p>
            {model.applications.length} total CRM{" "}
            {model.applications.length === 1 ? "lead" : "leads"} in this view
          </p>
        </article>
        <article className="ln-panel db-metric">
          <span>
            Requested pipeline <Icon name="arrow-up-right" />
          </span>
          <strong title={formatINR(model.pipelineValue)}>
            {compactINR(model.pipelineValue)}
          </strong>
          <p>Requested amounts on open leads</p>
        </article>
        <article className="ln-panel db-metric">
          <span>
            Active campaigns <Icon name="megaphone" />
          </span>
          <strong>{activeCampaigns.toLocaleString("en-IN")}</strong>
          <p>
            {
              model.campaigns.filter((item) => item.status === "Scheduled")
                .length
            }{" "}
            scheduled ·{" "}
            {model.campaigns.filter((item) => item.status === "Paused").length}{" "}
            paused
          </p>
        </article>
        <article className="ln-panel db-metric">
          <span>
            Closed leads <Icon name="check-check" />
          </span>
          <strong>
            {model.closedApplications.length.toLocaleString("en-IN")}
          </strong>
          <p>{model.disbursedApplications.length} marked disbursed</p>
        </article>
      </div>

      <MessagingActivity
        campaignId={scope}
        period={messagePeriod}
        refreshVersion={metricsRefreshVersion}
      />

      <section className="db-brief" aria-labelledby="dashboard-summary-title">
        <header>
          <span className="db-brief-icon">
            <Icon name="activity" size={19} />
          </span>
          <h2 id="dashboard-summary-title">What's happening</h2>
        </header>
        <div className="db-brief-grid">
          <div>
            <span>Pipeline concentration</span>
            <strong>
              {leadingStage && leadingStage.count > 0
                ? leadingStage.stage
                : "No open leads yet"}
            </strong>
            <p>
              {leadingStage && leadingStage.count > 0
                ? leadingStage.count +
                  " of " +
                  model.openApplications.length +
                  (model.openApplications.length === 1
                    ? " open lead is at this stage."
                    : " open leads are at this stage.")
                : "New CRM leads will populate your pipeline."}
            </p>
          </div>
          <div>
            <span>Document readiness</span>
            <strong>
              {model.documentGaps.length}{" "}
              {model.documentGaps.length === 1 ? "lead needs" : "leads need"}{" "}
              document action
            </strong>
            <p>
              {missing} missing checklist items · {received} to verify.
            </p>
            <a href={workHref("documents")}>
              Review in daily work <Icon name="arrow-right" size={13} />
            </a>
          </div>
          <div>
            <span>Task workload</span>
            <strong>
              {model.overdueTasks.length} overdue · {model.todayTasks.length}{" "}
              due today
            </strong>
            <p>
              {model.openTasks.length} open{" "}
              {model.openTasks.length === 1 ? "task" : "tasks"} in this view
              {model.undatedTasks.length
                ? " · " +
                  model.undatedTasks.length +
                  " without a valid due date"
                : ""}
              .
            </p>
            <a
              href={workHref(
                "tasks",
                model.overdueTasks.length ? "overdue" : "all",
              )}
            >
              Open task list <Icon name="arrow-right" size={13} />
            </a>
          </div>
        </div>
      </section>

      <div className="db-main-grid">
        <section
          className="ln-panel db-pipeline"
          aria-labelledby="dashboard-pipeline-title"
        >
          <header className="db-panel-heading">
            <div>
              <h2 id="dashboard-pipeline-title">Open lead pipeline</h2>
              <p>
                Current stage distribution · {model.openApplications.length}{" "}
                open {model.openApplications.length === 1 ? "lead" : "leads"}
              </p>
            </div>
            <Icon name="filter" size={18} />
          </header>
          <div className="db-stages">
            {stages.map(({ stage, count, amount }) => (
              <div key={stage} className="db-stage">
                <span>{stage}</span>
                <div className="db-stage-track" aria-hidden="true">
                  <div style={{ width: (count / maxStage) * 100 + "%" }} />
                </div>
                <strong>{count}</strong>
                <small title={formatINR(amount)}>{compactINR(amount)}</small>
              </div>
            ))}
          </div>
          <p className="db-footnote">
            Current positions, not historical conversion rates. Amounts are loan
            requests.
          </p>
        </section>
        <section
          className="ln-panel db-products"
          aria-labelledby="dashboard-products-title"
        >
          <header className="db-panel-heading">
            <div>
              <h2 id="dashboard-products-title">Product mix</h2>
              <p>Share of open leads by loan product</p>
            </div>
            <Icon name="briefcase" size={18} />
          </header>
          {model.products.length ? (
            <div className="db-product-list">
              {model.products.map(({ product, count, amount }) => (
                <div className="db-product" key={product}>
                  <div>
                    <strong>{product}</strong>
                    <span>
                      {Math.round(
                        (count / model.openApplications.length) * 100,
                      )}
                      %
                    </span>
                  </div>
                  <div className="db-product-track" aria-hidden="true">
                    <span
                      style={{
                        width:
                          (count / model.openApplications.length) * 100 + "%",
                      }}
                    />
                  </div>
                  <small>
                    {count} {count === 1 ? "lead" : "leads"} ·{" "}
                    {compactINR(amount)} requested
                  </small>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState
              title="No open pipeline yet"
              description="Your product mix appears as leads are added to CRM."
            />
          )}
        </section>
      </div>

      <div className="db-main-grid">
        <section
          className="ln-panel"
          aria-labelledby="dashboard-documents-title"
        >
          <header className="db-panel-heading">
            <div>
              <h2 id="dashboard-documents-title">
                Document checklist progress
              </h2>
              <p>Checklist items across open leads</p>
            </div>
            <span className="db-progress-total">
              {checklist.length
                ? Math.round((verified / checklist.length) * 100) + "%"
                : "—"}
              <small>verified</small>
            </span>
          </header>
          <div className="db-document-progress">
            {checklist.length > 0 && (
              <div className="db-stack" aria-hidden="true">
                <span
                  className="db-stack-verified"
                  style={{ width: (verified / checklist.length) * 100 + "%" }}
                />
                <span
                  className="db-stack-received"
                  style={{ width: (received / checklist.length) * 100 + "%" }}
                />
                <span
                  className="db-stack-missing"
                  style={{ width: (missing / checklist.length) * 100 + "%" }}
                />
              </div>
            )}
            <div className="db-progress-legend">
              <span>
                <i className="db-stack-verified" />
                <strong>{verified}</strong> Verified
              </span>
              <span>
                <i className="db-stack-received" />
                <strong>{received}</strong> To verify
              </span>
              <span>
                <i className="db-stack-missing" />
                <strong>{missing}</strong> Missing
              </span>
            </div>
          </div>
          <p className="db-footnote">
            {noChecklist
              ? noChecklist +
                " open " +
                (noChecklist === 1 ? "lead has" : "leads have") +
                " no checklist configured. "
              : ""}
            {checklist.length
              ? "Receipt and verification are tracked separately in CRM."
              : "No checklist items are configured for this view."}
          </p>
        </section>
        <section
          className="ln-panel"
          aria-labelledby="dashboard-outcomes-title"
        >
          <header className="db-panel-heading">
            <div>
              <h2 id="dashboard-outcomes-title">Closed lead outcomes</h2>
              <p>{model.closedApplications.length} closed leads in this view</p>
            </div>
            <Icon name="check-check" size={18} />
          </header>
          {model.closedApplications.length ? (
            <div className="db-outcome-list">
              {outcomes
                .filter((item) => item.count)
                .map(({ outcome, count }) => (
                  <div key={outcome}>
                    <span>
                      <i
                        className={
                          outcome === "Disbursed"
                            ? "db-stack-verified"
                            : "db-outcome-dot"
                        }
                      />
                      {outcome === "Unspecified"
                        ? "Outcome not recorded"
                        : outcome}
                    </span>
                    <strong>{count}</strong>
                    <small>
                      {Math.round(
                        (count / model.closedApplications.length) * 100,
                      )}
                      %
                    </small>
                  </div>
                ))}
            </div>
          ) : (
            <EmptyState
              title="No closed leads yet"
              description="Recorded outcomes will appear when leads are closed."
            />
          )}
        </section>
      </div>

      <section
        className="ln-panel db-campaigns"
        aria-labelledby="dashboard-campaigns-title"
      >
        <header className="db-panel-heading">
          <div>
            <h2 id="dashboard-campaigns-title">Campaign overview</h2>
            <p>Current campaign status and linked CRM pipeline</p>
          </div>
          {!advisor && (
            <button
              className="ln-button-ghost"
              onClick={() => onNavigate("Campaigns")}
            >
              View campaigns <Icon name="arrow-right" size={14} />
            </button>
          )}
        </header>
        <div className="db-campaign-statuses">
          {campaignStatuses.map(({ status, count }) => (
            <span key={status}>
              <i
                className={"db-status-dot db-status-" + status.toLowerCase()}
              />
              {status}
              <strong>{count}</strong>
            </span>
          ))}
        </div>
        {model.campaignRows.length ? (
          <div className="db-table-wrap">
            <table className="db-campaign-table">
              <thead>
                <tr>
                  <th>Campaign</th>
                  <th>Open leads</th>
                  <th>Requested pipeline</th>
                  <th>Closed leads</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {model.campaignRows
                  .slice(0, 5)
                  .map(
                    ({ campaign, openCount, closedCount, requestedValue }) => (
                      <tr key={campaign.id}>
                        <td>
                          {advisor ? (
                            <strong>{campaign.name}</strong>
                          ) : (
                            <a
                              href={loanPageHref("Campaigns", {
                                campaign: campaign.id,
                              })}
                            >
                              {campaign.name}
                              <Icon name="arrow-up-right" size={13} />
                            </a>
                          )}
                          <small>{campaign.product}</small>
                        </td>
                        <td>{openCount}</td>
                        <td title={formatINR(requestedValue)}>
                          {compactINR(requestedValue)}
                        </td>
                        <td>{closedCount}</td>
                        <td>
                          <Badge
                            tone={
                              campaign.status === "Active"
                                ? "green"
                                : campaign.status === "Paused"
                                  ? "orange"
                                  : "neutral"
                            }
                          >
                            {campaign.status}
                          </Badge>
                        </td>
                      </tr>
                    ),
                  )}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState
            title="No campaigns in this view"
            description="Campaigns appear here when available in your workspace."
          />
        )}
        <p className="db-footnote">
          {model.campaignRows.length > 5
            ? "Showing 5 of " + model.campaignRows.length + " campaigns. "
            : ""}
          Requested amounts do not represent confirmed lending or agency
          revenue.
        </p>
      </section>
      <p className="db-scope-note">
        {selectedCampaign
          ? "All summaries reflect " + selectedCampaign.name + "."
          : advisor
            ? "All summaries reflect your assigned leads and accessible campaigns."
            : "All summaries reflect accessible CRM records, including leads outside a campaign."}{" "}
        Detailed work queues are in Daily work.
      </p>
    </div>
  );
}
