import { endpointUrl } from "../api";
import type { LoanData } from "./types";

export type HumanReplyCategory =
  "CUSTOMER_REQUEST" | "AI_HANDOFF" | "REPLY_FAILED";
export interface HumanReplyItem {
  id: string;
  contactId: string;
  contactName: string;
  leadId: string;
  campaignId: string;
  campaignName: string;
  category: HumanReplyCategory;
  reason: string;
  reasonCode: string;
  waitingSince: string;
  dueAt: string | null;
  overdue: boolean;
  advisor: string;
  reconciliationRequired: boolean;
  processingBlocked: boolean;
}
export interface HumanReplyQueue {
  items: HumanReplyItem[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  asOf: string;
}
export class HumanReplyQueueError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export function queueAfterFailure(
  queue: HumanReplyQueue | null,
  error: unknown,
): HumanReplyQueue | null {
  return error instanceof HumanReplyQueueError &&
    [401, 403].includes(error.status)
    ? null
    : queue;
}
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const date = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const nonnegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export function parseHumanReplyQueue(value: unknown): HumanReplyQueue {
  if (
    !record(value) ||
    !Array.isArray(value.items) ||
    !nonnegative(value.total) ||
    !nonnegative(value.limit) ||
    value.limit < 1 ||
    !nonnegative(value.offset) ||
    typeof value.hasMore !== "boolean" ||
    !date(value.asOf)
  )
    throw new HumanReplyQueueError(
      502,
      "The server returned an invalid human reply queue. Refresh to try again.",
    );
  for (const item of value.items) {
    if (
      !record(item) ||
      ![
        "id",
        "contactId",
        "contactName",
        "leadId",
        "campaignId",
        "campaignName",
        "reason",
        "reasonCode",
        "advisor",
      ].every((key) => typeof item[key] === "string") ||
      !["CUSTOMER_REQUEST", "AI_HANDOFF", "REPLY_FAILED"].includes(
        String(item.category),
      ) ||
      !date(item.waitingSince) ||
      !(item.dueAt === null || date(item.dueAt)) ||
      typeof item.overdue !== "boolean" ||
      typeof item.reconciliationRequired !== "boolean" ||
      typeof item.processingBlocked !== "boolean"
    )
      throw new HumanReplyQueueError(
        502,
        "The server returned an invalid human reply queue. Refresh to try again.",
      );
  }
  if (
    value.items.length > value.limit ||
    value.items.length > value.total ||
    new Set(value.items.map((item: HumanReplyItem) => item.id)).size !==
      value.items.length
  )
    throw new HumanReplyQueueError(
      502,
      "The server returned an invalid human reply queue. Refresh to try again.",
    );
  return value as unknown as HumanReplyQueue;
}
export async function loadHumanReplyQueue(
  token: string,
  offset: number,
  signal: AbortSignal,
  limit = 50,
): Promise<HumanReplyQueue> {
  if (!token.trim())
    throw new HumanReplyQueueError(
      401,
      "Reconnect your workspace to see customers who need a human reply.",
    );
  const query = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
  });
  let response: Response;
  try {
    response = await fetch(
      endpointUrl(`/api/v1/loan-workspace/human-reply-queue?${query}`),
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token.trim()}`,
          Accept: "application/json",
        },
        cache: "no-store",
        credentials: "omit",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      },
    );
  } catch {
    if (signal.aborted)
      throw new DOMException("Queue request cancelled", "AbortError");
    throw new HumanReplyQueueError(
      0,
      "Cannot refresh the human reply queue. Check your connection and try again.",
    );
  }
  if (!response.ok)
    throw new HumanReplyQueueError(
      response.status,
      response.status === 401
        ? "Your workspace session expired. Reconnect to refresh this queue."
        : response.status === 403
          ? "You do not have permission to view this queue."
          : response.status === 404
            ? "The human reply queue is not available on this server yet."
            : "Unable to refresh the human reply queue. Try again shortly.",
    );
  const result: unknown = await response.json().catch(() => null);
  return parseHumanReplyQueue(result);
}
export function sortHumanReplyItems(
  items: readonly HumanReplyItem[],
): HumanReplyItem[] {
  return [...items].sort(
    (a, b) =>
      Number(b.reconciliationRequired) - Number(a.reconciliationRequired) ||
      Number(b.overdue) - Number(a.overdue) ||
      Date.parse(a.waitingSince) - Date.parse(b.waitingSince) ||
      a.id.localeCompare(b.id),
  );
}
export function waitingTime(since: string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  if (!Number.isFinite(minutes) || minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
  return `${Math.floor(hours / 24)}d${hours % 24 ? ` ${hours % 24}h` : ""}`;
}

/** Demo mode derives its queue from the supplied workspace; server mode never calls this. */
export function deriveDemoHumanReplyQueue(
  data: LoanData,
  now = Date.now(),
): HumanReplyQueue {
  const byLead = new Map<string, HumanReplyItem>();
  const campaigns = [...data.campaigns]
    .filter((campaign) => campaign.status === "Active")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  for (const task of data.tasks) {
    if (task.completed || task.kind !== "Reply needed") continue;
    const contact = data.contacts.find((item) => item.id === task.contactId);
    const campaign = campaigns.find((item) =>
      item.leads.some((lead) => lead.contactId === task.contactId),
    );
    const lead = campaign?.leads.find(
      (item) => item.contactId === task.contactId,
    );
    if (
      !contact ||
      contact.consent === "Opted out" ||
      !campaign ||
      lead?.applicationId !== task.applicationId
    )
      continue;
    const application = data.applications.find(
      (item) => item.id === task.applicationId && item.contactId === contact.id,
    );
    if (!application || ["Closed", "Disbursed"].includes(application.stage))
      continue;
    const messages = data.messages
      .filter((item) => item.contactId === contact.id && date(item.at))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const lastOutbound = messages
      .filter((message) => message.direction === "outbound")
      .at(-1);
    const waiting = messages.find(
      (message) =>
        message.direction === "inbound" &&
        (!lastOutbound || Date.parse(message.at) > Date.parse(lastOutbound.at)),
    );
    // Demo messages are already confirmed transcript entries. A later reply
    // resolves the waiting customer even if an older task is still open.
    if (
      !waiting &&
      lastOutbound &&
      messages.some((message) => message.direction === "inbound")
    )
      continue;
    const waitingSince =
      waiting?.at ?? (date(task.due) ? task.due : new Date(now).toISOString());
    const existing = byLead.get(application.id);
    const dueAt = date(task.due) ? task.due : null;
    const item: HumanReplyItem = {
      id: `demo-human-${application.id}`,
      contactId: contact.id,
      contactName: contact.name,
      leadId: application.id,
      campaignId: campaign.id,
      campaignName: campaign.name,
      category: "CUSTOMER_REQUEST",
      reason: task.title,
      reasonCode: "OPEN_REPLY_TASK",
      waitingSince,
      dueAt,
      overdue: dueAt !== null && Date.parse(dueAt) < now,
      advisor: contact.owner || "Unassigned",
      reconciliationRequired: false,
      processingBlocked: false,
    };
    if (
      !existing ||
      (item.overdue && !existing.overdue) ||
      (item.overdue === existing.overdue &&
        Date.parse(item.waitingSince) < Date.parse(existing.waitingSince))
    )
      byLead.set(application.id, item);
  }
  const items = sortHumanReplyItems([...byLead.values()]);
  return {
    items,
    total: items.length,
    limit: Math.max(50, items.length),
    offset: 0,
    hasMore: false,
    asOf: new Date(now).toISOString(),
  };
}

/** Read-only polling. Cleanup fences requests completing after workspace or page changes. */
export function watchHumanReplyQueue(options: {
  load: (signal: AbortSignal) => Promise<HumanReplyQueue>;
  signal: AbortSignal;
  onData: (queue: HumanReplyQueue) => void;
  onError: (error: unknown) => void;
  isVisible?: () => boolean;
  delayMs?: number;
}): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const active = () => !stopped && !options.signal.aborted;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    options.signal.removeEventListener("abort", stop);
  };
  const schedule = () => {
    if (active())
      timer = setTimeout(() => void load(true), options.delayMs ?? 15_000);
  };
  const load = async (poll: boolean) => {
    if (!active()) return;
    if (poll && options.isVisible && !options.isVisible()) {
      schedule();
      return;
    }
    try {
      const data = await options.load(options.signal);
      if (!active()) return;
      options.onData(data);
      schedule();
    } catch (error) {
      if (!active()) return;
      options.onError(error);
      if (
        !(error instanceof HumanReplyQueueError) ||
        ![401, 403, 404].includes(error.status)
      )
        schedule();
    }
  };
  options.signal.addEventListener("abort", stop, { once: true });
  void load(false);
  return stop;
}
