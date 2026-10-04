import "./loan.css";
import { useStaff, roleLabel } from "./Staff";
import { SettingsPage } from "./SettingsPage";
import { ProfilePage } from "./ProfilePage";
import { useEffect, useState, type ReactNode } from "react";
import { DemoHistoryProvider } from "./ConversationHistory";
import { CampaignsPage } from "./CampaignsPage";
import { ContactDrawer, InboxPage } from "./Conversation";
import { loadLoanData, saveLoanData } from "./data";
import { isLoanDeployment } from "./deployment";
import { ManagePage } from "./ManagePages";
import { KnowledgePage } from "./KnowledgePage";
import { CRMPage } from "./OperationsPages";
import { DailyWorkPage } from "./DailyWorkPage";
import { DashboardPage } from "./DashboardPage";
import { isDemoMode, ServerWorkspace } from "./WorkspaceConnection";
import type { Page, WorkspacePageProps } from "./types";
import { Icon } from "./ui";
import { AccountMenu, type AccountAction } from "./AccountMenu";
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
      {({
        data,
        onChange,
        storageControls,
        maintenanceControls,
        accountAction,
      }) => (
        <LoanWorkspace
          data={data}
          onChange={onChange}
          storageControls={storageControls}
          maintenanceControls={maintenanceControls}
          accountAction={accountAction}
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
  maintenanceControls,
  accountAction,
}: {
  data: WorkspacePageProps["data"];
  onChange: WorkspacePageProps["onChange"];
  demo?: boolean;
  storageError?: boolean;
  storageControls?: ReactNode;
  maintenanceControls?: ReactNode;
  accountAction?: AccountAction;
}) {
  const staff = useStaff();
  const advisor = staff?.session.user.role === "ADVISOR";
  const allowedPage = (value: Page): Page =>
    value === "Settings" && staff?.session.user.role !== "OWNER"
      ? "Dashboard"
      : value === "Profile" && !staff
        ? "Dashboard"
        : advisor &&
            !["Dashboard", "Daily work", "Inbox", "CRM", "Profile"].includes(
              value,
            )
          ? "CRM"
          : value;
  const [selectedPage, setPage] = useState<Page>(currentPage);
  const page = allowedPage(selectedPage);
  const navigationGroup = navigation.find((group) =>
    group.pages.some((item) => item.name === page),
  );
  const breadcrumbSection = navigationGroup
    ? navigationGroup.label[0] + navigationGroup.label.slice(1).toLowerCase()
    : "Account";
  const workspace = useWorkspaceActions();
  // Hosted simulation is Owner-only; keep the existing local development shortcut.
  const whapTestUrl =
    !demo &&
    staff?.session.user.role === "OWNER" &&
    workspace?.capabilityStatus === "configured" &&
    workspace?.capabilities?.hostedSimulator === true
      ? "/whap/"
      : !demo &&
          (!staff || staff.session.user.role === "OWNER") &&
          workspace?.capabilityStatus === "configured" &&
          workspace?.capabilities?.channel === "whap" &&
          window.location.protocol === "http:" &&
          ["127.0.0.1", "localhost"].includes(window.location.hostname)
        ? `http://${window.location.hostname}:3311/`
        : undefined;
  const [contactId, setContactId] = useState("");
  const [applicationId, setApplicationId] = useState<string>();
  const [mobileNav, setMobileNav] = useState(false);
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
        <nav aria-label="Main navigation">
          {navigation
            .filter((group) => !advisor || group.label === "WORKSPACE")
            .map((group) => (
              <div className="ln-nav-group" key={group.label}>
                <span className="ln-nav-label">{group.label}</span>
                {group.pages
                  .filter(
                    (item) =>
                      !advisor ||
                      ["Dashboard", "Daily work", "Inbox", "CRM"].includes(
                        item.name,
                      ),
                  )
                  .map((item) => (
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
                    </button>
                  ))}
              </div>
            ))}
        </nav>
        <div className="ln-sidebar-footer">
          <img src="/durbash-icon.png" alt="" />
          <span>
            A little more connected.
            <br />A lot more possible.
          </span>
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
            <nav className="ln-breadcrumb" aria-label="Breadcrumb">
              <span className="ln-breadcrumb-section">{breadcrumbSection}</span>
              <Icon name="chevron-right" size={13} />
              <span aria-current="page" title={page}>
                {page}
              </span>
            </nav>
            {demo && <span className="ln-demo-label">Demo workspace</span>}
          </div>
          <div className="ln-topbar-right">
            {storageControls}
            {demo && (
              <span
                className={`ln-save-status ${storageError ? "is-error" : ""}`}
                role="status"
              >
                <i aria-hidden="true" />
                {storageError ? "Couldn't save" : "Saved locally"}
              </span>
            )}
            <AccountMenu
              name={
                staff?.session.user.displayName ??
                (demo ? "Neha Sharma" : "Agency workspace")
              }
              email={staff?.session.user.email}
              subtitle={
                staff
                  ? roleLabel(staff.session.user.role)
                  : demo
                    ? "Workspace admin · Demo"
                    : "Server connection"
              }
              owner={staff?.session.user.role === "OWNER"}
              profile={Boolean(staff)}
              actions={accountAction ? [accountAction] : []}
              whapTestUrl={whapTestUrl}
            />
          </div>
        </header>
        {maintenanceControls}
        {!demo &&
          (workspace?.capabilityStatus === "unconfigured" ||
            workspace?.capabilityStatus === "error") && (
            <div className="ln-connection-notice" role="status">
              <Icon name="messages" size={17} />
              <p>
                {workspace.capabilityStatus === "unconfigured"
                  ? "Messaging is not configured. Your team can work with leads, but cannot send messages yet."
                  : "Messaging setup couldn't be checked. Try again to confirm the available sending options."}
              </p>
              <div>
                {workspace.refreshCapabilities && (
                  <button
                    type="button"
                    className="ln-button-ghost"
                    onClick={() => void workspace.refreshCapabilities?.()}
                  >
                    Check again
                  </button>
                )}
                {staff?.session.user.role === "OWNER" ? (
                  <a href={loanPageHref("Settings", { tab: "connections" })}>
                    Connection settings <Icon name="arrow-right" size={13} />
                  </a>
                ) : (
                  <span>Contact your workspace owner if this continues.</span>
                )}
              </div>
            </div>
          )}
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
          {page === "Settings" && (
            <SettingsPage campaigns={data.campaigns} contacts={data.contacts} />
          )}
          {page === "Profile" && <ProfilePage />}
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
          {["Funnels", "AI Agents", "Templates", "Library"].includes(page) && (
            <ManagePage {...props} page={page} />
          )}
        </main>
        {demo && (
          <footer className="ln-app-footer">
            <span>Fictional demo data · Saved on this device</span>
          </footer>
        )}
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
