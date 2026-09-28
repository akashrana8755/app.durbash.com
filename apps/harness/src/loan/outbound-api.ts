import { loanFetch } from "./staff-http";
import { WorkspaceRequestError } from "./workspace-store";

export interface OutboundCapabilities {
  channel: "whap" | "whatsapp-cloud";
  campaignLaunch: boolean;
  advisorSend: boolean;
  followUps?: boolean;
  hostedSimulator?: boolean;
}
export interface OutboundResult {
  commandId: string;
  contactId: string;
  status: "SENT" | "SENDING" | "UNKNOWN" | "CANCELLED";
  messageId?: string;
  reason?: string;
}
export interface CampaignLaunchRequest {
  commandId: string;
  campaignId: string;
  templateId?: string;
}
export interface CampaignLaunchResult {
  commandId: string;
  campaignId: string;
  status: "QUEUED" | "PROCESSING" | "COMPLETE" | "PARTIAL";
  total: number;
  completed: number;
  results: OutboundResult[];
}
export class OutboundDeliveryError extends Error {
  constructor(
    public readonly deliveryStatus: OutboundResult["status"],
    message: string,
  ) {
    super(message);
  }
}

export async function outboundRequest<T>(
  token: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  let response: Response;
  try {
    response = await loanFetch(
      token,
      `/api/v1/loan-workspace/outbound${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),

        cache: "no-store",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(60_000)])
          : AbortSignal.timeout(60_000),
      },
    );
  } catch {
    if (signal?.aborted)
      throw new DOMException("Outbound request cancelled", "AbortError");
    throw new WorkspaceRequestError(
      0,
      "The server has not confirmed delivery. Check this same request again; do not create a second message.",
    );
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error =
      payload && typeof payload === "object" && "error" in payload
        ? payload.error
        : null;
    const detail =
      error && typeof error === "object" && "message" in error
        ? error.message
        : null;
    throw new WorkspaceRequestError(
      response.status,
      response.status === 401
        ? "Your workspace session has expired. Reconnect to continue."
        : response.status === 403
          ? "Your workspace access no longer allows this action."
          : response.status === 404
            ? "Outbound delivery is not configured on this workspace."
            : typeof detail === "string"
              ? detail
              : "The send request was not accepted. Check the campaign, active lead and consent before trying again.",
    );
  }
  if (!payload || typeof payload !== "object")
    throw new WorkspaceRequestError(
      502,
      "The server returned an invalid delivery response.",
    );
  return payload as T;
}

export function assertDelivered(
  result: OutboundResult,
): asserts result is OutboundResult & { messageId: string } {
  if (result.status === "SENT" && typeof result.messageId === "string") return;
  throw new OutboundDeliveryError(
    result.status,
    result.status === "UNKNOWN"
      ? `Delivery is uncertain. An owner must reconcile request ${result.commandId} before another send. Checking this request will not resend it.`
      : result.status === "SENDING"
        ? "This message is still being sent. Check delivery again shortly; the same request ID is retained."
        : `Message not sent: ${result.reason ?? "the current lead or campaign no longer permits this message"}.`,
  );
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const campaignLaunchActive = (launch: CampaignLaunchResult) =>
  launch.status === "QUEUED" || launch.status === "PROCESSING";

export function parseCampaignLaunch(
  value: unknown,
  campaignId: string,
  commandId?: string,
): CampaignLaunchResult {
  if (
    !record(value) ||
    typeof value.commandId !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.commandId) ||
    (commandId !== undefined && value.commandId !== commandId) ||
    value.campaignId !== campaignId ||
    !["QUEUED", "PROCESSING", "COMPLETE", "PARTIAL"].includes(
      String(value.status),
    ) ||
    !count(value.total) ||
    !count(value.completed) ||
    value.completed > value.total ||
    !Array.isArray(value.results) ||
    value.results.length !== value.completed ||
    (value.status === "QUEUED" && value.completed !== 0) ||
    (["COMPLETE", "PARTIAL"].includes(String(value.status)) &&
      value.completed !== value.total) ||
    !value.results.every(
      (item: unknown) =>
        record(item) &&
        typeof item.commandId === "string" &&
        typeof item.contactId === "string" &&
        ["SENT", "UNKNOWN", "CANCELLED"].includes(String(item.status)) &&
        (item.messageId === undefined || typeof item.messageId === "string") &&
        (item.reason === undefined || typeof item.reason === "string"),
    )
  )
    throw new WorkspaceRequestError(
      502,
      "The server returned an invalid campaign launch status. Check this launch again before taking another action.",
    );
  return value as unknown as CampaignLaunchResult;
}

export async function submitCampaignLaunch(
  token: string,
  input: CampaignLaunchRequest,
  signal?: AbortSignal,
) {
  return parseCampaignLaunch(
    await outboundRequest<unknown>(token, "/launch", input, signal),
    input.campaignId,
    input.commandId,
  );
}
export async function readCampaignLaunch(
  token: string,
  campaignId: string,
  commandId: string,
  signal?: AbortSignal,
) {
  try {
    return parseCampaignLaunch(
      await outboundRequest<unknown>(
        token,
        `/launches/${encodeURIComponent(commandId)}`,
        undefined,
        signal,
      ),
      campaignId,
      commandId,
    );
  } catch (error) {
    if (error instanceof WorkspaceRequestError && error.status === 404)
      throw new WorkspaceRequestError(
        404,
        "This launch has not been confirmed. Check again before starting any other launch.",
      );
    throw error;
  }
}
export async function readLatestCampaignLaunch(
  token: string,
  campaignId: string,
  signal?: AbortSignal,
): Promise<CampaignLaunchResult | null> {
  const value = await outboundRequest<unknown>(
    token,
    `/launches?${new URLSearchParams({ campaignId })}`,
    undefined,
    signal,
  );
  if (record(value) && value.launch === null) return null;
  return parseCampaignLaunch(
    record(value) ? value.launch : undefined,
    campaignId,
  );
}

export function campaignLaunchSummary(launch: CampaignLaunchResult): string {
  const counts = { SENT: 0, UNKNOWN: 0, CANCELLED: 0, SENDING: 0 };
  for (const result of launch.results) counts[result.status]++;
  const progress = `${launch.completed} of ${launch.total} opening messages processed.`;
  if (launch.status === "QUEUED") return `Campaign launch queued. ${progress}`;
  const deliveries = `${counts.SENT} sent, ${counts.UNKNOWN} uncertain, ${counts.CANCELLED} cancelled or skipped.`;
  return `${launch.status === "PROCESSING" ? "Campaign launch in progress." : "Campaign launch finished."} ${progress} ${deliveries}${counts.UNKNOWN ? " Uncertain messages need owner reconciliation and will not be resent." : ""}`;
}
