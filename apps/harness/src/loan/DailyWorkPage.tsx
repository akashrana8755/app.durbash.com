import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AdvisorQueuePanel } from "./ReadyForAdvisor";
import { HumanReplyQueuePanel } from "./NeedsHumanReply";
import { useAdvisorQueue } from "./useAdvisorQueue";
import { useHumanReplyQueue } from "./useHumanReplyQueue";
import { useHistoryMode } from "./ConversationHistory";
import { useWorkspaceActions } from "./WorkspaceActions";
import { useStaff } from "./Staff";
import { Avatar, Badge, EmptyState, Icon, PageHeader } from "./ui";
import { buildDashboardModel, type DashboardModel } from "./dashboard-model";
import { loanPageHref, useLoanLocation } from "./navigation";
import {
  changeAdvisorQueueOptions,
  deriveDemoAdvisorQueue,
  initialAdvisorQueueOptions,
  type AdvisorQueueOptions,
} from "./advisor-queue";
import { deriveDemoHumanReplyQueue } from "./human-reply-queue";
import {
  compareTaskDue,
  dailyWorkViews,
  readDailyWorkView,
  readTaskDueFilter,
  taskDueGroup,
  taskDueLabel,
  type DailyWorkView,
  type TaskDueFilter,
} from "./daily-work-model";
import type { LoanData, WorkspacePageProps } from "./types";
import "./DailyWorkPage.css";

type HumanQueueState = ReturnType<typeof useHumanReplyQueue>;
type AdvisorQueueState = ReturnType<typeof useAdvisorQueue>;
interface QueueControls {
  replyOffset: number;
  setReplyOffset: (offset: number) => void;
  advisorOptions: AdvisorQueueOptions;
  setAdvisorOptions: (change: Partial<AdvisorQueueOptions>) => void;
}

export function DailyWorkPage(props: WorkspacePageProps) {
  const mode = useHistoryMode();
  const actions = useWorkspaceActions();
  return (
    <DailyWorkController
      key={`${mode}:${actions?.token ?? ""}`}
      {...props}
      demo={mode === "demo"}
      token={actions?.token ?? ""}
    />
  );
}

function DailyWorkController(
  props: WorkspacePageProps & { demo: boolean; token: string },
) {
  const [replyOffset, setReplyOffset] = useState(0);
  const [advisorOptions, setAdvisorOptions] = useState(
    initialAdvisorQueueOptions,
  );
  const controls: QueueControls = {
    replyOffset,
    setReplyOffset,
    advisorOptions,
    setAdvisorOptions: (change) =>
      setAdvisorOptions((current) =>
        change.offset !== undefined
          ? { ...current, offset: change.offset }
          : changeAdvisorQueueOptions(current, change),
      ),
  };
  const render = (human: HumanQueueState, advisor: AdvisorQueueState) => (
    <DailyWorkLayout {...props} {...controls} human={human} advisor={advisor} />
  );
  return props.demo ? (
    <DemoQueues data={props.data} controls={controls}>
      {render}
    </DemoQueues>
  ) : (
    <ServerHumanQueue token={props.token} offset={replyOffset}>
      {(human) => (
        <ServerAdvisorQueue token={props.token} options={advisorOptions}>
          {(advisor) => render(human, advisor)}
        </ServerAdvisorQueue>
      )}
    </ServerHumanQueue>
  );
}

function ServerHumanQueue({
  token,
  offset,
  children,
}: {
  token: string;
  offset: number;
  children: (state: HumanQueueState) => ReactNode;
}) {
  const state = useHumanReplyQueue(token, offset);
  return children(state);
}

function ServerAdvisorQueue({
  token,
  options,
  children,
}: {
  token: string;
  options: AdvisorQueueOptions;
  children: (state: AdvisorQueueState) => ReactNode;
}) {
  const state = useAdvisorQueue(token, options);
  return children(state);
}

