import { TeamPage, useStaff } from "./Staff";
import { AIProviderPage } from "./AIProviderPage";
import { ConnectionsPage } from "./ConnectionsPage";
import { MessagingPage } from "./MessagingPage";
import { loanPageHref, useLoanLocation } from "./navigation";
import "./AIProviderPage.css";

export function SettingsPage({
  campaigns = [],
  contacts = [],
}: {
  campaigns?: { id: string; name: string }[];
  contacts?: { id: string; name: string }[];
}) {
  const staff = useStaff();
  const { params } = useLoanLocation();
  const tab = params.get("tab");
  const provider = tab === "ai-provider";
  const connections = tab === "connections";
  const messaging = tab === "messaging";
  if (staff?.session.user.role !== "OWNER") return null;
  return (
    <div className="ln-settings-page">
      <nav className="ln-settings-tabs" aria-label="Settings sections">
        <a
          href={loanPageHref("Settings")}
          aria-current={
            !provider && !connections && !messaging ? "page" : undefined
          }
        >
          Team
        </a>
        <a
          href={loanPageHref("Settings", { tab: "messaging" })}
          aria-current={messaging ? "page" : undefined}
        >
          Messaging
        </a>
        <a
          href={loanPageHref("Settings", { tab: "ai-provider" })}
          aria-current={provider ? "page" : undefined}
        >
          AI Provider
        </a>
        <a
          href={loanPageHref("Settings", { tab: "connections" })}
          aria-current={connections ? "page" : undefined}
        >
          Connections
        </a>
      </nav>
      {messaging ? (
        <MessagingPage campaigns={campaigns} contacts={contacts} />
      ) : provider ? (
        <AIProviderPage />
      ) : connections ? (
        <ConnectionsPage />
      ) : (
        <TeamPage />
      )}
    </div>
  );
}
