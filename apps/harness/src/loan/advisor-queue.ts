import { loanFetch } from "./staff-http";
import { endpointUrl } from "../api";
import { isApplicationClosed } from "./application-lifecycle";
import type { LoanData } from "./types";

export type AdvisorQueueSort = "oldest" | "newest" | "intent";
export type LeadSentiment = "POSITIVE" | "NEUTRAL" | "NEGATIVE" | "UNCERTAIN";
export type AdvisorSentimentFilter = "all" | LeadSentiment | "UNASSESSED";
export interface AdvisorQueueOptions {
  offset: number;
  sort: AdvisorQueueSort;
  sentiment: AdvisorSentimentFilter;
}
export const initialAdvisorQueueOptions: AdvisorQueueOptions = {
  offset: 0,
  sort: "oldest",
  sentiment: "all",
};
export function changeAdvisorQueueOptions(
  current: AdvisorQueueOptions,
  change: Partial<Pick<AdvisorQueueOptions, "sort" | "sentiment">>,
): AdvisorQueueOptions {
  return { ...current, ...change, offset: 0 };
}
export interface AdvisorQueueItem {
  id: string;
  contactId: string;
  contactName: string;
  leadId: string;
  campaignId: string;
  campaignName: string;
  stage: string;
  readySince: string | null;
  advisor: string;
  intent: string | null;
  intentConfidence: number | null;
  intentPriority: "HIGH" | "MEDIUM" | "LOW" | "UNASSESSED";
  sentiment: LeadSentiment | null;
  sentimentConfidence: number | null;
  analysisAt: string | null;
}
export interface AdvisorQueue {
  items: AdvisorQueueItem[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  asOf: string;
}
export class AdvisorQueueError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export function advisorQueueAfterFailure(
  queue: AdvisorQueue | null,
  error: unknown,
): AdvisorQueue | null {
  return error instanceof AdvisorQueueError && [401, 403].includes(error.status)
    ? null
    : queue;
}
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const date = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const nonnegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const confidence = (value: unknown) =>
  value === null ||
  (typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1);
function invalidQueue(): never {
  throw new AdvisorQueueError(
    502,
    "The server returned an invalid advisor queue. Refresh to try again.",
  );
}
export function parseAdvisorQueue(value: unknown): AdvisorQueue {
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
    return invalidQueue();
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
        "stage",
        "advisor",
      ].every((key) => typeof item[key] === "string") ||
      !(item.readySince === null || date(item.readySince)) ||
      !(item.analysisAt === null || date(item.analysisAt)) ||
      !(item.intent === null || typeof item.intent === "string") ||
      !confidence(item.intentConfidence) ||
      !confidence(item.sentimentConfidence) ||
      !(
        typeof item.intentPriority === "string" &&
        ["HIGH", "MEDIUM", "LOW", "UNASSESSED"].includes(item.intentPriority)
      ) ||
      !(
        item.sentiment === null ||
        (typeof item.sentiment === "string" &&
          ["POSITIVE", "NEUTRAL", "NEGATIVE", "UNCERTAIN"].includes(
            item.sentiment,
          ))
      )
    )
      return invalidQueue();
  }
  if (
    value.items.length > value.limit ||
    value.items.length > value.total ||
    new Set(value.items.map((item: AdvisorQueueItem) => item.id)).size !==
      value.items.length
  )
    return invalidQueue();
  return value as unknown as AdvisorQueue;
}
export async function loadAdvisorQueue(
  token: string,
  options: AdvisorQueueOptions,
  signal: AbortSignal,
  limit = 50,
): Promise<AdvisorQueue> {
  if (!token.trim())
    throw new AdvisorQueueError(
      401,
      "Reconnect your workspace to see leads ready for an advisor.",
    );
  const query = new URLSearchParams({
    limit: String(limit),
    offset: String(options.offset),
    sort: options.sort,
    sentiment: options.sentiment,
  });
  let response: Response;
  try {
    response = await loanFetch(
      token,
      endpointUrl(`/api/v1/loan-workspace/advisor-queue?${query}`),
      {
        method: "GET",
        headers: {
          Accept: "application/json",
        },
        cache: "no-store",

        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      },
    );
  } catch {
    if (signal.aborted)
      throw new DOMException("Queue request cancelled", "AbortError");
    throw new AdvisorQueueError(
      0,
      "Cannot refresh the advisor queue. Check your connection and try again.",
    );
  }
  if (!response.ok)
    throw new AdvisorQueueError(
      response.status,
      response.status === 401
        ? "Your workspace session expired. Reconnect to refresh this queue."
        : response.status === 403
          ? "You do not have permission to view this queue."
          : response.status === 404
            ? "The advisor queue is not available on this server yet."
            : "Unable to refresh the advisor queue. Try again shortly.",
    );
  return parseAdvisorQueue(await response.json().catch(() => null));
}

