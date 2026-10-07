import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  distribution,
  guardStopExists,
  retryAfterMilliseconds,
  retryTransientIngress,
  submitBurst,
  validateConfig,
  webhookBody,
} from "./loan-openai-load-test.mjs";

function privateConfig(overrides = {}) {
  return {
    apiBaseUrl: "http://127.0.0.1:4319",
    whapBaseUrl: "http://127.0.0.1:4310",
    databaseUrl: "postgresql://private@127.0.0.1:5432/durbash_openai_load_test",
    workspaceId: "11000000-0000-4000-8000-000000000001",
    campaignId: "fictional-home-loan",
    accountId: "local-loadtest",
    runId: "test-1000",
    webhookSecret: "not-a-real-secret-but-32-characters-long",
    realOpenAi: true,
    liveWhatsappDisabled: true,
    contacts: Array.from({ length: 1000 }, (_, index) => ({
      contactId: `fictional-${index}`,
      phone: `9199000${String(index).padStart(5, "0")}`,
    })),
    ...overrides,
  };
}

test("refuses public endpoints, existing local database names, disabled real provider and repeated identities", () => {
  assert.equal(validateConfig(privateConfig()).contacts.length, 1000);
  for (const overrides of [
    { apiBaseUrl: "https://app.durbash.com" },
    { apiBaseUrl: "http://localhost:4319" },
    { apiBaseUrl: "http://127.0.0.1:4319/path" },
    { whapBaseUrl: "https://graph.facebook.com" },
    {
      databaseUrl:
        "postgresql://private@169.58.149.126:5432/durbash_openai_load_test",
    },
    {
      databaseUrl:
        "postgresql://private@127.0.0.1:5432/durbash_message_test_20260922",
    },
    { realOpenAi: false },
    { liveWhatsappDisabled: false },
    { stopFile: "relative-stop-file" },
    { stopFile: "https://public.invalid/stop" },
    { retryTransientIngress: "true" },
    { contacts: [privateConfig().contacts[0]] },
    {
      contacts: Array.from({ length: 1000 }, () => privateConfig().contacts[0]),
    },
  ])
    assert.throws(() => validateConfig(privateConfig(overrides)));
});

test("detects a newly created protected provider stop marker without exposing its contents", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "loan-provider-stop-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const stopFile = join(directory, "provider-stop.json");
  assert.equal(validateConfig(privateConfig({ stopFile })).stopFile, stopFile);
  assert.equal(await guardStopExists(undefined), false);
  assert.equal(await guardStopExists(stopFile), false);
  await writeFile(stopFile, "private provider failure metadata", {
    mode: 0o600,
  });
  assert.equal(await guardStopExists(stopFile), true);
});

test("nearest-rank percentiles exclude missing timing evidence rather than turn it into zero", () => {
  assert.deepEqual(distribution([null, undefined, NaN]), {
    count: 0,
    minimum: null,
    p50: null,
    p95: null,
    p99: null,
    maximum: null,
  });
  assert.deepEqual(
    distribution(Array.from({ length: 100 }, (_, index) => index + 1)),
    {
      count: 100,
      minimum: 1,
      p50: 50,
      p95: 95,
      p99: 99,
      maximum: 100,
    },
  );
});

test("burst initiates all requests before awaiting any response and requires durable queue acknowledgement", async () => {
  const responses = [];
  const config = privateConfig();
  const envelopes = config.contacts.map((contact, ordinal) => ({
    ordinal,
    body: webhookBody({
      accountId: config.accountId,
      contact,
      providerMessageId: `test-${ordinal}`,
      timestamp: "1791378000",
      text: "Fictional home-loan question",
    }),
  }));
  const result = submitBurst(
    config,
    envelopes,
    async (_url, request) =>
      new Promise((resolveResponse) => {
        assert.equal(
          request.headers["x-hub-signature-256"],
          `sha256=${createHmac("sha256", config.webhookSecret).update(request.body).digest("hex")}`,
        );
        responses.push(resolveResponse);
      }),
  );
  assert.equal(responses.length, 1000);
  for (const [index, resolveResponse] of responses.entries())
    resolveResponse(
      new Response(
        JSON.stringify({
          received: 1,
          queued: index !== 1,
        }),
        { status: index === 2 ? 429 : 200 },
      ),
    );
  const rows = await result;
  assert.equal(rows.filter((row) => row.accepted).length, 998);
  assert.equal(rows[1].accepted, false);
  assert.equal(rows[2].status, 429);
});

test("real localhost HTTP receives individually signed webhook envelopes without model calls", async (context) => {
  const config = privateConfig();
  const seen = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    assert.equal(request.url, "/webhooks/loan-whatsapp/whap");
    assert.equal(
      request.headers["x-hub-signature-256"],
      `sha256=${createHmac("sha256", config.webhookSecret).update(body).digest("hex")}`,
    );
    const parsed = JSON.parse(body);
    const message = parsed.entry[0].changes[0].value.messages[0];
    seen.push(message.id);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ received: 1, queued: true }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => {
    server.closeAllConnections();
    server.close();
  });
  config.apiBaseUrl = `http://127.0.0.1:${server.address().port}`;
  const envelopes = config.contacts.slice(0, 30).map((contact, ordinal) => ({
    ordinal,
    body: webhookBody({
      accountId: config.accountId,
      contact,
      providerMessageId: `http-${ordinal}`,
      timestamp: "1791378000",
      text: "Fictional home-loan question",
    }),
  }));
  const rows = await submitBurst(config, envelopes);
  assert.equal(rows.filter((row) => row.accepted).length, 30);
  assert.equal(new Set(seen).size, 30);
});

