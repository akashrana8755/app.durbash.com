import type {
  LoanMessagingMetricsChannel,
  LoanMessagingMetricsPeriod,
} from "@durbash/contracts";

export function messagingPeriod(
  value: string | null,
): LoanMessagingMetricsPeriod {
  return value === "today" || value === "30d" ? value : "7d";
}
export function messagingChannel(
  value: string | null,
): LoanMessagingMetricsChannel | null {
  return value === "whap" || value === "whatsapp-cloud" ? value : null;
}
/** A dashboard filter edits its own key without erasing deep-link parameters. */
export function dashboardFilterHref(
  current: URLSearchParams,
  key: "campaign" | "messagingPeriod" | "messagingChannel",
  value: string,
): string {
  const next = new URLSearchParams(current);
  if (value) next.set(key, value);
  else next.delete(key);
  const query = next.toString();
  return `#dashboard${query ? `?${query}` : ""}`;
}
