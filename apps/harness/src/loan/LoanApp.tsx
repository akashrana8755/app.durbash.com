import "./loan.css";
import { useEffect, useState, type ReactNode } from "react";
import { DemoHistoryProvider } from "./ConversationHistory";
import { CampaignsPage } from "./CampaignsPage";
import { ContactDrawer, InboxPage } from "./Conversation";
import { createSeedData, loadLoanData, saveLoanData } from "./data";
import { isLoanDeployment } from "./deployment";
import { ManagePage } from "./ManagePages";
import { KnowledgePage } from "./KnowledgePage";
import { CRMPage, DailyWorkPage, DashboardPage } from "./OperationsPages";
import { isDemoMode, ServerWorkspace } from "./WorkspaceConnection";
import type { Page, WorkspacePageProps } from "./types";
import { Avatar, Icon } from "./ui";
import { useWorkspaceActions } from "./WorkspaceActions";
import { loanPageHref, readLoanLocation } from "./navigation";

const navigation: { label: string; pages: { name: Page; icon: string }[] }[] = [
  {
    label: "WORKSPACE",
    pages: [
      { name: "Dashboard", icon: "dashboard" },
      { name: "Daily work", icon: "calendar" },
      { name: "Inbox", icon: "messages" },
      { name: "CRM", icon: "users" },
    ],
  },
  {
    label: "GROWTH",
    pages: [
      { name: "Campaigns", icon: "megaphone" },
      { name: "Funnels", icon: "filter" },
    ],
  },
  {
    label: "MANAGE",
    pages: [
      { name: "AI Agents", icon: "bot" },
      { name: "Templates", icon: "file" },
      { name: "Database", icon: "folder" },
      { name: "Library", icon: "folder" },
      { name: "AI Insights", icon: "sparkles" },
    ],
  },
];
function currentPage(): Page {
  return readLoanLocation(window.location.hash).page;
}

export function LoanApp() {
  if (!isLoanDeployment && isDemoMode) return <DemoLoanApp />;
  return (
    <ServerWorkspace>
      {({ data, onChange, storageControls }) => (
        <LoanWorkspace
          data={data}
          onChange={onChange}
          storageControls={storageControls}
        />
      )}
    </ServerWorkspace>
  );
}

function DemoLoanApp() {
  const [data, setData] = useState(loadLoanData);
  const [storageError, setStorageError] = useState(false);
  useEffect(() => {
    setStorageError(!saveLoanData(data));
  }, [data]);
  return (
    <DemoHistoryProvider data={data} onChange={setData}>
      <LoanWorkspace
        data={data}
        onChange={setData}
        demo
        storageError={storageError}
      />
    </DemoHistoryProvider>
  );
}

