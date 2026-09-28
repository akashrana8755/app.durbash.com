import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  staffMutation,
  staffRequest,
  type LeadAssignment,
  type StaffAudit,
  type StaffInvitation,
  type StaffMember,
  type StaffRole,
  type StaffSession,
} from "./staff-api";
import { useWorkspaceActions } from "./WorkspaceActions";
import { PageHeader } from "./ui";
import "./Staff.css";

interface StaffContextValue {
  session: StaffSession;
  members: StaffMember[];
  assignments: LeadAssignment[];
  loaded: boolean;
  error: string;
  refresh: () => Promise<void>;
  updateProfile: (displayName: string) => Promise<StaffMember>;
}
const StaffContext = createContext<StaffContextValue | null>(null);
export const useStaff = () => useContext(StaffContext);
const staffTime = (value: string) =>
  new Date(value).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short",
  });
export const roleLabel = (role: StaffRole) =>
  role[0] + role.slice(1).toLowerCase();

export function StaffProvider({
  session,
  onUpdateProfile,
  children,
}: {
  session: StaffSession | null;
  onUpdateProfile: (displayName: string) => Promise<StaffMember>;
  children: ReactNode;
}) {
  const [members, setMembers] = useState<StaffMember[]>([]);
  const [assignments, setAssignments] = useState<LeadAssignment[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [accessError, setAccessError] = useState("");
  const refreshVersion = useRef(0);
  const refresh = useCallback(async () => {
    if (!session) return;
    const version = ++refreshVersion.current;
    try {
      const [assignmentResult, memberResult] = await Promise.all([
        staffRequest<{ assignments: LeadAssignment[] }>(
          "loan-staff/assignments",
        ),
        session.user.role === "ADVISOR"
          ? Promise.resolve({ members: [session.user] })
          : staffRequest<{ members: StaffMember[] }>("loan-team/members"),
      ]);
      if (version !== refreshVersion.current) return;
      setMembers(memberResult.members);
      setAssignments(assignmentResult.assignments);
      setLoaded(true);
      setAccessError("");
    } catch (error) {
      if (version !== refreshVersion.current) return;
      setLoaded(false);
      setAccessError(
        "Team assignments could not be loaded. Refresh to try again.",
      );
      throw error;
    }
  }, [session]);
  const updateProfile = async (displayName: string) => {
    const user = await onUpdateProfile(displayName);
    // A read started before the save must not restore the previous name.
    refreshVersion.current++;
    setMembers((current) =>
      current.map((member) =>
        member.principalId === user.principalId
          ? { ...member, displayName: user.displayName }
          : member,
      ),
    );
    return user;
  };
  useEffect(() => {
    const load = () => {
      void refresh().catch(() => {
        setMembers([]);
        setAssignments([]);
      });
    };
    load();
    if (!session) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, 15_000);
    window.addEventListener("focus", load);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", load);
    };
  }, [refresh, session]);
  return (
    <StaffContext.Provider
      value={
        session
          ? {
              session,
              members,
              assignments,
              loaded,
              error: accessError,
              refresh,
              updateProfile,
            }
          : null
      }
    >
      {children}
    </StaffContext.Provider>
  );
}

export function LeadAssignmentPicker({ leadId }: { leadId?: string }) {
  const staff = useStaff();
  const workspace = useWorkspaceActions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!staff || !leadId)
    return <span className="ln-muted">No lead selected</span>;
  if (!staff.loaded)
    return (
      <span className="ln-muted" role={staff.error ? "alert" : "status"}>
        {staff.error || "Loading assignment…"}
      </span>
    );
  const assignment = staff.assignments.find((item) => item.leadId === leadId);
  if (staff.session.user.role === "ADVISOR")
    return <span>{staff.session.user.displayName}</span>;
  return (
    <span className="ln-staff-assignment">
      <select
        aria-label="Assigned staff advisor"
        value={assignment?.principalId ?? ""}
        disabled={busy || !workspace?.ready}
        onChange={(event) => {
          const principalId = event.target.value || null;
          setBusy(true);
          setError("");
          void staffMutation(
            `loan-staff/leads/${encodeURIComponent(leadId)}/assignment`,
            { principalId },
            "PUT",
          )
            .then(async () => {
              await staff.refresh();
              await workspace?.refreshMetadata();
            })
            .catch((error) =>
              setError(
                error instanceof Error ? error.message : "Assignment failed.",
              ),
            )
            .finally(() => setBusy(false));
        }}
      >
        <option value="">Unassigned</option>
        {staff.members
          .filter(
            (member) =>
              member.status === "ACTIVE" ||
              member.principalId === assignment?.principalId,
          )
          .map((member) => (
            <option
              key={member.principalId}
              value={member.principalId}
              disabled={member.status !== "ACTIVE"}
            >
              {member.displayName} ·{" "}
              {member.status === "ACTIVE"
                ? roleLabel(member.role)
                : "Deactivated"}
            </option>
          ))}
      </select>
      {error && <small role="alert">{error}</small>}
    </span>
  );
}

