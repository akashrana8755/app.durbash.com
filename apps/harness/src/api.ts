export const endpointPaths = {
  agents: "/internal/agents",
  foundation: "/internal/foundation/status",
  live: "/health/live",
  ready: "/health/ready",
  whoami: "/internal/whoami",
} as const;

export type EndpointName = keyof typeof endpointPaths;

export interface ApiResponse<T = unknown> {
  data: T;
  durationMs: number;
  status: number;
  statusText: string;
}

export interface ContactField {
  classification: "OBSERVED" | "INFERRED" | "CONFIRMED";
  confidence: number;
  key: string;
  value: unknown;
  version: number;
}

export interface ContactSummary {
  contactId: string;
  createdAt: string;
  displayName: string;
  fields: ContactField[];
  opportunity: {
    opportunityId: string;
    stageCode: string;
    version: number;
  } | null;
  status: "ACTIVE" | "ARCHIVED" | "BLOCKED";
  updatedAt: string;
  version: number;
}

export interface ContactListResponse {
  contacts: ContactSummary[];
  nextCursor: string | null;
  truncated: boolean;
}

export interface ConversationSummary {
  agentId: string;
  channel: "LOCAL";
  contactId: string;
  conversationId: string;
  createdAt: string;
  owner: "AI" | "HUMAN" | "UNASSIGNED" | "HYBRID";
  status:
    | "OPEN"
    | "WAITING_CUSTOMER"
    | "WAITING_INTERNAL"
    | "RESOLVED"
    | "ARCHIVED"
    | "BLOCKED";
  updatedAt: string;
  version: number;
}

export interface ConversationListResponse {
  conversations: ConversationSummary[];
  nextCursor: string | null;
  truncated: boolean;
}

export interface ConversationMessage {
  agentRunId: string | null;
  authorType: "CONTACT" | "AGENT" | "HUMAN" | "SYSTEM";
  conversationId: string;
  createdAt: string;
  direction: "INBOUND" | "OUTBOUND" | "INTERNAL";
  messageId: string;
  sequence: number;
  text: string;
}

export interface ConversationMessagesResponse {
  messages: ConversationMessage[];
  nextCursor: string | null;
  truncated: boolean;
}

export type AgentRunStatus =
  | "CREATED"
  | "PREPARING"
  | "CONTEXT_READY"
  | "MODEL_RUNNING"
  | "TOOL_REQUESTED"
  | "TOOL_RUNNING"
  | "FINALIZING"
  | "COMPLETED"
  | "FAILED"
  | "LIMIT_REACHED"
  | "ESCALATED"
  | "CANCELLED";

export interface AcceptMessageResponse {
  agentRunId: string;
  messageId: string;
  replayed: boolean;
  status: AgentRunStatus;
}

export interface AgentRunResponse {
  agentRunId: string;
  completedAt: string | null;
  conversationId: string;
  createdAt: string;
  failureCode: string | null;
  inputMessageId: string;
  modelCalls: number;
  outputMessageId: string | null;
  startedAt: string | null;
  status: AgentRunStatus;
  statePolicyVersion: number;
  stateProcessingStatus:
    | "NOT_REQUESTED"
    | "PENDING"
    | "RUNNING"
    | "COMPLETED"
    | "FAILED"
    | "SKIPPED";
  stateProcessedAt: string | null;
  toolCalls: number;
  totalSteps: number;
  version: number;
}

export interface AgentRunTraceResponse {
  contextBuilds: Record<string, unknown>[];
  contextItems: Record<string, unknown>[];
  crmChanges: Record<string, unknown>[];
  crmFieldCandidates: Record<string, unknown>[];
  events: Record<string, unknown>[];
  memoryCandidates: Record<string, unknown>[];
  modelInvocations: Record<string, unknown>[];
  retrievalRuns: Record<string, unknown>[];
  stateProcessingRuns: Record<string, unknown>[];
  run: AgentRunResponse;
  toolExecutionEvents: Record<string, unknown>[];
  toolExecutions: Record<string, unknown>[];
}