function LoanWorkspace({
  data,
  onChange: setData,
  demo = false,
  storageError = false,
  storageControls,
}: {
  data: WorkspacePageProps["data"];
  onChange: WorkspacePageProps["onChange"];
  demo?: boolean;
  storageError?: boolean;
  storageControls?: ReactNode;
}) {
  const [page, setPage] = useState<Page>(currentPage);
  const workspace = useWorkspaceActions();
  const [contactId, setContactId] = useState("");
  const [applicationId, setApplicationId] = useState<string>();
  const [mobileNav, setMobileNav] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  useEffect(() => {
    const change = () => {
      setPage(currentPage());
      setMobileNav(false);
      setContactId("");
    };
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  useEffect(() => {
    document.title = `${page} · Durbash`;
  }, [page]);
  function navigate(next: Page) {
    window.location.hash = loanPageHref(next);
    setPage(next);
    setMobileNav(false);
    setContactId("");
  }
  const props: WorkspacePageProps = {
    data,
    onChange: setData,
    onOpenContact: (id, selectedApplicationId) => {
      setContactId(id);
      setApplicationId(selectedApplicationId);
    },
    onNavigate: navigate,
  };
  const pendingTasks = data.tasks.filter((task) => !task.completed).length;
  return (
    <div className="loan-app">
      <a className="ln-skip-link" href="#loan-main">
        Skip to main content
      </a>
      {mobileNav && (
        <button
          className="ln-sidebar-scrim"
          aria-label="Close navigation"
          onClick={() => setMobileNav(false)}
        />
      )}
      <aside className={`ln-sidebar ${mobileNav ? "is-open" : ""}`}>
        <a
          href="#dashboard"
          className="ln-brand"
          aria-label="Durbash dashboard"
        >
          <img
            src="/durbash-logo-transparent.png"
            alt="Durbash"
            width={1348}
            height={372}
          />
        </a>
        <div className="ln-workspace-switch">
          <span className="ln-workspace-icon">
            <Icon name="briefcase" size={17} />
          </span>
          <div>
            <strong>Loan agency</strong>
            <span>India workspace</span>
          </div>
          <span className="ln-workspace-tag">IN</span>
        </div>
        <nav aria-label="Main navigation">
          {navigation.map((group) => (
            <div className="ln-nav-group" key={group.label}>
              <span className="ln-nav-label">{group.label}</span>
              {group.pages.map((item) => (
                <button
                  key={item.name}
                  className={`ln-nav-item ${page === item.name ? "is-active" : ""}`}
                  aria-current={page === item.name ? "page" : undefined}
                  onClick={() => navigate(item.name)}
                >
                  <Icon name={item.icon} />
                  <span>{item.name}</span>
                  {item.name === "Daily work" && (
                    <span className="ln-nav-count">{pendingTasks}</span>
                  )}
                  {item.name === "AI Insights" && (
                    <span className="ln-nav-new">NEW</span>
                  )}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="ln-sidebar-bottom">
          <div className="ln-channel-card">
            <span className="ln-channel-icon">
              <Icon name="messages" size={18} />
            </span>
            <div>
              <strong>WhatsApp workspace</strong>
              <span>
                <i />{" "}
                {demo
                  ? "Demo · not connected"
                  : workspace?.capabilities?.channel === "whap"
                    ? "Whap simulator connected"
                    : "Sender not configured"}
              </span>
            </div>
          </div>
          <button
            className="ln-profile"
            onClick={() => setHelpOpen((open) => !open)}
            aria-expanded={helpOpen}
          >
            <Avatar name={demo ? "Neha Sharma" : "Workspace"} small />
            <span>
              <strong>{demo ? "Neha Sharma" : "Agency workspace"}</strong>
              <small>
                {demo ? "Workspace admin · Demo" : "Server connection"}
              </small>
            </span>
            <Icon name="chevron-down" size={15} />
          </button>
        </div>
      </aside>
      <div className="ln-app-body">
        <header className="ln-topbar">
          <div className="ln-topbar-left">
            <button
              className="ln-icon-button ln-mobile-menu"
              onClick={() => setMobileNav((open) => !open)}
              aria-label="Open navigation"
              aria-expanded={mobileNav}
            >
              <Icon name="menu" />
            </button>
            <span className="ln-breadcrumb">
              Workspace <Icon name="chevron-right" size={13} />
              <strong>{page}</strong>
            </span>
          </div>
          <div className="ln-topbar-right">
            <span className="ln-demo-pill">
              <span />
              {demo ? "Demo workspace" : "Connected workspace"}
            </span>
            <span className="ln-topbar-time">India · IST</span>
            <button
              className="ln-icon-button"
              aria-label="About this workspace"
              onClick={() => setHelpOpen((open) => !open)}
            >
              <Icon name="help" size={19} />
            </button>
          </div>
        </header>
        {helpOpen && (
          <aside className="ln-workspace-help">
            <div className="ln-title-row">
              <h3>Your Durbash workspace</h3>
              <button
                className="ln-icon-button"
                onClick={() => setHelpOpen(false)}
                aria-label="Close workspace information"
              >
                <Icon name="x" />
              </button>
            </div>
            <p>
              {demo
                ? "This interface uses fictional customers. Changes are saved in this browser."
                : "Changes are saved to your workspace in PostgreSQL. Use Refresh latest to load changes from another browser."}{" "}
              {workspace?.capabilities?.channel === "whap"
                ? "This local workspace sends through the Whap simulator. Applicant uploads are available in CRM; verification and lender decisions require an advisor."
                : "A configured channel is required for message delivery. Lender decisions require an advisor."}
            </p>
            <p>
              Original Durbash orange theme and icon. Amounts in INR; schedules
              in IST.
            </p>
            <div className="ln-title-row">
              {!isLoanDeployment && (
                <a className="ln-button-secondary" href="/developer">
                  Developer harness <Icon name="arrow-up-right" size={14} />
                </a>
              )}
              {demo && (
                <button
                  className="ln-button-ghost"
                  onClick={() => {
                    if (
                      window.confirm(
                        "Reset this demo? This removes the drafts, notes and other demo changes saved in this browser.",
                      )
                    ) {
                      setData(createSeedData());
                      setContactId("");
                      setHelpOpen(false);
                    }
                  }}
                >
                  Reset demo
                </button>
              )}
            </div>
          </aside>
        )}
        {storageControls}
        {storageError && (
          <p className="ln-storage-alert" role="alert">
            Browser storage is unavailable. Your changes will last for this
            visit only.
          </p>
        )}
        <main
          id="loan-main"
          className={`ln-main ${page === "Inbox" ? "ln-main-inbox" : ""}`}
        >
          {page === "Dashboard" && <DashboardPage {...props} />}
          {page === "Daily work" && <DailyWorkPage {...props} />}
          {page === "Inbox" && <InboxPage {...props} />}
          {page === "CRM" && <CRMPage {...props} />}
          {page === "Campaigns" && <CampaignsPage {...props} />}
          {page === "Database" && (
            <KnowledgePage
              mode={demo ? "demo" : "server"}
              onOpenLibrary={() => navigate("Library")}
            />
          )}
          {[
            "Funnels",
            "AI Agents",
            "Templates",
            "Library",
            "AI Insights",
          ].includes(page) && <ManagePage {...props} page={page} />}
        </main>
        <footer className="ln-app-footer">
          <span>
            <img src="/durbash-icon.png" alt="" /> A little more connected. A
            lot more possible.
          </span>
          <span>
            {demo
              ? "Fictional demo data · Saved on this device"
              : workspace?.capabilities?.channel === "whap"
                ? "PostgreSQL workspace · Whap simulator"
                : "PostgreSQL workspace · Sender not configured"}
          </span>
        </footer>
      </div>
      {contactId && (
        <ContactDrawer
          key={contactId}
          {...props}
          contactId={contactId}
          initialApplicationId={applicationId}
          onClose={() => setContactId("")}
        />
      )}
    </div>
  );
}
