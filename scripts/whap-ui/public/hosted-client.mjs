const API = "/api/v1/loan-whap";
const terminalStates = new Set(["DONE", "FAILED", "IGNORED"]);

export function mergeHistory(previous, incoming) {
  const byId = new Map(previous.map((message) => [message.id, message]));
  for (const message of incoming) byId.set(message.id, message);
  return [...byId.values()].sort(
    (a, b) =>
      Date.parse(a.timestamp) - Date.parse(b.timestamp) ||
      a.id.localeCompare(b.id),
  );
}

export function hostedAttachmentUrl(value, origin) {
  if (typeof value !== "string" || !value.startsWith("/api/v1/")) return null;
  try {
    const url = new URL(value, origin);
    const download =
      /^\/api\/v1\/(?:loan-documents\/[0-9a-f-]{36}|loan-workspace\/library-documents\/[a-zA-Z0-9_-]{1,200})\/download$/i;
    return url.origin === origin &&
      download.test(url.pathname) &&
      !url.search &&
      !url.hash
      ? url.href
      : null;
  } catch {
    return null;
  }
}

async function encodeFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 32768)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  return btoa(binary);
}

export class HostedWhapClient {
  constructor({
    fetcher = (...args) => fetch(...args),
    onAccessRevoked = () => {},
  } = {}) {
    this.fetcher = fetcher;
    this.onAccessRevoked = onAccessRevoked;
    this.leads = new Map();
    this.pending = new Map();
    this.revoked = false;
    this.principalId = null;
  }

  async request(path, options = {}) {
    if (this.revoked) throw new Error("Sign in to Durbash again to continue.");
    const response = await this.fetcher(path, {
      ...options,
      credentials: "same-origin",
      cache: "no-store",
      signal: AbortSignal.timeout(30000),
      headers: {
        ...(options.body
          ? { "Content-Type": "application/json", "X-Durbash-CSRF": "1" }
          : {}),
      },
    });
    if ([401, 403].includes(response.status)) {
      this.revoked = true;
      this.leads.clear();
      this.pending.clear();
      this.onAccessRevoked(response.status);
      throw new Error("Owner sign-in is required to use this simulator.");
    }
    const data = await response.json().catch(() => null);
    if (this.revoked) throw new Error("Sign in to Durbash again to continue.");
    if (!response.ok)
      throw new Error(
        typeof data?.error?.message === "string"
          ? data.error.message
          : typeof data?.error === "string"
            ? data.error
            : "The simulator request could not be completed.",
      );
    if (!data || typeof data !== "object")
      throw new Error("The simulator returned an invalid response.");
    return data;
  }

  async state() {
    const session = await this.request("/api/v1/loan-auth/session");
    if (
      session.user?.role !== "OWNER" ||
      typeof session.user.principalId !== "string" ||
      (this.principalId && session.user.principalId !== this.principalId)
    ) {
      this.revoked = true;
      this.leads.clear();
      this.pending.clear();
      this.onAccessRevoked(403);
      throw new Error(
        "The signed-in account changed. Reopen Whap from Durbash.",
      );
    }
    this.principalId = session.user.principalId;
    const data = await this.request(`${API}/state`);
    if (
      data.enabled !== true ||
      !Array.isArray(data.campaigns) ||
      !Array.isArray(data.leads)
    )
      throw new Error("The hosted simulator is not available.");
    if (
      !data.leads.every(
        (lead) =>
          typeof lead.id === "string" &&
          typeof lead.name === "string" &&
          typeof lead.phone === "string" &&
          typeof lead.campaignName === "string" &&
          typeof lead.active === "boolean",
      )
    )
      throw new Error("The simulator returned an invalid test lead list.");
    this.leads = new Map(data.leads.map((lead) => [lead.id, lead]));
    return data;
  }

  enable(campaignId) {
    return this.request(
      `${API}/campaigns/${encodeURIComponent(campaignId)}/enable`,
      {
        method: "POST",
        body: JSON.stringify({ fictionalTestData: true }),
      },
    );
  }

  async history(leadId, before) {
    const query = new URLSearchParams({ leadId, limit: "50" });
    if (before) query.set("before", before);
    const data = await this.request(`${API}/messages?${query}`);
    if (
      !Array.isArray(data.messages) ||
      !(data.nextCursor === null || typeof data.nextCursor === "string") ||
      !data.messages.every(
        (message) =>
          typeof message.id === "string" &&
          ["inbound", "outbound"].includes(message.direction) &&
          typeof message.text === "string" &&
          Number.isFinite(Date.parse(message.at)),
      )
    )
      throw new Error("The simulator returned an invalid message history.");
    return {
      messages: data.messages.map((message) => ({
        id: message.id,
        direction: message.direction === "inbound" ? "received" : "sent",
        text: message.text,
        timestamp: message.at,
        ...(message.attachment
          ? {
              attachment: {
                id: message.attachment.id,
                name: message.attachment.fileName,
                size: message.attachment.byteSize,
                url: message.attachment.url,
              },
            }
          : {}),
      })),
      nextCursor: data.nextCursor,
    };
  }

  async send(ticket) {
    const leadId = ticket.to;
    if (!this.leads.get(leadId)?.active)
      throw new Error(
        "Activate this campaign and lead in Durbash before sending a test message.",
      );
    const previous = this.pending.get(leadId);
    // Retrying an unconfirmed send preserves its command ID and exact payload.
    let pending =
      previous &&
      !previous.result &&
      previous.text === ticket.text &&
      previous.file === ticket.attachment?.file
        ? previous
        : null;
    if (!pending) {
      const file = ticket.attachment?.file;
      if (file && (file.size === 0 || file.size > 10 * 1024 * 1024))
        throw new Error("Choose a nonempty file up to 10 MiB.");
      if (
        file &&
        !["application/pdf", "image/png", "image/jpeg"].includes(file.type)
      )
        throw new Error(
          "Choose a PDF, PNG or JPEG file for document extraction.",
        );
      pending = {
        commandId: crypto.randomUUID(),
        text: ticket.text,
        file,
        body: {
          leadId,
          text: ticket.text,
          ...(file
            ? {
                attachment: {
                  fileName: file.name,
                  mimeType: file.type,
                  dataBase64: await encodeFile(file),
                },
              }
            : {}),
        },
      };
      pending.body.commandId = pending.commandId;
      this.pending.set(leadId, pending);
    }
    const result = await this.request(`${API}/messages`, {
      method: "POST",
      body: JSON.stringify(pending.body),
    });
    this.assertCommand(result, pending.commandId);
    pending.result = result;
    pending.body = null;
    pending.file = null;
    return result;
  }

  async checkCommands() {
    const results = [];
    for (const [leadId, pending] of this.pending) {
      if (!pending.result || terminalStates.has(pending.result.state)) continue;
      const result = await this.request(
        `${API}/commands/${encodeURIComponent(pending.commandId)}`,
      );
      this.assertCommand(result, pending.commandId);
      pending.result = result;
      results.push({ leadId, ...result });
    }
    return results;
  }

  assertCommand(result, commandId) {
    if (
      result.commandId !== commandId ||
      !["PENDING", "PROCESSING", "DONE", "FAILED", "IGNORED"].includes(
        result.state,
      )
    )
      throw new Error(
        "Delivery was not confirmed. Retry this same message to check the existing request.",
      );
  }
}
