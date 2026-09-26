import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac, createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { createWhapUiServer } from "./server.mjs";

const pair = { from: "919000000001", to: "whap-account" };
const MAX_FILE_BYTES = 10 * 1024 * 1024;

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  if (!server?.listening) return;
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeAllConnections();
  await closed;
}

function json(response, status, data) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(data));
}

async function fixture(t, options = {}) {
  const uploadsDir = await mkdtemp(join(tmpdir(), "whap-attachments-test-"));
  const state = {
    requests: [],
    messages: [],
    historyOverride: null,
    rejectSend: false,
  };
  const upstream = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const url = new URL(request.url, "http://upstream.invalid");
    const body = bytes.length ? JSON.parse(bytes.toString("utf8")) : null;
    state.requests.push({ method: request.method, path: url.pathname, body });
    if (
      request.method === "POST" &&
      url.pathname === "/mock/simulate-message"
    ) {
      if (state.rejectSend) {
        json(response, 400, {
          error: { message: "Synthetic upstream refusal" },
        });
        return;
      }
      state.messages.push({
        id: body.message.id,
        from: body.from,
        to: body.to,
        text: body.message.text.body,
        timestamp: new Date().toISOString(),
        direction: "received",
      });
      json(response, 200, { success: true, messageId: body.message.id });
      return;
    }
    if (request.method === "GET" && url.pathname === "/conversation") {
      const messages =
        state.historyOverride ??
        state.messages.filter(
          (message) =>
            message.from === url.searchParams.get("from") &&
            message.to === url.searchParams.get("to"),
        );
      json(response, 200, { messages });
      return;
    }
    json(response, 404, { error: "Unexpected synthetic upstream route" });
  });
  const whapUrl = await listen(upstream);
  let ui;
  let url;
  async function startUi() {
    ui = createWhapUiServer({ whapUrl, uploadsDir, ...options });
    url = await listen(ui);
    return url;
  }
  await startUi();
  t.after(async () => {
    await close(ui);
    await close(upstream);
    await rm(uploadsDir, { recursive: true, force: true });
  });
  return {
    get url() {
      return url;
    },
    state,
    async restart() {
      await close(ui);
      return startUi();
    },
  };
}

async function upload(
  fixture,
  {
    bytes = Buffer.from("Synthetic local file contents"),
    name = "sample.txt",
    type = "text/plain",
    participants = pair,
    headers = {},
  } = {},
) {
  return fetch(
    `${fixture.url}/api/attachments?${new URLSearchParams(participants)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-File-Name": encodeURIComponent(name),
        "X-File-Type": type,
        ...headers,
      },
      body: bytes,
    },
  );
}

async function uploaded(fixture, options) {
  const response = await upload(fixture, options);
  assert.equal(response.status, 201, await response.clone().text());
  return (await response.json()).attachment;
}

async function send(fixture, attachmentId, text = "", participants = pair) {
  return fetch(`${fixture.url}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...participants, attachmentId, text }),
  });
}

async function history(fixture, participants = pair) {
  const response = await fetch(
    `${fixture.url}/api/messages?${new URLSearchParams(participants)}`,
  );
  assert.equal(response.status, 200);
  return (await response.json()).messages;
}

function sentRequests(fixture) {
  return fixture.state.requests.filter(
    (request) =>
      request.method === "POST" && request.path === "/mock/simulate-message",
  );
}

