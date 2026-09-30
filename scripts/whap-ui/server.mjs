import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import {
  randomUUID,
  createHash,
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import { tmpdir } from "node:os";
import { AttachmentError, createAttachmentStore } from "./attachment-store.mjs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/chat-state.mjs", ["chat-state.mjs", "text/javascript; charset=utf-8"]],
  [
    "/hosted-client.mjs",
    ["hosted-client.mjs", "text/javascript; charset=utf-8"],
  ],
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function normalizeWhapUrl(value) {
  const url = new URL(value);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "WHAP_BASE_URL must be a loopback HTTP origin, e.g. http://127.0.0.1:3310",
    );
  }
  return url.origin;
}

function participants(from, to) {
  if (typeof from !== "string" || !/^\+?[1-9]\d{7,14}$/.test(from.trim())) {
    throw new HttpError(
      400,
      "Enter a customer number with country code (8–15 digits).",
    );
  }
  if (typeof to !== "string" || !/^[a-zA-Z0-9_+.-]{1,100}$/.test(to.trim())) {
    throw new HttpError(400, "Enter a valid receiving account ID.");
  }
  return { from: from.trim().replace(/^\+/, ""), to: to.trim() };
}

async function readJson(request) {
  if (
    request.headers["content-type"]?.split(";")[0].trim() !== "application/json"
  ) {
    throw new HttpError(415, "Send application/json.");
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 32_768)
      throw new HttpError(413, "Message request is too large.");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new Error();
    return body;
  } catch {
    throw new HttpError(400, "Send a valid JSON object.");
  }
}

async function readBusinessDocument(request, secret) {
  const timestamp = request.headers["x-durbash-document-time"];
  const signature = request.headers["x-durbash-document-signature"];
  if (
    !secret ||
    typeof timestamp !== "string" ||
    !/^\d{13}$/.test(timestamp) ||
    Math.abs(Date.now() - Number(timestamp)) > 300_000 ||
    typeof signature !== "string" ||
    !/^[0-9a-f]{64}$/.test(signature)
  )
    throw new HttpError(401, "Document delivery authentication is required.");
  if (request.headers["content-type"] !== "application/json")
    throw new HttpError(415, "Send application/json.");
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 14 * 1024 * 1024)
      throw new HttpError(413, "Document request is too large.");
    chunks.push(chunk);
  }
  const payload = Buffer.concat(chunks);
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(payload)
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex")))
    throw new HttpError(401, "Document delivery authentication failed.");
  let body;
  try {
    body = JSON.parse(payload.toString("utf8"));
  } catch {
    throw new HttpError(400, "Invalid document payload.");
  }
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    typeof body.data !== "string" ||
    body.data.length % 4 !== 0 ||
    /[^A-Za-z0-9+/=]/.test(body.data)
  )
    throw new HttpError(400, "Invalid document bytes.");
  const bytes = Buffer.from(body.data, "base64");
  if (bytes.toString("base64") !== body.data)
    throw new HttpError(400, "Invalid document bytes.");
  return { ...body, bytes };
}

