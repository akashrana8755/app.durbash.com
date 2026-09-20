import "./loan.css";
import { useEffect, useState } from "react";
import { CampaignsPage } from "./CampaignsPage";
import { ContactDrawer, InboxPage } from "./Conversation";
import { createSeedData, loadLoanData, saveLoanData } from "./data";
import { ManagePage } from "./ManagePages";
import { CRMPage, DailyWorkPage, DashboardPage } from "./OperationsPages";
import type { Page, WorkspacePageProps } from "./types";
import { Avatar, Icon } from "./ui";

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
      { name: "Library", icon: "folder" },
      { name: "AI Insights", icon: "sparkles" },
    ],
  },
];
const slug = (page: Page) => page.toLowerCase().replaceAll(" ", "-");
function currentPage(): Page {
  return (
    navigation
      .flatMap((group) => group.pages)
      .find((item) => `#${slug(item.name)}` === window.location.hash)?.name ??
    "Dashboard"
  );
}

export function LoanApp() {
  const [data, setData] = useState(loadLoanData);
  const [page, setPage] = useState<Page>(currentPage);
  const [contactId, setContactId] = useState("");
  const [applicationId, setApplicationId] = useState<string>();
  const [mobileNav, setMobileNav] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [storageError, setStorageError] = useState(false);
  useEffect(() => {
    setStorageError(!saveLoanData(data));
  }, [data]);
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
    window.location.hash = slug(next);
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
                <i /> Demo · not connected
              </span>
            </div>
          </div>
          <button
            className="ln-profile"
            onClick={() => setHelpOpen((open) => !open)}
            aria-expanded={helpOpen}
          >
            <Avatar name="Neha Sharma" small />
            <span>
              <strong>Neha Sharma</strong>
              <small>Workspace admin · Demo</small>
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
              Demo workspace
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
              This interface uses fictional customers. Changes are saved in this
              browser. WhatsApp delivery, lender decisions, and secure applicant
              uploads are not connected.
            </p>
            <p>
              Original Durbash orange theme and icon. Amounts in INR; schedules
              in IST.
            </p>
            <div className="ln-title-row">
              <a className="ln-button-secondary" href="/developer">
                Developer harness <Icon name="arrow-up-right" size={14} />
              </a>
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
            </div>
          </aside>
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
          {page === "Dashboard" && <DashboardPage {...props} />}
          {page === "Daily work" && <DailyWorkPage {...props} />}
          {page === "Inbox" && <InboxPage {...props} />}
          {page === "CRM" && <CRMPage {...props} />}
          {page === "Campaigns" && <CampaignsPage {...props} />}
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
          <span>Fictional demo data · Saved on this device</span>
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