function DemoQueues({
  data,
  controls,
  children,
}: {
  data: LoanData;
  controls: QueueControls;
  children: (human: HumanQueueState, advisor: AdvisorQueueState) => ReactNode;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const refresh = () => setNow(Date.now());
  return children(
    {
      queue: deriveDemoHumanReplyQueue(data, now),
      loading: false,
      error: "",
      refresh,
    },
    {
      queue: deriveDemoAdvisorQueue(data, controls.advisorOptions, now),
      loading: false,
      error: "",
      refresh,
    },
  );
}

function DailyWorkLayout({
  data,
  onChange,
  onOpenContact,
  demo,
  human,
  advisor,
  ...controls
}: WorkspacePageProps &
  QueueControls & {
    demo: boolean;
    human: HumanQueueState;
    advisor: AdvisorQueueState;
  }) {
  const { params } = useLoanLocation();
  const view = readDailyWorkView(params.get("view"));
  const campaignId = params.get("campaign") ?? "";
  const due = readTaskDueFilter(params.get("due"));
  const [now, setNow] = useState(Date.now);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const model = useMemo(
    () => buildDashboardModel(data, campaignId, now),
    [data, campaignId, now],
  );
  const navigate = (
    nextView: DailyWorkView,
    changes: Record<string, string> = {},
  ) => {
    const next: Record<string, string> = { view: nextView };
    if (campaignId) next.campaign = campaignId;
    if (due !== "all") next.due = due;
    Object.assign(next, changes);
    for (const key of Object.keys(next)) if (!next[key]) delete next[key];
    window.location.hash = loanPageHref("Daily work", next);
  };
  const queueCount = (state: HumanQueueState | AdvisorQueueState) =>
    state.queue ? String(state.queue.total) : state.error ? "Unavailable" : "…";
  const tabs = [
    {
      id: "replies",
      name: "Human replies",
      icon: "messages",
      count: queueCount(human),
      note: human.error
        ? human.queue
          ? "Last known count · refresh needed"
          : "Queue could not be loaded"
        : "Customer requests & AI handoffs",
    },
    {
      id: "advisor",
      name: "Advisor-ready",
      icon: "user",
      count: queueCount(advisor),
      note: advisor.error
        ? advisor.queue
          ? "Last known count · refresh needed"
          : "Queue could not be loaded"
        : controls.advisorOptions.sentiment === "all"
          ? "Leads ready for the next step"
          : "Matches your sentiment filter",
    },
    {
      id: "tasks",
      name: "Tasks",
      icon: "check-check",
      count: String(model.openTasks.length),
      note: campaignId
        ? "Open tasks · selected campaign"
        : "Open follow-ups & assigned work",
    },
    {
      id: "documents",
      name: "Documents",
      icon: "file",
      count: String(model.documentGaps.length),
      note: campaignId
        ? "Leads with gaps · selected campaign"
        : "Open leads with checklist gaps",
    },
  ] as const;
  const localSection = view === "tasks" || view === "documents";
  return (
    <div className="dw-page">
      <PageHeader
        eyebrow="YOUR TEAM’S WORKSPACE"
        title="Daily work"
        description="Pick a queue, take the next step, and keep every lead moving."
        action={
          <a
            className="ln-button-secondary"
            href={loanPageHref(
              "Dashboard",
              campaignId ? { campaign: campaignId } : {},
            )}
          >
            <Icon name="dashboard" size={16} /> View dashboard
          </a>
        }
      />
      <div
        className="dw-navigation"
        role="tablist"
        aria-label="Daily work queues"
      >
        {tabs.map((tab, index) => (
          <button
            key={tab.id}
            ref={(element) => {
              tabRefs.current[index] = element;
            }}
            id={`dw-tab-${tab.id}`}
            type="button"
            role="tab"
            className={`dw-queue-tab ${view === tab.id ? "is-active" : ""}`}
            aria-selected={view === tab.id}
            aria-controls="dw-workspace-panel"
            tabIndex={view === tab.id ? 0 : -1}
            onClick={() => navigate(tab.id)}
            onKeyDown={(event) => {
              let target: number | undefined;
              if (event.key === "ArrowRight")
                target = (index + 1) % tabs.length;
              if (event.key === "ArrowLeft")
                target = (index + tabs.length - 1) % tabs.length;
              if (event.key === "Home") target = 0;
              if (event.key === "End") target = tabs.length - 1;
              if (target === undefined) return;
              event.preventDefault();
              tabRefs.current[target]?.focus();
              navigate(dailyWorkViews[target]!);
            }}
          >
            <span className="dw-tab-top">
              <span className="dw-tab-icon">
                <Icon name={tab.icon} size={19} />
              </span>
              <span
                className={`dw-tab-count ${tab.count === "Unavailable" ? "is-unavailable" : ""}`}
              >
                {tab.count}
              </span>
            </span>
            <strong>{tab.name}</strong>
            <span className="dw-tab-note">{tab.note}</span>
          </button>
        ))}
      </div>
      <div className="dw-scope-bar">
        <p>
          <Icon name={localSection ? "filter" : "refresh"} size={15} />
          {localSection
            ? "Tasks and document checks follow the selected campaign."
            : "Live queues cover all campaigns you can access and refresh automatically."}
        </p>
        <label>
          <span>Tasks & documents</span>
          <select
            aria-label="Daily work campaign"
            value={campaignId}
            onChange={(event) =>
              navigate(view, { campaign: event.target.value })
            }
          >
            <option value="">All campaigns</option>
            {campaignId &&
              !data.campaigns.some(
                (campaign) => campaign.id === campaignId,
              ) && <option value={campaignId}>Campaign unavailable</option>}
            {data.campaigns.map((campaign) => (
              <option key={campaign.id} value={campaign.id}>
                {campaign.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div
        id="dw-workspace-panel"
        role="tabpanel"
        aria-labelledby={`dw-tab-${view}`}
        tabIndex={0}
        className="dw-selected-panel"
      >
        {view === "replies" && (
          <HumanReplyQueuePanel
            {...human}
            onRefresh={human.refresh}
            onOpen={onOpenContact}
            onPage={demo ? undefined : controls.setReplyOffset}
            demo={demo}
          />
        )}
        {view === "advisor" && (
          <AdvisorQueuePanel
            {...advisor}
            options={controls.advisorOptions}
            onOptions={controls.setAdvisorOptions}
            onPage={(offset) => controls.setAdvisorOptions({ offset })}
            onRefresh={advisor.refresh}
            onOpen={onOpenContact}
            demo={demo}
          />
        )}
        {view === "tasks" && (
          <TasksPanel
            data={data}
            model={model}
            now={now}
            due={due}
            onDue={(value) =>
              navigate("tasks", { due: value === "all" ? "" : value })
            }
            onChange={onChange}
            onOpenContact={onOpenContact}
          />
        )}
        {view === "documents" && (
          <DocumentsPanel
            data={data}
            model={model}
            onOpenContact={onOpenContact}
          />
        )}
      </div>
      <p className="dw-footnote">
        Queue counts are independent; a lead can appear in more than one queue.
        Dates and deadlines use India Standard Time.
      </p>
    </div>
  );
}

function TasksPanel({
  data,
  model,
  now,
  due,
  onDue,
  onChange,
  onOpenContact,
}: Pick<WorkspacePageProps, "data" | "onChange" | "onOpenContact"> & {
  model: DashboardModel;
  now: number;
  due: TaskDueFilter;
  onDue: (value: TaskDueFilter) => void;
}) {
  const staff = useStaff();
  const [search, setSearch] = useState("");
  const [owner, setOwner] = useState("");
  const [kind, setKind] = useState("");
  const [completed, setCompleted] = useState(false);
  const contacts = new Map(
    data.contacts.map((contact) => [contact.id, contact]),
  );
  const applications = new Map(
    data.applications.map((application) => [application.id, application]),
  );
  const assignedOwner = (leadId: string, contactId: string) =>
    staff
      ? (staff.assignments.find((assignment) => assignment.leadId === leadId)
          ?.principalId ?? "unassigned")
      : (contacts.get(contactId)?.owner ?? "Unassigned");
  const ownerLabel = (leadId: string, contactId: string) => {
    if (staff && !staff.loaded)
      return staff.error ? "Assignment unavailable" : "Loading assignment…";
    const value = assignedOwner(leadId, contactId);
    return staff
      ? (staff.members.find((member) => member.principalId === value)
          ?.displayName ??
          (value === "unassigned" ? "Unassigned" : "Assigned advisor"))
      : value;
  };
  const matching = model.tasks.filter((task) => {
    const contact = contacts.get(task.contactId)!;
    return (
      (!owner ||
        (staff && !staff.loaded
          ? false
          : assignedOwner(task.applicationId, task.contactId) === owner)) &&
      (!kind || task.kind === kind) &&
      `${contact.name} ${contact.phone} ${task.title}`
        .toLowerCase()
        .includes(search.trim().toLowerCase())
    );
  });
  const statusTasks = matching.filter((task) => task.completed === completed);
  const displayed = statusTasks
    .filter((task) => due === "all" || taskDueGroup(task, now) === due)
    .sort(compareTaskDue);
  const dueOptions: { value: TaskDueFilter; label: string }[] = [
    { value: "all", label: "All dates" },
    { value: "overdue", label: "Overdue" },
    { value: "today", label: "Due today" },
    { value: "upcoming", label: "Upcoming" },
    { value: "undated", label: "No due date" },
  ];
  return (
    <section
      className="ln-panel dw-work-panel"
      aria-labelledby="dw-tasks-title"
    >
      <header className="dw-section-header">
        <div>
          <h2 id="dw-tasks-title">Your task list</h2>
          <p>
            Complete follow-ups as you work. Reopen a task when it needs another
            look.
          </p>
        </div>
        <span className="dw-section-count">
          {displayed.length} {displayed.length === 1 ? "task" : "tasks"}
        </span>
      </header>
      <div className="dw-toolbar">
        <label className="dw-search">
          <Icon name="search" size={17} />
          <input
            aria-label="Search tasks"
            placeholder="Search customer, phone or task…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <select
          aria-label="Filter tasks by owner"
          value={owner}
          disabled={Boolean(staff && !staff.loaded)}
          onChange={(event) => setOwner(event.target.value)}
        >
          <option value="">All owners</option>
          {staff ? (
            <>
              <option value="unassigned">Unassigned</option>
              {staff.members.map((member) => (
                <option key={member.principalId} value={member.principalId}>
                  {member.displayName}
                </option>
              ))}
            </>
          ) : (
            [
              ...new Set([
                "Unassigned",
                ...data.contacts.map((contact) => contact.owner),
              ]),
            ].map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))
          )}
        </select>
        <select
          aria-label="Filter task type"
          value={kind}
          onChange={(event) => setKind(event.target.value)}
        >
          <option value="">All task types</option>
          <option>Reply needed</option>
          <option>Follow-up</option>
          <option>Documents</option>
        </select>
        <select
          aria-label="Task completion status"
          value={completed ? "completed" : "open"}
          onChange={(event) => {
            setCompleted(event.target.value === "completed");
            onDue("all");
          }}
        >
          <option value="open">
            To do ({matching.filter((task) => !task.completed).length})
          </option>
          <option value="completed">
            Completed ({matching.filter((task) => task.completed).length})
          </option>
        </select>
      </div>
      {staff?.error && (
        <p className="dw-assignment-note" role="status">
          {staff.error} Owner filtering is temporarily unavailable.
        </p>
      )}
      <div
        className="dw-due-filters"
        role="group"
        aria-label="Filter tasks by due date"
      >
        {dueOptions.map((option) => (
          <button
            type="button"
            key={option.value}
            className={due === option.value ? "is-active" : ""}
            aria-pressed={due === option.value}
            onClick={() => onDue(option.value)}
          >
            {option.label}
            <span>
              {option.value === "all"
                ? statusTasks.length
                : statusTasks.filter(
                    (task) => taskDueGroup(task, now) === option.value,
                  ).length}
            </span>
          </button>
        ))}
      </div>
      {displayed.length ? (
        <div className="dw-task-list">
          {displayed.map((task) => {
            const contact = contacts.get(task.contactId)!;
            const application = applications.get(task.applicationId)!;
            const group = taskDueGroup(task, now);
            return (
              <article
                className={`dw-task-row ${task.completed ? "is-completed" : ""}`}
                key={task.id}
              >
                <button
                  className="dw-complete"
                  type="button"
                  aria-label={`${task.completed ? "Reopen" : "Complete"} ${task.title} for ${contact.name}`}
                  aria-pressed={task.completed}
                  title={task.completed ? "Reopen task" : "Mark complete"}
                  onClick={() =>
                    onChange((current) => ({
                      ...current,
                      tasks: current.tasks.map((item) =>
                        item.id === task.id
                          ? { ...item, completed: !item.completed }
                          : item,
                      ),
                    }))
                  }
                >
                  {task.completed && <Icon name="check" size={15} />}
                </button>
                <Avatar name={contact.name} small />
                <div className="dw-task-main">
                  <button
                    type="button"
                    className="dw-customer-link"
                    onClick={() =>
                      onOpenContact(task.contactId, task.applicationId)
                    }
                  >
                    {contact.name}
                  </button>
                  <p>{task.title}</p>
                  <span>
                    {application.product} ·{" "}
                    {ownerLabel(task.applicationId, task.contactId)}
                  </span>
                </div>
                <div className="dw-task-context">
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
                  <span
                    className={
                      !task.completed && group === "overdue" ? "is-overdue" : ""
                    }
                  >
                    {!task.completed && group === "overdue"
                      ? "Overdue · "
                      : group === "today"
                        ? "Today · "
                        : ""}
                    {taskDueLabel(task.due)}
                  </span>
                </div>
                <button
                  type="button"
                  className="ln-button-secondary dw-open"
                  onClick={() =>
                    onOpenContact(task.contactId, task.applicationId)
                  }
                  aria-label={`Open WhatsApp for ${contact.name}`}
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
            search || owner || kind || due !== "all"
              ? "No tasks match these filters"
              : completed
                ? "No completed tasks yet"
                : "Your task list is clear"
          }
          description={
            search || owner || kind || due !== "all"
              ? "Try another date, campaign, owner or task type."
              : completed
                ? "Completed tasks stay here so you can revisit or reopen them."
                : "New follow-ups and document requests will appear here."
          }
        />
      )}
    </section>
  );
}

function DocumentsPanel({
  data,
  model,
  onOpenContact,
}: Pick<WorkspacePageProps, "data" | "onOpenContact"> & {
  model: DashboardModel;
}) {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");
  const matching = model.documentGaps.filter(
    ({ contact, application, missing, unverified }) =>
      (status === "all" ||
        (status === "missing" ? missing > 0 : unverified > 0)) &&
      `${contact.name} ${contact.phone} ${application.product} ${application.documents.map((document) => document.name).join(" ")}`
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
  );
  return (
    <section
      className="ln-panel dw-work-panel"
      aria-labelledby="dw-documents-title"
    >
      <header className="dw-section-header">
        <div>
          <h2 id="dw-documents-title">Document checks</h2>
          <p>
            Follow up on missing documents and review files already received.
          </p>
        </div>
        <span className="dw-section-count">
          {matching.length} {matching.length === 1 ? "lead" : "leads"}
        </span>
      </header>
      <div className="dw-toolbar">
        <label className="dw-search">
          <Icon name="search" size={17} />
          <input
            aria-label="Search document checks"
            placeholder="Search customer or document…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <select
          aria-label="Filter document checks"
          value={status}
          onChange={(event) => setStatus(event.target.value)}
        >
          <option value="all">All checklist gaps</option>
          <option value="missing">Missing documents</option>
          <option value="unverified">Awaiting verification</option>
        </select>
      </div>
      <p className="dw-document-summary">
        <span>
          <i className="dw-status-dot" />
          {model.missingDocumentCount} missing
        </span>
        <span>
          <i className="dw-status-dot is-blue" />
          {model.pendingVerificationCount} awaiting verification
        </span>
        <span>Across open leads in the selected campaign scope</span>
      </p>
      {matching.length ? (
        <div className="dw-document-list">
          {matching.map(({ application, contact, missing, unverified }) => {
            const campaigns = data.campaigns.filter((campaign) =>
              campaign.leads.some(
                (lead) =>
                  lead.applicationId === application.id &&
                  lead.contactId === contact.id,
              ),
            );
            return (
              <article className="dw-document-row" key={application.id}>
                <div className="dw-document-customer">
                  <Avatar name={contact.name} small />
                  <div>
                    <button
                      type="button"
                      className="dw-customer-link"
                      onClick={() => onOpenContact(contact.id, application.id)}
                    >
                      {contact.name}
                    </button>
                    <span>
                      {application.product} · {application.stage}
                    </span>
                    {campaigns.length > 0 && (
                      <small>
                        {campaigns.map((campaign) => campaign.name).join(", ")}
                      </small>
                    )}
                  </div>
                </div>
                <div className="dw-document-checks">
                  {missing > 0 && (
                    <div>
                      <Badge tone="orange">{missing} missing</Badge>
                      <p>
                        {application.documents
                          .filter((document) => !document.received)
                          .map((document) => document.name)
                          .join(", ")}
                      </p>
                    </div>
                  )}
                  {unverified > 0 && (
                    <div>
                      <Badge tone="blue">{unverified} to verify</Badge>
                      <p>
                        {application.documents
                          .filter(
                            (document) =>
                              document.received && !document.verified,
                          )
                          .map((document) => document.name)
                          .join(", ")}
                      </p>
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className="ln-button-secondary dw-open"
                  onClick={() => onOpenContact(contact.id, application.id)}
                  aria-label={`Review lead and documents for ${contact.name}`}
                >
                  Review lead <Icon name="arrow-right" size={15} />
                </button>
              </article>
            );
          })}
        </div>
      ) : (
        <EmptyState
          title={
            search || status !== "all"
              ? "No document checks match"
              : "Document checklists are up to date"
          }
          description={
            search || status !== "all"
              ? "Try another search, campaign or document status."
              : "Open leads with missing or unverified checklist items will appear here."
          }
        />
      )}
    </section>
  );
}