export function createWhapUiServer({
  whapUrl = "http://127.0.0.1:3310",
  requestTimeoutMs = 4000,
  uploadsDir,
  mediaWebhookUrl,
  mediaWebhookSecret,
} = {}) {
  const upstream = normalizeWhapUrl(whapUrl);
  let mediaWebhook;
  if (mediaWebhookUrl || mediaWebhookSecret) {
    mediaWebhook = new URL(mediaWebhookUrl);
    normalizeWhapUrl(mediaWebhook.origin);
    if (
      mediaWebhook.pathname !== "/webhooks/loan-whatsapp/whap" ||
      mediaWebhook.search ||
      mediaWebhook.hash ||
      mediaWebhook.username ||
      mediaWebhook.password ||
      typeof mediaWebhookSecret !== "string" ||
      Buffer.byteLength(mediaWebhookSecret) < 32
    )
      throw new Error(
        "Native media requires a loopback /webhooks/loan-whatsapp/whap URL and a server-only webhook secret of at least 32 bytes.",
      );
  }
  const attachments = createAttachmentStore(
    uploadsDir ??
      join(
        tmpdir(),
        "durbash-whap-ui-uploads",
        createHash("sha256").update(upstream).digest("hex").slice(0, 16),
      ),
  );
  const attachmentSends = new Set();
  async function callWhap(path, options = {}) {
    try {
      const response = await fetch(`${upstream}${path}`, {
        ...options,
        redirect: "error",
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > 2_000_000)
          throw new HttpError(502, "Whap history is too large to load.");
        chunks.push(chunk);
      }
      const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!response.ok) {
        const detail =
          typeof data.error === "string" ? data.error : data.error?.message;
        throw new HttpError(
          502,
          typeof detail === "string"
            ? `Whap: ${detail.slice(0, 240)}`
            : "Whap rejected the request.",
        );
      }
      return data;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        502,
        "Cannot reach Whap. Check that the local simulator is running, then retry.",
      );
    }
  }

  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    const json = (status, data) => {
      response.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
      });
      response.end(JSON.stringify(data));
    };
    try {
      const port = server.address()?.port;
      const host = request.headers.host;
      if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) {
        throw new HttpError(403, "Use the local chat URL.");
      }
      if (
        request.headers["sec-fetch-site"] === "cross-site" ||
        (request.headers.origin && request.headers.origin !== `http://${host}`)
      )
        throw new HttpError(403, "Open the chat directly from its local URL.");
      const url = new URL(request.url, `http://${host}`);

      if (
        request.method === "POST" &&
        url.pathname === "/internal/business-documents"
      ) {
        const body = await readBusinessDocument(request, mediaWebhookSecret);
        const pair = participants(body.recipient, body.accountId);
        json(201, await attachments.receiveBusinessDocument({ ...body, pair }));
      } else if (request.method === "GET" && url.pathname === "/api/status") {
        const data = await callWhap("/status/status");
        if (data.connected !== true)
          throw new HttpError(502, "Whap is disconnected.");
        json(200, {
          connected: true,
          uptime: data.uptime,
          messageCount: data.messageCount,
        });
      } else if (request.method === "GET" && url.pathname === "/api/messages") {
        const pair = participants(
          url.searchParams.get("from"),
          url.searchParams.get("to"),
        );
        const data = await callWhap(
          `/conversation?${new URLSearchParams(pair)}`,
        );
        if (!Array.isArray(data.messages))
          throw new HttpError(502, "Whap returned invalid history.");
        json(200, {
          ...data,
          messages: await attachments.enrich(pair, data.messages),
        });
      } else if (
        request.method === "POST" &&
        url.pathname === "/api/attachments"
      ) {
        if (
          request.headers["content-type"]?.split(";")[0] !==
          "application/octet-stream"
        )
          throw new HttpError(
            415,
            "Upload the raw file as application/octet-stream.",
          );
        const pair = participants(
          url.searchParams.get("from"),
          url.searchParams.get("to"),
        );
        json(201, { attachment: await attachments.upload(request, pair) });
      } else if (
        request.method === "GET" &&
        url.pathname.startsWith("/api/attachments/")
      ) {
        const pair = participants(
          url.searchParams.get("from"),
          url.searchParams.get("to"),
        );
        const { attachment, data } = await attachments.download(
          pair,
          url.pathname.slice("/api/attachments/".length),
        );
        const fallback = attachment.name.replace(/[^a-zA-Z0-9._-]/g, "_");
        const encoded = encodeURIComponent(attachment.name).replace(
          /[!'()*]/g,
          (character) =>
            `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
        );
        response.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": data.length,
          "Content-Disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
        });
        response.end(data);
      } else if (
        request.method === "POST" &&
        url.pathname === "/api/messages"
      ) {
        const body = await readJson(request);
        const pair = participants(body.from, body.to);
        const hasAttachment = body.attachmentId !== undefined;
        if (
          typeof body.text !== "string" ||
          body.text.length > (hasAttachment ? 3000 : 4096) ||
          (!hasAttachment && !body.text.trim())
        ) {
          throw new HttpError(
            400,
            hasAttachment
              ? "Keep the file caption under 3,000 characters."
              : "Write a message between 1 and 4,096 characters.",
          );
        }
        if (hasAttachment && typeof body.attachmentId !== "string")
          throw new HttpError(400, "Choose a valid attachment.");
        const caption = body.text.trim();
        let messageId = `wamid.whap-ui.${randomUUID()}`;
        let messageText = caption;
        if (hasAttachment && attachmentSends.has(body.attachmentId))
          throw new HttpError(
            409,
            "This file is already sending. Please wait.",
          );
        if (hasAttachment) attachmentSends.add(body.attachmentId);
        try {
          if (hasAttachment) {
            const { attachment, sent, occurredAt } =
              await attachments.prepareSend(pair, body.attachmentId, caption);
            messageId = `wamid.whap-ui.file.${attachment.id}`;
            if (sent) {
              json(200, { success: true, messageId });
              return;
            }
            if (mediaWebhook) {
              if (
                !["application/pdf", "image/jpeg", "image/png"].includes(
                  attachment.mimeType,
                )
              )
                throw new HttpError(
                  415,
                  "The loan application accepts PDF, JPEG and PNG files.",
                );
              const { data } = await attachments.download(pair, attachment.id);
              const type =
                attachment.mimeType === "application/pdf"
                  ? "document"
                  : "image";
              const payload = JSON.stringify({
                object: "whatsapp_business_account",
                entry: [
                  {
                    changes: [
                      {
                        field: "messages",
                        value: {
                          messaging_product: "whatsapp",
                          metadata: { phone_number_id: pair.to },
                          messages: [
                            {
                              from: pair.from,
                              id: messageId,
                              timestamp: String(
                                Math.floor(Date.parse(occurredAt) / 1000),
                              ),
                              type,
                              [type]: {
                                id: attachment.id,
                                mime_type: attachment.mimeType,
                                filename: attachment.name,
                                caption,
                                sha256: createHash("sha256")
                                  .update(data)
                                  .digest("hex"),
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                ],
              });
              let accepted;
              try {
                accepted = await fetch(mediaWebhook, {
                  method: "POST",
                  redirect: "error",
                  // Two bounded model rounds can each take up to 60 seconds.
                  signal: AbortSignal.timeout(135_000),
                  headers: {
                    "content-type": "application/json",
                    "x-hub-signature-256": `sha256=${createHmac("sha256", mediaWebhookSecret).update(payload).digest("hex")}`,
                  },
                  body: payload,
                });
                await accepted.body?.cancel();
              } catch {
                throw new HttpError(
                  502,
                  "The loan application did not acknowledge the document. Retry this file.",
                );
              }
              if (!accepted.ok)
                throw new HttpError(
                  502,
                  "The loan application rejected the document. Retry after checking its connection.",
                );
              await attachments.markSent(pair, body.attachmentId, true);
              json(200, { success: true, messageId });
              return;
            }
            messageText = `Local file: ${attachment.name} (${attachment.size} bytes)\nFile link: http://${host}${attachment.url}\nFile contents are not processed automatically.${caption ? `\n\n${caption}` : ""}`;
            if (messageText.length > 4096)
              throw new HttpError(400, "Shorten the file caption or filename.");
          }
          const data = await callWhap("/mock/simulate-message", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...pair,
              message: {
                id: messageId,
                timestamp: String(Math.floor(Date.now() / 1000)),
                type: "text",
                text: { body: messageText },
              },
            }),
          });
          if (data.success !== true)
            throw new HttpError(502, "Whap did not accept the message.");
          if (hasAttachment)
            await attachments.markSent(pair, body.attachmentId);
          json(200, { success: true, messageId });
        } finally {
          if (hasAttachment) attachmentSends.delete(body.attachmentId);
        }
      } else if (request.method === "GET" && assets.has(url.pathname)) {
        const [filename, contentType] = assets.get(url.pathname);
        const content = await readFile(
          new URL(`./public/${filename}`, import.meta.url),
        );
        response.writeHead(200, { "Content-Type": contentType });
        response.end(content);
      } else if (request.method === "GET" && url.pathname === "/favicon.ico") {
        response.writeHead(204);
        response.end();
      } else {
        throw new HttpError(404, "Not found.");
      }
    } catch (error) {
      const knownError =
        error instanceof HttpError || error instanceof AttachmentError;
      if (!request.readableEnded) request.resume();
      if (!response.headersSent)
        json(knownError ? error.status : 500, {
          error: knownError
            ? error.message
            : "The chat server could not complete this request.",
        });
      else response.end();
    }
  });
  server.requestTimeout = 10_000;
  return server;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const port = Number(process.env.WHAP_UI_PORT ?? 3311);
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error("WHAP_UI_PORT must be 1024–65535.");
  const server = createWhapUiServer({
    whapUrl: process.env.WHAP_BASE_URL,
    uploadsDir: process.env.WHAP_UPLOAD_DIR,
    mediaWebhookUrl: process.env.WHAP_MEDIA_WEBHOOK_URL,
    mediaWebhookSecret: process.env.WHAP_MEDIA_WEBHOOK_SECRET,
  });
  server.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  server.listen(port, "127.0.0.1", () =>
    console.log(`Whap chat is ready at http://127.0.0.1:${port}`),
  );
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => server.close());
}