export function TeamPage() {
  const staff = useStaff();
  const [invitations, setInvitations] = useState<StaffInvitation[]>([]);
  const [events, setEvents] = useState<StaffAudit[]>([]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<StaffRole>("ADVISOR");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [inviteUrl, setInviteUrl] = useState("");
  const refresh = useCallback(async () => {
    if (staff?.session.user.role !== "OWNER") return;
    const [invites, audit] = await Promise.all([
      staffRequest<{ invitations: StaffInvitation[] }>("loan-team/invitations"),
      staffRequest<{ events: StaffAudit[] }>("loan-team/audit"),
    ]);
    setInvitations(invites.invitations);
    setEvents(audit.events);
  }, [staff?.session.user.role]);
  useEffect(() => {
    void refresh().catch((error) =>
      setError(error instanceof Error ? error.message : "Unable to load team."),
    );
  }, [refresh]);
  if (!staff) return null;
  if (staff.session.user.role !== "OWNER")
    return <p>Team settings are available to the workspace owner.</p>;
  const mutate = async (action: () => Promise<unknown>, message: string) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      await staff.refresh();
      await refresh();
      setNotice(message);
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "This change could not be saved.",
      );
    } finally {
      setBusy(false);
    }
  };
  const memberName = (id: string) =>
    staff.members.find((item) => item.principalId === id)?.displayName ??
    "Staff member";
  return (
    <div className="ln-staff-page">
      <PageHeader
        eyebrow="SETTINGS"
        title="Team"
        description="Invite your team and control access to customer records."
      />
      {staff.error && (
        <p className="ln-connection-error" role="alert">
          {staff.error}
        </p>
      )}
      {error && (
        <p className="ln-connection-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="ln-manage-notice" role="status">
          {notice}
        </p>
      )}
      <section className="ln-panel ln-staff-card">
        <h2>Invite a team member</h2>
        <p>
          Invitations are tied to a verified email address. Share the private
          invitation link with the intended recipient.
        </p>
        <form
          className="ln-staff-invite"
          onSubmit={(event) => {
            event.preventDefault();
            setInviteUrl("");
            void mutate(async () => {
              const result = await staffMutation<{
                invitation: StaffInvitation;
                invitationUrl: string;
              }>("loan-team/invitations", { email: email.trim(), role });
              setInviteUrl(result.invitationUrl);
              setEmail("");
            }, "Invitation created. Share the link privately; no email has been sent.");
          }}
        >
          <label className="ln-field">
            Email address
            <input
              type="email"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="advisor@youragency.com"
              maxLength={254}
            />
          </label>
          <label className="ln-field">
            Role
            <select
              value={role}
              onChange={(event) => setRole(event.target.value as StaffRole)}
            >
              <option value="ADVISOR">Advisor</option>
              <option value="MANAGER">Manager</option>
              <option value="OWNER">Owner</option>
            </select>
          </label>
          <button className="ln-button-primary" disabled={busy}>
            Create invitation
          </button>
        </form>
        {inviteUrl && (
          <div className="ln-staff-invite-link">
            <label className="ln-field">
              Invitation link
              <input
                readOnly
                value={inviteUrl}
                onFocus={(event) => event.target.select()}
              />
            </label>
            <button
              className="ln-button-secondary"
              onClick={() => {
                void navigator.clipboard
                  .writeText(inviteUrl)
                  .then(() => setNotice("Invitation link copied."))
                  .catch(() =>
                    setNotice("Select and copy the invitation link above."),
                  );
              }}
            >
              Copy link
            </button>
            <button
              className="ln-button-ghost"
              onClick={() => setInviteUrl("")}
            >
              Hide link
            </button>
          </div>
        )}
        <div className="ln-staff-role-guide">
          <p>
            <strong>Owner</strong> Full access, staff and security settings.
          </p>
          <p>
            <strong>Manager</strong> Campaigns, all leads and assignments.
          </p>
          <p>
            <strong>Advisor</strong> Assigned leads, customer documents and
            conversations.
          </p>
        </div>
      </section>
      <section className="ln-panel ln-staff-card">
        <h2>Team members</h2>
        <div className="ln-staff-table-wrap">
          <table className="ln-staff-table">
            <thead>
              <tr>
                <th>Member</th>
                <th>Role</th>
                <th>Status</th>
                <th>Last login · IST</th>
                <th>Access</th>
              </tr>
            </thead>
            <tbody>
              {staff.members.map((member) => (
                <tr key={member.principalId}>
                  <td>
                    <strong>
                      {member.displayName}
                      {member.principalId === staff.session.user.principalId
                        ? " (you)"
                        : ""}
                    </strong>
                    <small>{member.email}</small>
                  </td>
                  <td>
                    <select
                      aria-label={`Role for ${member.email}`}
                      disabled={busy}
                      value={member.role}
                      onChange={(event) => {
                        const role = event.target.value;
                        if (
                          window.confirm(
                            `Change ${member.displayName}'s role to ${role.toLowerCase()}? Their access will update immediately.`,
                          )
                        )
                          void mutate(
                            () =>
                              staffMutation(
                                `loan-team/members/${encodeURIComponent(member.principalId)}`,
                                { role },
                                "PATCH",
                              ),
                            "Role updated.",
                          );
                      }}
                    >
                      {["OWNER", "MANAGER", "ADVISOR"].map((role) => (
                        <option key={role} value={role}>
                          {roleLabel(role as StaffRole)}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    {member.status === "ACTIVE" ? "Active" : "Deactivated"}
                  </td>
                  <td>
                    {member.lastLoginAt
                      ? staffTime(member.lastLoginAt)
                      : "Not signed in"}
                  </td>
                  <td>
                    <div className="ln-staff-actions">
                      <button
                        className="ln-button-ghost"
                        disabled={busy}
                        onClick={() => {
                          if (
                            window.confirm(
                              `Sign ${member.displayName} out of every browser?`,
                            )
                          )
                            void mutate(
                              () =>
                                staffMutation(
                                  `loan-team/members/${encodeURIComponent(member.principalId)}/revoke-sessions`,
                                ),
                              "Sessions revoked.",
                            );
                        }}
                      >
                        Sign out sessions
                      </button>
                      <button
                        className="ln-button-ghost"
                        disabled={busy}
                        onClick={() => {
                          const status =
                            member.status === "ACTIVE" ? "SUSPENDED" : "ACTIVE";
                          if (
                            window.confirm(
                              `${status === "ACTIVE" ? "Reactivate" : "Deactivate"} ${member.displayName}?`,
                            )
                          )
                            void mutate(
                              () =>
                                staffMutation(
                                  `loan-team/members/${encodeURIComponent(member.principalId)}`,
                                  { status },
                                  "PATCH",
                                ),
                              "Member access updated.",
                            );
                        }}
                      >
                        {member.status === "ACTIVE"
                          ? "Deactivate"
                          : "Reactivate"}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section className="ln-panel ln-staff-card">
        <h2>Invitations</h2>
        {!invitations.length ? (
          <p>No invitations yet.</p>
        ) : (
          <ul className="ln-staff-list">
            {invitations.map((invitation) => (
              <li key={invitation.id}>
                <div>
                  <strong>{invitation.email}</strong>
                  <small>
                    {roleLabel(invitation.role)} ·{" "}
                    {invitation.status.toLowerCase()} · expires{" "}
                    {staffTime(invitation.expiresAt)}
                  </small>
                </div>
                {invitation.status === "PENDING" && (
                  <button
                    disabled={busy}
                    className="ln-button-ghost"
                    onClick={() =>
                      void mutate(
                        () =>
                          staffMutation(
                            `loan-team/invitations/${encodeURIComponent(invitation.id)}/revoke`,
                          ),
                        "Invitation revoked.",
                      )
                    }
                  >
                    Revoke invitation
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="ln-panel ln-staff-card">
        <h2>Recent activity</h2>
        <p>Staff access changes and recorded customer actions. Times in IST.</p>
        {!events.length ? (
          <p>No recorded activity.</p>
        ) : (
          <ul className="ln-staff-list">
            {events.map((event) => (
              <li key={event.id}>
                <div>
                  <strong>{event.action.replace(/[_.:]/g, " ")}</strong>
                  <small>
                    {memberName(event.actorPrincipalId)}
                    {event.targetPrincipalId
                      ? ` · ${memberName(event.targetPrincipalId)}`
                      : ""}
                  </small>
                </div>
                <time dateTime={event.createdAt}>
                  {staffTime(event.createdAt)}
                </time>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
