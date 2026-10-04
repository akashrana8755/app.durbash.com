import { staffMutation, staffRequest } from "./staff-api";

export interface MessagingHealth {
  queue: {
    pending: number;
    processing: number;
    deadLetter: number;
    unknown: number;
    oldestPendingAgeSeconds: number;
    activePartitions: number;
  };
  limits: {
    responseConcurrency: number;
    aiRequestsPerMinute: number;
    aiTokensPerMinute: number;
    sendsPerSecond: number;
  };
}
export interface MessagingFailure {
  accountId: string;
  providerMessageId: string;
  state: "DEAD_LETTER" | "UNKNOWN";
  lastErrorCode: string | null;
  attempts: number;
  receivedAt: string;
  receiptSequence: string;
}
export interface MessagingFailuresPage {
  items: MessagingFailure[];
  nextCursor: string | null;
}
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const nonnegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const invalid = () =>
  new Error("Messaging status could not be read. Refresh to try again.");
const requestOptions = (signal: AbortSignal): RequestInit => ({
  signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
});

export async function readMessagingHealth(
  signal: AbortSignal,
): Promise<MessagingHealth> {
  const value = await staffRequest<unknown>(
    "loan-messaging/health",
    requestOptions(signal),
  );
  if (!record(value) || !record(value.queue) || !record(value.limits))
    throw invalid();
  const { queue, limits } = value;
  if (
    ![
      "pending",
      "processing",
      "deadLetter",
      "unknown",
      "oldestPendingAgeSeconds",
      "activePartitions",
    ].every((key) => nonnegative(queue[key])) ||
    ![
      "responseConcurrency",
      "aiRequestsPerMinute",
      "aiTokensPerMinute",
      "sendsPerSecond",
    ].every((key) => nonnegative(limits[key]))
  )
    throw invalid();
  return value as unknown as MessagingHealth;
}

export async function readMessagingFailures(
  after: string | null,
  signal: AbortSignal,
): Promise<MessagingFailuresPage> {
  const query = new URLSearchParams({
    limit: "25",
    ...(after ? { after } : {}),
  });
  const value = await staffRequest<unknown>(
    `loan-messaging/failures?${query}`,
    requestOptions(signal),
  );
  if (
    !record(value) ||
    !Array.isArray(value.items) ||
    !(value.nextCursor === null || typeof value.nextCursor === "string")
  )
    throw invalid();
  const items: MessagingFailure[] = value.items.map((item: unknown) => {
    if (
      !record(item) ||
      typeof item.accountId !== "string" ||
      typeof item.providerMessageId !== "string" ||
      !["DEAD_LETTER", "UNKNOWN"].includes(String(item.state)) ||
      !(
        item.lastErrorCode === null || typeof item.lastErrorCode === "string"
      ) ||
      !nonnegative(item.attempts) ||
      typeof item.receivedAt !== "string" ||
      !Number.isFinite(Date.parse(item.receivedAt)) ||
      typeof item.receiptSequence !== "string" ||
      !/^\d+$/u.test(item.receiptSequence)
    )
      throw invalid();
    return item as unknown as MessagingFailure;
  });
  return { items, nextCursor: value.nextCursor };
}

export async function retryMessagingFailure(
  job: MessagingFailure,
  reason: string,
) {
  const value = await staffMutation<{ retried: boolean }>(
    "loan-messaging/retry",
    {
      accountId: job.accountId,
      providerMessageId: job.providerMessageId,
      reason: reason.trim(),
    },
  );
  if (value?.retried !== true) throw invalid();
}
