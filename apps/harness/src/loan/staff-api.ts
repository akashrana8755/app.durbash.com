import { loanFetch, STAFF_SESSION } from "./staff-http";
import {
  WorkspaceRequestError,
  workspaceTransport,
  type WorkspaceSnapshot,
  type WorkspaceTransport,
} from "./workspace-store";
import type { LoanData } from "./types";

export type StaffRole = "OWNER" | "MANAGER" | "ADVISOR";
export interface StaffMember {
  principalId: string;
  displayName: string;
  email: string;
  role: StaffRole;
  status: "ACTIVE" | "SUSPENDED";
  lastLoginAt?: string | null;
}
export interface StaffSession {
  user: StaffMember;
  expiresAt: string;
}
export interface StaffInvitation {
  id: string;
  email: string;
  role: StaffRole;
  expiresAt: string;
  createdAt: string;
  status: "PENDING" | "ACCEPTED" | "REVOKED" | "EXPIRED";
}
export interface StaffAudit {
  id: string;
  actorPrincipalId: string;
  action: string;
  targetPrincipalId?: string;
  details: object;
  createdAt: string;
}
export interface LeadAssignment {
  leadId: string;
  principalId: string;
  assignedAt: string;
  assignedByPrincipalId: string;
}

export async function staffRequest<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const response = await loanFetch(STAFF_SESSION, `/api/v1/${path}`, {
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const detail =
      payload && typeof payload === "object" && "error" in payload
        ? payload.error
        : null;
    const message =
      detail &&
      typeof detail === "object" &&
      "message" in detail &&
      typeof detail.message === "string"
        ? detail.message
        : null;
    throw new WorkspaceRequestError(
      response.status,
      message ??
        (response.status === 401
          ? "Sign in to continue."
          : "This staff request could not be completed."),
    );
  }
  return payload as T;
}
export async function readStaffSession(): Promise<StaffSession> {
  const session = await staffRequest<StaffSession>("loan-auth/session");
  if (
    !session?.user ||
    !["OWNER", "MANAGER", "ADVISOR"].includes(session.user.role) ||
    session.user.status !== "ACTIVE" ||
    typeof session.user.principalId !== "string" ||
    typeof session.user.email !== "string" ||
    typeof session.user.displayName !== "string" ||
    !Number.isFinite(Date.parse(session.expiresAt))
  ) {
    throw new WorkspaceRequestError(
      502,
      "The server returned an invalid staff session.",
    );
  }
  return session;
}

export async function updateStaffProfile(
  displayName: string,
): Promise<StaffMember> {
  const name = displayName.trim();
  if (!name || name.length > 160 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) {
    throw new WorkspaceRequestError(
      400,
      "Enter a name between 1 and 160 characters without control characters.",
    );
  }
  const result = await staffMutation<{ user: StaffMember }>(
    "loan-auth/profile",
    { displayName: name },
    "PATCH",
  );
  const user = result?.user;
  if (
    !user ||
    typeof user.principalId !== "string" ||
    typeof user.email !== "string" ||
    typeof user.displayName !== "string" ||
    !user.displayName.trim() ||
    user.displayName.length > 160 ||
    !["OWNER", "MANAGER", "ADVISOR"].includes(user.role) ||
    user.status !== "ACTIVE"
  ) {
    throw new WorkspaceRequestError(
      502,
      "The server returned an invalid profile. Reload to check your saved name.",
    );
  }
  return user;
}

export const staffMutation = <T>(
  path: string,
  body: unknown = {},
  method = "POST",
) => staffRequest<T>(path, { method, body: JSON.stringify(body) });

const equal = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
const contactKeys = [
  "name",
  "city",
  "language",
  "email",
  "state",
  "occupation",
  "employer",
];
const applicationKeys = [
  "amount",
  "lender",
  "details",
  "documents",
  "stage",
  "closure",
  "lifecycleHistory",
  "stageEnteredAt",
];

/** Converts the existing form edits into one revision-checked lead command.
 * Unsupported changes fail explicitly; a filtered advisor snapshot is never posted wholesale. */
