import { useEffect, useRef, useState } from "react";
import { ProfileIcon } from "./AccountMenu";
import { roleLabel, useStaff } from "./Staff";
import type { StaffMember, StaffSession } from "./staff-api";
import { loanPageHref } from "./navigation";
import { Badge, Icon, PageHeader } from "./ui";
import "./ProfilePage.css";

function AccountTime({ value }: { value?: string | null }) {
  if (!value || !Number.isFinite(Date.parse(value))) return "Not available";
  return (
    <time dateTime={new Date(value).toISOString()}>
      {new Date(value).toLocaleString("en-IN", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "Asia/Kolkata",
      })}{" "}
      IST
    </time>
  );
}

export function ProfilePage() {
  const staff = useStaff();
  if (!staff) return null;
  return (
    <EditableProfile
      key={`${staff.session.user.principalId}:${staff.session.expiresAt}`}
      session={staff.session}
      updateProfile={staff.updateProfile}
    />
  );
}

function EditableProfile({
  session,
  updateProfile,
}: {
  session: StaffSession;
  updateProfile: (displayName: string) => Promise<StaffMember>;
}) {
  const { user, expiresAt } = session;
  const [name, setName] = useState(user.displayName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const previousName = useRef(user.displayName);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const previous = previousName.current;
    setName((draft) => (draft === previous ? user.displayName : draft));
    previousName.current = user.displayName;
  }, [user.displayName]);
  const saveName = async () => {
    if (busy || !name.trim() || name.trim() === user.displayName) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const saved = await updateProfile(name);
      if (!mounted.current) return;
      setName(saved.displayName);
      setNotice("Your name has been updated.");
    } catch (caught) {
      if (mounted.current)
        setError(
          caught instanceof Error
            ? caught.message
            : "Your name could not be saved. Try again.",
        );
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const accessDescription = {
    OWNER: "Manage the workspace, team access and AI provider settings.",
    MANAGER: "Manage campaigns, leads and advisor assignments.",
    ADVISOR: "Work with your assigned leads, documents and conversations.",
  }[user.role];

  return (
    <div className="ln-profile-page">
      <PageHeader
        eyebrow="YOUR ACCOUNT"
        title="Profile"
        description="Your personal details and access to this workspace."
      />
      <section
        className="ln-panel ln-profile-overview"
        aria-label="Your account"
      >
        <span className="ln-profile-portrait">
          <ProfileIcon />
        </span>
        <div className="ln-profile-intro">
          <h2>{user.displayName}</h2>
          <p>{user.email}</p>
          <Badge tone="orange">{roleLabel(user.role)}</Badge>
        </div>
        <Badge tone={user.status === "ACTIVE" ? "green" : "neutral"}>
          {user.status === "ACTIVE" ? "Active account" : "Suspended account"}
        </Badge>
      </section>
      <div className="ln-profile-details">
        <section
          className="ln-panel ln-profile-card"
          aria-labelledby="profile-details-title"
        >
          <h2 id="profile-details-title">
            <Icon name="user" />
            Personal details
          </h2>
          <form
            className="ln-profile-name-form"
            onSubmit={(event) => {
              event.preventDefault();
              void saveName();
            }}
          >
            <label className="ln-field" htmlFor="staff-display-name">
              Display name
              <input
                id="staff-display-name"
                aria-label="Display name"
                value={name}
                maxLength={160}
                required
                disabled={busy}
                autoComplete="name"
                onChange={(event) => {
                  setName(event.target.value);
                  setError("");
                  setNotice("");
                }}
              />
            </label>
            <button
              className="ln-button-primary"
              type="submit"
              disabled={
                busy || !name.trim() || name.trim() === user.displayName
              }
            >
              {busy ? "Saving name…" : "Save name"}
            </button>
            {error && (
              <p className="ln-profile-save-error" role="alert">
                {error}
              </p>
            )}
            {notice && (
              <p className="ln-profile-save-notice" role="status">
                {notice}
              </p>
            )}
          </form>
          <dl>
            <div>
              <dt>Email address</dt>
              <dd>{user.email}</dd>
            </div>
          </dl>
          <p className="ln-profile-hint">
            Your display name appears across this workspace. Your email is
            managed by your sign-in provider.
          </p>
        </section>
        <section
          className="ln-panel ln-profile-card"
          aria-labelledby="profile-access-title"
        >
          <h2 id="profile-access-title">
            <Icon name="shield" />
            Workspace access
          </h2>
          <dl>
            <div>
              <dt>Role</dt>
              <dd>{roleLabel(user.role)}</dd>
            </div>
            <div>
              <dt>Access</dt>
              <dd>{accessDescription}</dd>
            </div>
          </dl>
          {user.role === "OWNER" ? (
            <a className="ln-profile-link" href={loanPageHref("Settings")}>
              Manage team <Icon name="arrow-right" size={15} />
            </a>
          ) : (
            <p className="ln-profile-hint">
              Contact your workspace Owner to change your access.
            </p>
          )}
        </section>
      </div>
      <section
        className="ln-panel ln-profile-card"
        aria-labelledby="profile-session-title"
      >
        <h2 id="profile-session-title">
          <Icon name="clock" />
          Sign-in activity
        </h2>
        <dl className="ln-profile-session">
          <div>
            <dt>Last sign-in</dt>
            <dd>
              <AccountTime value={user.lastLoginAt} />
            </dd>
          </div>
          <div>
            <dt>Current session ends</dt>
            <dd>
              <AccountTime value={expiresAt} />
            </dd>
          </div>
        </dl>
        <p className="ln-profile-hint">
          Times are shown in India Standard Time. You can sign out from the
          account menu at any time.
        </p>
      </section>
    </div>
  );
}