test("uploaded binary downloads unchanged with safe attachment headers", async (t) => {
  const fixtureValue = await fixture(t);
  const bytes = Buffer.from([0, 255, 128, 13, 10, 65, 66, 0]);
  const attachment = await uploaded(fixtureValue, {
    bytes,
    name: "résumé.pdf",
    type: "application/pdf",
  });
  assert.equal(typeof attachment.id, "string");
  assert.ok(attachment.id.length > 10);
  assert.equal(attachment.name, "résumé.pdf");
  assert.equal(attachment.size, bytes.length);
  assert.equal(attachment.mimeType, "application/pdf");
  assert.match(attachment.url, /^\/api\//);
  const response = await fetch(new URL(attachment.url, fixtureValue.url));
  assert.equal(response.status, 200);
  assert.equal(
    response.headers.get("content-type"),
    "application/octet-stream",
  );
  assert.match(response.headers.get("content-disposition"), /^attachment;/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.equal(
    fixtureValue.state.requests.length,
    0,
    "Uploading must not notify Whap until Send",
  );
});

test("downloads and sending reject missing or different customer/account bindings", async (t) => {
  const fixtureValue = await fixture(t);
  const attachment = await uploaded(fixtureValue);
  for (const replacement of [
    { from: "919000000002" },
    { to: "another-account" },
  ]) {
    const wrongPair = { ...pair, ...replacement };
    const downloadUrl = new URL(attachment.url, fixtureValue.url);
    for (const [key, value] of Object.entries(wrongPair))
      downloadUrl.searchParams.set(key, value);
    assert.equal((await fetch(downloadUrl)).status, 404);
    assert.equal(
      (await send(fixtureValue, attachment.id, "caption", wrongPair)).status,
      404,
    );
  }
  assert.equal(
    (
      await send(
        fixtureValue,
        "00000000-0000-4000-8000-000000000000",
        "caption",
      )
    ).status,
    404,
  );
  assert.equal(sentRequests(fixtureValue).length, 0);
});

test("sending an attachment notifies Whap as text and enriches only the matching history", async (t) => {
  const fixtureValue = await fixture(t);
  const secretContents = "SYNTHETIC_FILE_BYTES_NOT_FOR_THE_WEBHOOK";
  const attachment = await uploaded(fixtureValue, {
    bytes: Buffer.from(secretContents),
    name: "income-proof.txt",
  });
  const caption = "My sample proof document";
  const response = await send(fixtureValue, attachment.id, caption);
  assert.equal(response.status, 200, await response.clone().text());
  const accepted = await response.json();
  assert.equal(accepted.success, true);
  assert.match(accepted.messageId, /^wamid\.whap-ui\.file/);
  const requests = sentRequests(fixtureValue);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.from, pair.from);
  assert.equal(requests[0].body.to, pair.to);
  assert.equal(requests[0].body.message.type, "text");
  const notice = requests[0].body.message.text.body;
  assert.ok(notice.includes(attachment.name));
  assert.ok(notice.includes(new URL(attachment.url, fixtureValue.url).href));
  assert.ok(notice.includes(caption));
  assert.ok(!notice.includes(secretContents));
  assert.ok(notice.length <= 4096);
  const messages = await history(fixtureValue);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, accepted.messageId);
  assert.equal(messages[0].text, caption);
  assert.equal(messages[0].attachment.id, attachment.id);
  assert.equal(messages[0].attachment.name, attachment.name);
  // A malformed upstream cannot accidentally assign another customer's file.
  fixtureValue.state.historyOverride = fixtureValue.state.messages;
  const foreignHistory = await history(fixtureValue, {
    ...pair,
    from: "919000000002",
  });
  assert.ok(foreignHistory.every((message) => !message.attachment));
});

test("attachment-only sends work and identical retries do not notify twice", async (t) => {
  const fixtureValue = await fixture(t);
  const attachment = await uploaded(fixtureValue);
  const first = await send(fixtureValue, attachment.id);
  assert.equal(first.status, 200, await first.clone().text());
  const firstResult = await first.json();
  const second = await send(fixtureValue, attachment.id);
  assert.equal(second.status, 200, await second.clone().text());
  assert.deepEqual(await second.json(), firstResult);
  assert.equal(sentRequests(fixtureValue).length, 1);
  assert.equal(
    (await send(fixtureValue, attachment.id, "Different caption")).status,
    409,
  );
  assert.equal(sentRequests(fixtureValue).length, 1);
});

test("empty and over-limit files fail before contacting Whap", async (t) => {
  const fixtureValue = await fixture(t);
  const empty = await upload(fixtureValue, { bytes: Buffer.alloc(0) });
  assert.ok([400, 413].includes(empty.status));
  const oversized = await upload(fixtureValue, {
    bytes: Buffer.alloc(MAX_FILE_BYTES + 1, 3),
  });
  assert.equal(oversized.status, 413);
  assert.equal(typeof (await oversized.json()).error, "string");
  assert.equal(fixtureValue.state.requests.length, 0);
});

