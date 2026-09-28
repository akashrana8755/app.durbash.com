import { loanFetch } from "./staff-http";
import { WorkspaceRequestError } from "./workspace-store";

export interface OutboundCapabilities {
  channel: "whap" | "whatsapp-cloud";
  campaignLaunch: boolean;
  advisorSend: boolean;
  followUps?: boolean;
}
export interface OutboundResult {
  commandId: string;
  contactId: string;
  status: "SENT" | "SENDING" | "UNKNOWN" | "CANCELLED";
  messageId?: string;
  reason?: string;
}
export interface CampaignLaunchResult {
  campaignId: string;
  status: "COMPLETE" | "PARTIAL";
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
        signal: AbortSignal.timeout(60_000),
      },
    );
  } catch {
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