export function advisorPatch(before: LoanData, after: LoanData) {
  for (const key of [
    "campaigns",
    "agents",
    "templates",
    "documents",
    "funnels",
    "messages",
  ] as const)
    if (!equal(before[key], after[key]))
      throw new Error("Your role cannot change workspace configuration.");
  for (const key of ["contacts", "applications", "tasks"] as const)
    if (
      !equal(
        before[key].map((item) => item.id).sort(),
        after[key].map((item) => item.id).sort(),
      )
    )
      throw new Error(
        "Ask a manager to create or remove customers, leads or tasks.",
      );
  const contacts = after.contacts.filter(
    (item) =>
      !equal(
        item,
        before.contacts.find((old) => old.id === item.id),
      ),
  );
  const leads = after.applications.filter(
    (item) =>
      !equal(
        item,
        before.applications.find((old) => old.id === item.id),
      ),
  );
  const tasks = after.tasks.filter(
    (item) =>
      !equal(
        item,
        before.tasks.find((old) => old.id === item.id),
      ),
  );
  if (contacts.length > 1 || leads.length > 1)
    throw new Error("Save one lead at a time.");
  const lead =
    leads[0] ??
    after.applications.find((item) => item.id === tasks[0]?.applicationId) ??
    after.applications.find((item) => item.contactId === contacts[0]?.id);
  if (
    !lead ||
    contacts.some((item) => item.id !== lead.contactId) ||
    tasks.some((item) => item.applicationId !== lead.id)
  )
    throw new Error("These edits must belong to one assigned lead.");
  const patch = (previous: object, next: object, allowed: string[]) => {
    const old = previous as Record<string, unknown>;
    const current = next as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(old), ...Object.keys(current)])) {
      if (equal(old[key], current[key])) continue;
      if (!allowed.includes(key))
        throw new Error(`Ask a manager to change ${key}.`);
      if (current[key] === undefined && key !== "closure")
        throw new Error(`This form cannot clear ${key}; ask a manager.`);
      result[key] = current[key] === undefined ? null : current[key];
    }
    return result;
  };
  const contact = contacts[0]
    ? patch(
        before.contacts.find((item) => item.id === contacts[0]!.id)!,
        contacts[0],
        contactKeys,
      )
    : undefined;
  const application = leads[0]
    ? patch(
        before.applications.find((item) => item.id === lead.id)!,
        lead,
        applicationKeys,
      )
    : undefined;
  for (const task of tasks)
    patch(
      before.tasks.find((item) => item.id === task.id)!,
      task,
      ["completed"],
    );
  return {
    leadId: lead.id,
    contact,
    application,
    ...(tasks.length
      ? { tasks: tasks.map(({ id, completed }) => ({ id, completed })) }
      : {}),
  };
}
export function staffWorkspaceTransport(
  role: () => StaffRole | undefined,
): WorkspaceTransport {
  let previous: WorkspaceSnapshot | undefined;
  return {
    load: async (token) => {
      const result = await workspaceTransport.load(token);
      previous = result;
      return result;
    },
    import: async (token, snapshot) => {
      if (role() === "ADVISOR")
        throw new WorkspaceRequestError(
          403,
          "Only managers can import customers.",
        );
      const result = await workspaceTransport.import!(token, snapshot);
      previous = result;
      return result;
    },
    save: async (token, snapshot) => {
      if (role() !== "ADVISOR") {
        const result = await workspaceTransport.save(token, snapshot);
        previous = result;
        return result;
      }
      if (!previous)
        throw new WorkspaceRequestError(
          409,
          "Reload your assigned leads before editing.",
        );
      if (equal(previous.data, snapshot.data)) return previous;
      let patch;
      try {
        patch = advisorPatch(previous.data, snapshot.data);
      } catch (error) {
        throw new WorkspaceRequestError(
          422,
          error instanceof Error
            ? error.message
            : "This edit is not permitted.",
        );
      }
      const { leadId, ...changes } = patch;
      const result = await staffMutation<WorkspaceSnapshot>(
        `loan-staff/leads/${encodeURIComponent(leadId)}`,
        { ...changes, expectedRevision: snapshot.revision },
        "PATCH",
      );
      previous = result;
      return result;
    },
  };
}