test("chunked oversized uploads return an HTTP error instead of resetting the connection", async (t) => {
  const fixtureValue = await fixture(t);
  const result = await new Promise((resolve, reject) => {
    const request = httpRequest(
      `${fixtureValue.url}/api/attachments?${new URLSearchParams(pair)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-File-Name": "chunked.bin",
          "X-File-Type": "application/octet-stream",
          "Transfer-Encoding": "chunked",
        },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.on("error", reject);
    const chunk = Buffer.alloc(64 * 1024, 7);
    for (let index = 0; index < MAX_FILE_BYTES / chunk.length; index += 1)
      request.write(chunk);
    request.end(Buffer.from([7]));
  });
  assert.equal(result.status, 413);
  assert.equal(typeof JSON.parse(result.body).error, "string");
});

test("unsafe filenames cannot become paths and foreign origins cannot upload", async (t) => {
  const fixtureValue = await fixture(t);
  for (const name of ["../../outside.txt", "..\\..\\outside.txt"]) {
    const response = await upload(fixtureValue, { name });
    if (response.status === 201) {
      const { attachment } = await response.json();
      assert.ok(!/[\\/]/.test(attachment.name));
      const download = await fetch(new URL(attachment.url, fixtureValue.url));
      assert.equal(download.status, 200);
      assert.ok(!download.headers.get("content-disposition").includes("../"));
    } else {
      assert.equal(response.status, 400, await response.text());
    }
  }
  const forbidden = await upload(fixtureValue, {
    headers: { Origin: "https://foreign.invalid" },
  });
  assert.equal(forbidden.status, 403);
  assert.equal(fixtureValue.state.requests.length, 0);
});

test("upstream rejection leaves a downloadable file that can be retried", async (t) => {
  const fixtureValue = await fixture(t);
  const attachment = await uploaded(fixtureValue);
  fixtureValue.state.rejectSend = true;
  const refused = await send(
    fixtureValue,
    attachment.id,
    "Retry my synthetic file",
  );
  assert.equal(refused.status, 502);
  assert.equal(
    (await fetch(new URL(attachment.url, fixtureValue.url))).status,
    200,
  );
  fixtureValue.state.rejectSend = false;
  const retry = await send(
    fixtureValue,
    attachment.id,
    "Retry my synthetic file",
  );
  assert.equal(retry.status, 200, await retry.clone().text());
  assert.equal((await history(fixtureValue))[0].attachment.id, attachment.id);
});

test("stored downloads survive restarting the UI with the same uploads directory", async (t) => {
  const fixtureValue = await fixture(t);
  const bytes = Buffer.from("Synthetic retained download after restart");
  const attachment = await uploaded(fixtureValue, { bytes });
  await fixtureValue.restart();
  const response = await fetch(new URL(attachment.url, fixtureValue.url));
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
});

test("native media bridge signs stable file references and retains customer-scoped history", async (t) => {
  const secret = "local-media-bridge-server-secret-32-bytes";
  const received = [];
  let fixtureValue;
  const bytes = Buffer.from("%PDF-1.4\nLocal document\n%%EOF");
  const callback = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    assert.equal(
      request.headers["x-hub-signature-256"],
      `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`,
    );
    assert.equal(request.url, "/webhooks/loan-whatsapp/whap");
    const payload = JSON.parse(raw.toString());
    const message = payload.entry[0].changes[0].value.messages[0];
    received.push(message);
    const download = await fetch(
      `${fixtureValue.url}/api/attachments/${message.document.id}?${new URLSearchParams(pair)}`,
    );
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
    json(response, 200, { received: true });
  });
  const callbackOrigin = await listen(callback);
  t.after(() => close(callback));
  fixtureValue = await fixture(t, {
    mediaWebhookUrl: `${callbackOrigin}/webhooks/loan-whatsapp/whap`,
    mediaWebhookSecret: secret,
  });
  const attachment = await uploaded(fixtureValue, {
    bytes,
    name: "salary.pdf",
    type: "application/pdf",
  });
  assert.equal(
    (await send(fixtureValue, attachment.id, "My salary slip")).status,
    200,
  );
  assert.equal(
    (await send(fixtureValue, attachment.id, "My salary slip")).status,
    200,
  );
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].document, {
    id: attachment.id,
    mime_type: "application/pdf",
    filename: "salary.pdf",
    caption: "My salary slip",
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  assert.equal(received[0].type, "document");
  assert.equal(
    sentRequests(fixtureValue).length,
    0,
    "No duplicate text webhook is sent through the text-only simulator",
  );
  const messages = await history(fixtureValue);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].attachment.id, attachment.id);
  assert.equal(
    (await history(fixtureValue, { ...pair, from: "919000000002" })).length,
    0,
  );
  await fixtureValue.restart();
  assert.equal((await history(fixtureValue))[0].attachment.id, attachment.id);
});

test("native media retry uses identical signed payload and unsupported types never reach the handler", async (t) => {
  const received = [];
  const callback = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push(Buffer.concat(chunks).toString());
    json(response, received.length === 1 ? 503 : 200, {});
  });
  const origin = await listen(callback);
  t.after(() => close(callback));
  const fixtureValue = await fixture(t, {
    mediaWebhookUrl: `${origin}/webhooks/loan-whatsapp/whap`,
    mediaWebhookSecret: "local-media-bridge-server-secret-32-bytes",
  });
  const attachment = await uploaded(fixtureValue, {
    bytes: Buffer.from("%PDF-1.4\n%%EOF"),
    name: "loan.pdf",
    type: "application/pdf",
  });
  assert.equal((await send(fixtureValue, attachment.id)).status, 502);
  assert.equal((await send(fixtureValue, attachment.id)).status, 200);
  assert.equal(received.length, 2);
  assert.equal(received[0], received[1]);
  const unsupported = await uploaded(fixtureValue, {
    name: "program.js",
    type: "application/javascript",
  });
  assert.equal((await send(fixtureValue, unsupported.id)).status, 415);
  assert.equal(received.length, 2);
});

test("native media bridge rejects remote callbacks and missing server secrets", () => {
  assert.throws(
    () =>
      createWhapUiServer({
        mediaWebhookUrl: "https://example.com/webhooks/loan-whatsapp/whap",
        mediaWebhookSecret: "a".repeat(32),
      }),
    /loopback/,
  );
  assert.throws(
    () =>
      createWhapUiServer({
        mediaWebhookUrl: "http://127.0.0.1:3319/webhooks/loan-whatsapp/whap",
      }),
    /server-only/,
  );
});

test("business documents arrive with real downloadable bytes and persist across UI restart without duplicates", async (t) => {
  const secret = "local-media-bridge-server-secret-32-bytes";
  const f = await fixture(t, {
    mediaWebhookUrl: "http://127.0.0.1:3319/webhooks/loan-whatsapp/whap",
    mediaWebhookSecret: secret,
  });
  const bytes = Buffer.from("%PDF-1.7\nHome-loan customer checklist\n%%EOF");
  const data = {
    id: randomUUID(),
    accountId: pair.to,
    recipient: pair.from,
    fileName: "checklist.pdf",
    mimeType: "application/pdf",
    caption: "Here is your checklist",
    data: bytes.toString("base64"),
  };
  async function deliver(body = data) {
    const encoded = JSON.stringify(body),
      time = Date.now().toString();
    return fetch(`${f.url}/internal/business-documents`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-durbash-document-time": time,
        "x-durbash-document-signature": createHmac("sha256", secret)
          .update(`${time}.${encoded}`)
          .digest("hex"),
      },
      body: encoded,
    });
  }
  const first = await deliver();
  assert.equal(first.status, 201, await first.clone().text());
  const { providerMessageId } = await first.json();
  assert.equal((await deliver()).status, 201);
  assert.equal(
    (await deliver({ ...data, caption: "Different caption" })).status,
    409,
  );
  for (let pass = 0; pass < 2; pass += 1) {
    if (pass) await f.restart();
    const history = await (
      await fetch(`${f.url}/api/messages?${new URLSearchParams(pair)}`)
    ).json();
    assert.equal(history.messages.length, 1);
    const message = history.messages[0];
    assert.equal(message.id, providerMessageId);
    assert.equal(message.direction, "sent");
    assert.equal(message.from, pair.to);
    assert.equal(message.to, pair.from);
    assert.equal(message.text, data.caption);
    assert.equal(message.attachment.name, data.fileName);
    const download = await fetch(`${f.url}${message.attachment.url}`);
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
    const wrongCustomer = new URL(message.attachment.url, f.url);
    wrongCustomer.searchParams.set("from", "919000000002");
    assert.equal((await fetch(wrongCustomer)).status, 404);
  }
  assert.equal(
    f.state.requests.filter((request) => request.method === "POST").length,
    0,
  );
});

test("business media bridge rejects missing, forged, expired signatures and invalid byte payloads", async (t) => {
  const secret = "local-media-bridge-server-secret-32-bytes";
  const f = await fixture(t, {
    mediaWebhookUrl: "http://127.0.0.1:3319/webhooks/loan-whatsapp/whap",
    mediaWebhookSecret: secret,
  });
  const body = JSON.stringify({
    id: randomUUID(),
    accountId: pair.to,
    recipient: pair.from,
    fileName: "sample.txt",
    mimeType: "text/plain",
    caption: "",
    data: "not+base64",
  });
  for (const mode of ["missing", "forged", "expired", "invalid-data"]) {
    const timestamp = (
      Date.now() - (mode === "expired" ? 600_000 : 0)
    ).toString();
    const signature = createHmac(
      "sha256",
      mode === "forged" ? "incorrect" : secret,
    )
      .update(`${timestamp}.${body}`)
      .digest("hex");
    const response = await fetch(`${f.url}/internal/business-documents`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(mode === "missing"
          ? {}
          : {
              "x-durbash-document-time": timestamp,
              "x-durbash-document-signature": signature,
            }),
      },
      body,
    });
    assert.equal(response.status, mode === "invalid-data" ? 400 : 401);
  }
  const history = await (
    await fetch(`${f.url}/api/messages?${new URLSearchParams(pair)}`)
  ).json();
  assert.deepEqual(history.messages, []);
});
