import type {
  LoanMessagingMetrics,
  LoanMessagingMetricsChannel,
  LoanMessagingMetricsPeriod,
} from "@durbash/contracts";
import { loanFetch } from "./staff-http";

export interface MessagingMetricsFilter {
  period: LoanMessagingMetricsPeriod;
  campaignId: string;
  channel: LoanMessagingMetricsChannel;
}
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const rate = (value: unknown): value is number | null =>
  value === null ||
  (typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100);
const timestamp = (value: unknown): value is string =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T/u.test(value) &&
  Number.isFinite(Date.parse(value));
const invalid = () =>
  new Error(
    "The server returned invalid message activity. Refresh to try again.",
  );
const istDay = (value: string) =>
  new Date(Date.parse(value) + 330 * 60_000).toISOString().slice(0, 10);

/** Reject a response from another scope before it can appear on the dashboard. */
export function parseMessagingMetrics(
  value: unknown,
  filter: MessagingMetricsFilter,
): LoanMessagingMetrics {
  if (
    !record(value) ||
    value.period !== filter.period ||
    value.campaignId !== (filter.campaignId || null) ||
    value.channel !== filter.channel ||
    value.simulated !== (filter.channel === "whap") ||
    value.timeZone !== "Asia/Kolkata" ||
    !timestamp(value.from) ||
    !timestamp(value.to) ||
    !timestamp(value.generatedAt) ||
    Date.parse(value.from) > Date.parse(value.to) ||
    !record(value.totals) ||
    !record(value.breakdown) ||
    !record(value.queue) ||
    !Array.isArray(value.trend)
  )
    throw invalid();
  const { totals, breakdown, queue } = value;
  if (
    ![
      "sent",
      "received",
      "leadsReached",
      "leadsReplied",
      "receiptsObserved",
    ].every((key) => count(totals[key])) ||
    !["delivered", "failed"].every(
      (key) => totals[key] === null || count(totals[key]),
    ) ||
    !rate(totals.replyRate) ||
    !rate(totals.deliveryRate) ||
    !["opening", "followUp", "aiReply", "advisorReply"].every((key) =>
      count(breakdown[key]),
    ) ||
    !["waiting", "processing", "failed", "uncertain"].every((key) =>
      count(queue[key]),
    )
  )
    throw invalid();
  const parsed = value as unknown as LoanMessagingMetrics;
  if (
    parsed.totals.leadsReplied > parsed.totals.leadsReached ||
    parsed.totals.leadsReached > parsed.totals.sent ||
    parsed.totals.receiptsObserved > parsed.totals.sent ||
    (parsed.totals.delivered !== null &&
      parsed.totals.delivered > parsed.totals.sent) ||
    (parsed.totals.failed !== null &&
      parsed.totals.failed > parsed.totals.sent) ||
    (parsed.totals.leadsReached === 0) !== (parsed.totals.replyRate === null) ||
    (parsed.totals.delivered === null || parsed.totals.sent === 0) !==
      (parsed.totals.deliveryRate === null) ||
    (parsed.simulated &&
      (parsed.totals.delivered !== null ||
        parsed.totals.failed !== null ||
        parsed.totals.receiptsObserved !== 0))
  )
    throw invalid();
  const days = filter.period === "today" ? 1 : filter.period === "7d" ? 7 : 30;
  const firstDay = istDay(parsed.from);
  const lastDay = istDay(parsed.to);
  if (parsed.trend.length !== days) throw invalid();
  const trend = parsed.trend.map((item, index) => {
    const expectedDate = new Date(
      Date.parse(`${firstDay}T00:00:00Z`) + index * 86_400_000,
    )
      .toISOString()
      .slice(0, 10);
    if (
      !record(item) ||
      item.date !== expectedDate ||
      !count(item.sent) ||
      !count(item.received)
    )
      throw invalid();
    return { date: item.date, sent: item.sent, received: item.received };
  });
  if (
    trend.at(-1)?.date !== lastDay ||
    trend.reduce((sum, item) => sum + item.sent, 0) !== parsed.totals.sent ||
    trend.reduce((sum, item) => sum + item.received, 0) !==
      parsed.totals.received ||
    parsed.breakdown.opening +
      parsed.breakdown.followUp +
      parsed.breakdown.aiReply +
      parsed.breakdown.advisorReply !==
      parsed.totals.sent
  )
    throw invalid();
  // Keep only aggregate DTO fields, even if an unexpected field is returned.
  return {
    period: parsed.period,
    campaignId: parsed.campaignId,
    channel: parsed.channel,
    simulated: parsed.simulated,
    timeZone: parsed.timeZone,
    from: parsed.from,
    to: parsed.to,
    generatedAt: parsed.generatedAt,
    totals: {
      sent: parsed.totals.sent,
      received: parsed.totals.received,
      leadsReached: parsed.totals.leadsReached,
      leadsReplied: parsed.totals.leadsReplied,
      replyRate: parsed.totals.replyRate,
      delivered: parsed.totals.delivered,
      deliveryRate: parsed.totals.deliveryRate,
      failed: parsed.totals.failed,
      receiptsObserved: parsed.totals.receiptsObserved,
    },
    breakdown: {
      opening: parsed.breakdown.opening,
      followUp: parsed.breakdown.followUp,
      aiReply: parsed.breakdown.aiReply,
      advisorReply: parsed.breakdown.advisorReply,
    },
    trend,
    queue: {
      waiting: parsed.queue.waiting,
      processing: parsed.queue.processing,
      failed: parsed.queue.failed,
      uncertain: parsed.queue.uncertain,
    },
  };
}

export async function readMessagingMetrics(
  token: string,
  filter: MessagingMetricsFilter,
  signal: AbortSignal,
): Promise<LoanMessagingMetrics> {
  if (!token.trim())
    throw new Error("Connect your workspace to load message activity.");
  const query = new URLSearchParams({
    period: filter.period,
    channel: filter.channel,
    ...(filter.campaignId ? { campaignId: filter.campaignId } : {}),
  });
  let response: Response;
  try {
    response = await loanFetch(
      token,
      `/api/v1/loan-messaging/metrics?${query}`,
      {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      },
    );
  } catch {
    if (signal.aborted)
      throw new DOMException(
        "Message activity request cancelled",
        "AbortError",
      );
    throw new Error(
      "Message activity could not be loaded. Refresh to try again.",
    );
  }
  if (!response.ok)
    throw new Error(
      response.status === 401
        ? "Your workspace session expired. Reconnect to view message activity."
        : response.status === 403
          ? "Your workspace access no longer allows this message activity."
          : "Message activity could not be loaded. Refresh to try again.",
    );
  return parseMessagingMetrics(await response.json().catch(() => null), filter);
}
