import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createWhapUiServer, normalizeWhapUrl } from "./server.mjs";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeAllConnections();
  await closed;
}

async function fixture(t, handler, options = {}) {
  const requests = [];
  const upstream = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    const captured = {
      method: request.method,
      url: new URL(request.url, "http://upstream.invalid"),
      headers: request.headers,
      body: text ? JSON.parse(text) : undefined,
    };
    requests.push(captured);
    handler(captured, response);
  });
  const whapUrl = await listen(upstream);
  t.after(() => close(upstream));
  const ui = createWhapUiServer({ whapUrl, ...options });
  const url = await listen(ui);
  t.after(() => close(ui));
  return { url, requests };
}

function reply(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

async function send(url, body, headers = {}) {
  return fetch(`${url}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

const validMessage = {
  from: "919000000001",
  to: "whap-account",
  text: "Hello from the chat",
};

test("upstream URL is restricted to a loopback HTTP origin", () => {
  assert.equal(
    normalizeWhapUrl("http://127.0.0.1:3310/"),
    "http://127.0.0.1:3310",
  );
  assert.equal(
    normalizeWhapUrl("http://localhost:3310"),
    "http://localhost:3310",
  );
  assert.equal(normalizeWhapUrl("http://[::1]:3310"), "http://[::1]:3310");
  for (const url of [
    "https://127.0.0.1:3310",
    "http://example.com",
    "http://127.0.0.1.example.com",
    "http://0.0.0.0:3310",
    "http://user:password@localhost:3310",
    "http://127.0.0.1:3310/api",
    "http://127.0.0.1:3310/?x=1",
    "http://127.0.0.1:3310/#fragment",
  ]) {
    assert.throws(() => normalizeWhapUrl(url), /loopback HTTP origin/);
    assert.throws(
      () => createWhapUiServer({ whapUrl: url }),
      /loopback HTTP origin/,
    );
  }
});

test("history requests include exactly the selected pair and normalize a plus-prefixed sender", async (t) => {
  const history = {
    messages: [
      {
        id: "wamid.history",
        from: "919000000001",
        to: "whap-account",
        text: "Earlier message",
        timestamp: "2026-09-25T12:00:00.000Z",
        direction: "received",
      },
    ],
    participants: ["919000000001", "whap-account"],
  };
  const { url, requests } = await fixture(t, (_request, response) =>
    reply(response, 200, history),
  );
  const pair = new URLSearchParams({
    from: " +919000000001 ",
    to: "whap-account",
  });
  const response = await fetch(`${url}/api/messages?${pair}`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), history);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].url.pathname, "/conversation");
  assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), {
    from: "919000000001",
    to: "whap-account",
  });
});

test("send builds a unique Whap inbound payload and returns only simulator acceptance", async (t) => {
  const { url, requests } = await fixture(t, (_request, response) =>
    reply(response, 200, {
      success: true,
      messageId: "ignored-upstream-id",
      webhookUrl: "http://localhost:3319/private-webhook",
      delivered: true,
    }),
  );
  const earliest = Math.floor(Date.now() / 1000);
  const responses = [];
  for (let index = 0; index < 2; index += 1) {
    const response = await send(url, {
      ...validMessage,
      from: " +919000000001 ",
      text: "  Hello from the chat  ",
    });
    assert.equal(response.status, 200);
    responses.push(await response.json());
  }
  assert.equal(requests.length, 2);
  const latest = Math.floor(Date.now() / 1000);
  for (const [index, request] of requests.entries()) {
    assert.equal(request.method, "POST");
    assert.equal(request.url.pathname, "/mock/simulate-message");
    assert.equal(request.headers["content-type"], "application/json");
    assert.equal(request.body.from, "919000000001");
    assert.equal(request.body.to, "whap-account");
    assert.match(request.body.message.id, /^wamid\.[A-Za-z0-9.-]+$/);
    assert.equal(request.body.message.type, "text");
    assert.deepEqual(request.body.message.text, { body: validMessage.text });
    assert.match(request.body.message.timestamp, /^\d+$/);
    assert.ok(Number(request.body.message.timestamp) >= earliest);
    assert.ok(Number(request.body.message.timestamp) <= latest);
    assert.deepEqual(responses[index], {
      success: true,
      messageId: request.body.message.id,
    });
  }
  assert.notEqual(requests[0].body.message.id, requests[1].body.message.id);
});

test("upstream refusal remains an error instead of reporting a sent message", async (t) => {
  const { url } = await fixture(t, (_request, response) =>
    reply(response, 400, {
      error: {
        message: "No webhook URL configured",
        type: "webhook_not_configured",
        code: 400,
      },
    }),
  );
  const response = await send(url, validMessage);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: "Whap: No webhook URL configured",
  });
});

test("a success HTTP status without Whap acceptance remains an error", async (t) => {
  const { url } = await fixture(t, (_request, response) =>
    reply(response, 200, { success: false }),
  );
  const response = await send(url, validMessage);
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /did not accept/);
});

test("upstream timeout returns a useful non-success response", async (t) => {
  const { url, requests } = await fixture(t, () => {}, {
    requestTimeoutMs: 50,
  });
  const response = await send(url, validMessage);
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /Cannot reach Whap/);
  assert.equal(requests.length, 1);
});

test("empty or oversized text and invalid participants never reach Whap", async (t) => {
  const { url, requests } = await fixture(t, (_request, response) =>
    reply(response, 200, { success: true }),
  );
  for (const replacement of [
    { text: "" },
    { text: " \n\t " },
    { text: "x".repeat(4097) },
    { text: 42 },
    { from: "abc" },
    { from: "1234567" },
    { from: "0123456789" },
    { from: "1".repeat(16) },
    { to: "" },
    { to: "account/another-path" },
  ]) {
    const response = await send(url, { ...validMessage, ...replacement });
    assert.equal(response.status, 400, JSON.stringify(replacement));
    assert.equal(typeof (await response.json()).error, "string");
  }
  const missingPair = await fetch(`${url}/api/messages?from=919000000001`);
  assert.equal(missingPair.status, 400);
  assert.equal(requests.length, 0);
});

test("foreign Origin and cross-site fetch are rejected before reaching Whap", async (t) => {
  const { url, requests } = await fixture(t, (_request, response) =>
    reply(response, 200, { success: true }),
  );
  for (const headers of [
    { Origin: "https://foreign.example" },
    { "Sec-Fetch-Site": "cross-site" },
  ]) {
    const response = await send(url, validMessage, headers);
    assert.equal(response.status, 403);
    assert.match((await response.json()).error, /local URL/);
  }
  assert.equal(requests.length, 0);
});

test("foreign Host is rejected before reaching Whap", async (t) => {
  const { url, requests } = await fixture(t, (_request, response) =>
    reply(response, 200, { connected: true }),
  );
  const result = await new Promise((resolve, reject) => {
    const request = httpRequest(
      `${url}/api/status`,
      { headers: { Host: "foreign.example" } },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          }),
        );
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end();
  });
  assert.equal(result.status, 403);
  assert.match(result.body.error, /local chat URL/);
  assert.equal(requests.length, 0);
});