/** Demo has no response analysis, so intent and sentiment stay unassessed. */
export function deriveDemoAdvisorQueue(
  data: LoanData,
  options: AdvisorQueueOptions = initialAdvisorQueueOptions,
  now = Date.now(),
  limit = 50,
): AdvisorQueue {
  const seen = new Set<string>();
  const items: AdvisorQueueItem[] = [];
  const campaigns = [...data.campaigns]
    .filter((campaign) => ["Active", "Paused"].includes(campaign.status))
    .sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
    );
  for (const campaign of campaigns) {
    const funnel = data.funnels.find((item) => item.id === campaign.funnelId);
    for (const membership of campaign.leads) {
      // Select the latest membership before checking readiness; never revive an older lead.
      if (seen.has(membership.contactId)) continue;
      seen.add(membership.contactId);
      const contact = data.contacts.find(
        (item) => item.id === membership.contactId,
      );
      const lead = data.applications.find(
        (item) =>
          item.id === membership.applicationId &&
          item.contactId === membership.contactId,
      );
      if (
        !contact ||
        contact.consent !== "Opted in" ||
        !lead ||
        isApplicationClosed(lead) ||
        !funnel?.readyForAdvisorStage ||
        funnel.product !== campaign.product ||
        !funnel.stages.includes(funnel.readyForAdvisorStage) ||
        lead.stage !== funnel.readyForAdvisorStage
      )
        continue;
      items.push({
        id: `demo-advisor-${lead.id}`,
        contactId: contact.id,
        contactName: contact.name,
        leadId: lead.id,
        campaignId: campaign.id,
        campaignName: campaign.name,
        stage: lead.stage,
        readySince: date(lead.stageEnteredAt) ? lead.stageEnteredAt : null,
        advisor: contact.owner || "Unassigned",
        intent: null,
        intentConfidence: null,
        intentPriority: "UNASSESSED",
        sentiment: null,
        sentimentConfidence: null,
        analysisAt: null,
      });
    }
  }
  const filtered =
    options.sentiment === "all" || options.sentiment === "UNASSESSED"
      ? items
      : [];
  filtered.sort((a, b) => {
    if (a.readySince === null)
      return b.readySince === null ? a.id.localeCompare(b.id) : 1;
    if (b.readySince === null) return -1;
    const time = Date.parse(a.readySince) - Date.parse(b.readySince);
    return (
      (options.sort === "newest" ? -time : time) || a.id.localeCompare(b.id)
    );
  });
  return {
    items: filtered.slice(options.offset, options.offset + limit),
    total: filtered.length,
    limit,
    offset: options.offset,
    hasMore: options.offset + limit < filtered.length,
    asOf: new Date(now).toISOString(),
  };
}

/** Serial read-only polling; cancellation fences late responses after a page/session change. */
export function watchAdvisorQueue(options: {
  load: (signal: AbortSignal) => Promise<AdvisorQueue>;
  signal: AbortSignal;
  onData: (queue: AdvisorQueue) => void;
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
      const queue = await options.load(options.signal);
      if (!active()) return;
      options.onData(queue);
      schedule();
    } catch (error) {
      if (!active()) return;
      options.onError(error);
      if (
        !(error instanceof AdvisorQueueError) ||
        ![401, 403, 404].includes(error.status)
      )
        schedule();
    }
  };
  options.signal.addEventListener("abort", stop, { once: true });
  void load(false);
  return stop;
}