export class ApiError extends Error {
  readonly payload: unknown;
  readonly status: number;

  constructor(status: number, message: string, payload: unknown) {
    super(message);
    this.name = "ApiError";
    this.payload = payload;
    this.status = status;
  }
}

export function apiBaseUrl(): string {
  return (import.meta.env.VITE_API_BASE_URL?.trim() ?? "").replace(/\/$/, "");
}

export function endpointUrl(path: string): string {
  return `${apiBaseUrl()}${path}`;
}

async function readPayload(response: Response): Promise<unknown> {
  const body = await response.text();
  if (!body) return null;

  try {
    return JSON.parse(body) as unknown;
  } catch {
    return body;
  }
}

interface JsonRequestOptions {
  body?: unknown;
  idempotencyKey?: string;
  method?: "GET" | "POST";
  signal?: AbortSignal;
  token: string;
}

async function requestJson<T>(
  path: string,
  options: JsonRequestOptions,
): Promise<ApiResponse<T>> {
  const startedAt = performance.now();
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${options.token.trim()}`,
  };

  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.idempotencyKey !== undefined) {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }

  const response = await fetch(endpointUrl(path), {
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    headers,
    method: options.method ?? "GET",
    signal: options.signal,
  });
  const data = await readPayload(response);
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  if (!response.ok) {
    throw new ApiError(
      response.status,
      `${response.status} ${response.statusText || "Request failed"}`,
      data,
    );
  }

  return {
    data: data as T,
    durationMs,
    status: response.status,
    statusText: response.statusText,
  };
}

export async function requestEndpoint(
  name: EndpointName,
  options: { signal?: AbortSignal; token?: string } = {},
): Promise<ApiResponse> {
  const startedAt = performance.now();
  const token = options.token?.trim();
  const headers: HeadersInit = { Accept: "application/json" };

  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(endpointUrl(endpointPaths[name]), {
    headers,
    method: "GET",
    signal: options.signal,
  });
  const data = await readPayload(response);
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  if (!response.ok) {
    throw new ApiError(
      response.status,
      `${response.status} ${response.statusText || "Request failed"}`,
      data,
    );
  }

  return {
    data,
    durationMs,
    status: response.status,
    statusText: response.statusText,
  };
}

export function listContacts(
  token: string,
  signal?: AbortSignal,
): Promise<ApiResponse<ContactListResponse>> {
  return requestJson("/internal/contacts", { signal, token });
}

export function listConversations(
  token: string,
  signal?: AbortSignal,
): Promise<ApiResponse<ConversationListResponse>> {
  return requestJson("/internal/conversations", { signal, token });
}

export function listConversationMessages(
  token: string,
  conversationId: string,
  signal?: AbortSignal,
): Promise<ApiResponse<ConversationMessagesResponse>> {
  return requestJson(
    `/internal/conversations/${encodeURIComponent(conversationId)}/messages`,
    { signal, token },
  );
}

export function acceptConversationMessage(
  token: string,
  conversationId: string,
  request: { clientMessageId: string; text: string },
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<ApiResponse<AcceptMessageResponse>> {
  return requestJson(
    `/internal/conversations/${encodeURIComponent(conversationId)}/messages`,
    {
      body: request,
      idempotencyKey,
      method: "POST",
      signal,
      token,
    },
  );
}

export function getAgentRun(
  token: string,
  agentRunId: string,
  signal?: AbortSignal,
): Promise<ApiResponse<AgentRunResponse>> {
  return requestJson(`/internal/agent-runs/${encodeURIComponent(agentRunId)}`, {
    signal,
    token,
  });
}

export function getAgentRunTrace(
  token: string,
  agentRunId: string,
  signal?: AbortSignal,
): Promise<ApiResponse<AgentRunTraceResponse>> {
  return requestJson(
    `/internal/agent-runs/${encodeURIComponent(agentRunId)}/trace`,
    { signal, token },
  );
}