test("reports a timeout without exposing request or credential values", async () => {
  const config = privateConfig();
  const [result] = await submitBurst(
    config,
    [{ ordinal: 1, body: "{}" }],
    async () => {
      throw Object.assign(new Error("private credential must not be emitted"), {
        name: "TimeoutError",
      });
    },
  );
  assert.equal(result.errorCode, "HTTP_TIMEOUT");
  assert.equal(JSON.stringify(result).includes("private credential"), false);
});

test("Retry-After respects seconds and HTTP dates and defaults to one second when unavailable", () => {
  const now = Date.parse("Wed, 07 Oct 2026 12:00:00 GMT");
  assert.equal(retryAfterMilliseconds("2.5", now), 2500);
  assert.equal(
    retryAfterMilliseconds("Wed, 07 Oct 2026 12:00:04 GMT", now),
    4000,
  );
  assert.equal(retryAfterMilliseconds("Wed, 07 Oct 2026 11:59:59 GMT", now), 0);
  assert.equal(retryAfterMilliseconds(null, now), 1000);
  assert.equal(retryAfterMilliseconds("invalid-header", now), 1000);
});

test("transient retries preserve signed bytes and provider IDs with at most ten HTTP requests in flight", async () => {
  const config = privateConfig();
  const envelopes = config.contacts.slice(0, 14).map((contact, ordinal) => ({
    ordinal,
    body: webhookBody({
      accountId: config.accountId,
      contact,
      providerMessageId: `retry-${ordinal}`,
      timestamp: "1791378000",
      text: "Fictional home-loan question",
    }),
  }));
  const initial = envelopes.map(({ ordinal }) => ({
    ordinal,
    status: ordinal === 12 ? 401 : ordinal === 13 ? null : 503,
    accepted: false,
    retryAfterMs: 0,
  }));
  const seen = [];
  let active = 0;
  let maximumActive = 0;
  const result = await retryTransientIngress(config, envelopes, initial, {
    fetchImpl: async (_url, request) => {
      active++;
      maximumActive = Math.max(maximumActive, active);
      const envelope = envelopes.find(
        (candidate) => candidate.body === request.body,
      );
      assert.ok(envelope);
      assert.equal(
        request.headers["x-hub-signature-256"],
        `sha256=${createHmac("sha256", config.webhookSecret).update(envelope.body).digest("hex")}`,
      );
      seen.push(envelope.ordinal);
      await new Promise((resolveWait) => setTimeout(resolveWait, 2));
      active--;
      return new Response(JSON.stringify({ received: 1, queued: true }), {
        status: 200,
      });
    },
  });
  assert.equal(maximumActive, 10);
  assert.equal(new Set(seen).size, 12);
  assert.equal(result.retryResults.length, 12);
  assert.equal(result.recoveredAfterRetry, 12);
  assert.equal(result.finalResults.filter((row) => row.accepted).length, 12);
  assert.equal(result.finalResults[12].status, 401);
  assert.equal(result.finalResults[13].status, null);
  assert.equal(
    initial.every((row) => !row.accepted),
    true,
  );
});

test("persistent 429/503 refusals stop at ten total attempts per event", async () => {
  const config = privateConfig();
  const result = await retryTransientIngress(
    config,
    [{ ordinal: 1, body: "{}" }],
    [{ ordinal: 1, status: 429, accepted: false, retryAfterMs: 0 }],
    {
      fetchImpl: async () =>
        new Response("busy", { status: 503, headers: { "retry-after": "0" } }),
    },
  );
  assert.equal(result.retryResults.length, 9);
  assert.equal(result.retryResults.at(-1).attempt, 10);
  assert.equal(result.finalResults[0].accepted, false);
  assert.equal(result.finalResults[0].status, 503);
});

test("Retry-After wait checks guard and deadline without submitting ambiguous or fatal requests again", async () => {
  const config = privateConfig();
  let clock = 0;
  let calls = 0;
  const options = {
    now: () => clock,
    sleep: async (duration) => {
      clock += duration;
    },
    fetchImpl: async () => {
      calls++;
      return new Response(JSON.stringify({ received: 1, queued: true }));
    },
  };
  const result = await retryTransientIngress(
    config,
    [{ ordinal: 1, body: "{}" }],
    [{ ordinal: 1, status: 503, accepted: false, retryAfterMs: 4000 }],
    { ...options, deadline: 3000 },
  );
  assert.equal(result.timedOut, true);
  assert.equal(calls, 0);
  clock = 0;
  const stopped = await retryTransientIngress(
    config,
    [{ ordinal: 1, body: "{}" }],
    [{ ordinal: 1, status: 503, accepted: false, retryAfterMs: 4000 }],
    {
      ...options,
      stopCheck: async () => clock >= 1000,
    },
  );
  assert.equal(stopped.stoppedByGuard, true);
  assert.equal(calls, 0);
});

test("retry timer stays nonnegative when the monotonic clock advances past the wait target between samples", async () => {
  let clock = 0;
  const slept = [];
  const result = await retryTransientIngress(
    privateConfig(),
    [{ ordinal: 1, body: "{}" }],
    [{ ordinal: 1, status: 503, accepted: false, retryAfterMs: 0.025 }],
    {
      now: () => {
        clock += 0.01;
        return clock;
      },
      sleep: async (milliseconds) => {
        slept.push(milliseconds);
      },
      fetchImpl: async () =>
        new Response(JSON.stringify({ received: 1, queued: true })),
    },
  );
  assert.equal(result.recoveredAfterRetry, 1);
  assert.equal(slept.length, 1);
  assert.equal(slept[0], 0);
});
