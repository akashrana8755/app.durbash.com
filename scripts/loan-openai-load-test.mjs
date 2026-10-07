import { createHmac } from "node:crypto";
import { lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const require = createRequire(
  new URL("../apps/kernel/package.json", import.meta.url),
);
const MESSAGE_COUNT = 1000;
const delay = (milliseconds) =>
  new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));

function invariant(condition, safeMessage) {
  if (!condition) throw new Error(safeMessage);
}

export function distribution(values) {
  const sorted = values
    .filter(Number.isFinite)
    .sort((left, right) => left - right);
  if (!sorted.length)
    return {
      count: 0,
      minimum: null,
      p50: null,
      p95: null,
      p99: null,
      maximum: null,
    };
  const percentile = (percentage) =>
    sorted[Math.max(0, Math.ceil(sorted.length * percentage) - 1)];
  return {
    count: sorted.length,
    minimum: sorted[0],
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    maximum: sorted.at(-1),
  };
}

export function validateConfig(config) {
  invariant(
    config && typeof config === "object",
    "Private load-test configuration required",
  );
  const api = new URL(config.apiBaseUrl);
  invariant(
    api.protocol === "http:" &&
      ["127.0.0.1", "[::1]"].includes(api.hostname) &&
      !api.username &&
      !api.password &&
      api.pathname === "/" &&
      !api.search &&
      !api.hash,
    "Load test only permits a literal loopback HTTP API origin",
  );
  const whap = new URL(config.whapBaseUrl);
  invariant(
    whap.protocol === "http:" &&
      ["127.0.0.1", "[::1]"].includes(whap.hostname) &&
      !whap.username &&
      !whap.password &&
      whap.pathname === "/" &&
      !whap.search &&
      !whap.hash,
    "Load test requires a literal loopback Whap simulator origin",
  );
  const database = new URL(config.databaseUrl);
  invariant(
    ["postgres:", "postgresql:"].includes(database.protocol) &&
      ["127.0.0.1", "[::1]"].includes(database.hostname) &&
      /^\/durbash_openai_load_[a-zA-Z0-9_]+$/.test(database.pathname),
    "Load test requires an isolated loopback durbash_openai_load_ database",
  );
  invariant(
    /^[a-f0-9-]{36}$/i.test(config.workspaceId),
    "Load-test workspace identity is invalid",
  );
  invariant(
    typeof config.campaignId === "string" && config.campaignId.length > 0,
    "Load-test campaign required",
  );
  invariant(
    /^[A-Za-z0-9._:-]{1,128}$/.test(config.accountId),
    "Load-test receiving account required",
  );
  invariant(
    /^[A-Za-z0-9-]{1,80}$/.test(config.runId),
    "Load-test run ID required",
  );
  invariant(
    typeof config.webhookSecret === "string" &&
      Buffer.byteLength(config.webhookSecret) >= 32,
    "Private webhook credential required",
  );
  invariant(
    config.realOpenAi === true && config.liveWhatsappDisabled === true,
    "Run requires real OpenAI and disabled live WhatsApp confirmation",
  );
  invariant(
    Array.isArray(config.contacts) && config.contacts.length === MESSAGE_COUNT,
    "Exactly 1000 preseeded fictional customer identities required",
  );
  invariant(
    config.contacts.every(
      (contact) =>
        typeof contact.contactId === "string" &&
        contact.contactId.length > 0 &&
        /^[1-9]\d{7,14}$/.test(contact.phone),
    ),
    "Invalid fictional customer identity",
  );
  invariant(
    new Set(config.contacts.map((contact) => contact.contactId)).size ===
      MESSAGE_COUNT &&
      new Set(config.contacts.map((contact) => contact.phone)).size ===
        MESSAGE_COUNT,
    "The 1000 customers must have distinct contacts and phone numbers",
  );
  if (config.maxWaitMs !== undefined)
    invariant(
      Number.isInteger(config.maxWaitMs) &&
        config.maxWaitMs >= 30_000 &&
        config.maxWaitMs <= 7_200_000,
      "Invalid run timeout",
    );
  if (config.stopFile !== undefined)
    invariant(
      typeof config.stopFile === "string" &&
        isAbsolute(config.stopFile) &&
        !config.stopFile.includes("\0") &&
        config.stopFile.length <= 4096,
      "Provider stop file must be an absolute local filesystem path",
    );
  if (config.retryTransientIngress !== undefined)
    invariant(
      typeof config.retryTransientIngress === "boolean",
      "Transient ingress retries must be explicitly enabled or disabled",
    );
  return config;
}

/** Existence is sufficient; never read potentially sensitive provider failure contents. */
export async function guardStopExists(stopFile) {
  if (!stopFile) return false;
  try {
    await lstat(stopFile);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

export function webhookBody({
  accountId,
  contact,
  providerMessageId,
  timestamp,
  text,
}) {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "local-openai-load-test",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: accountId },
              messages: [
                {
                  from: contact.phone,
                  id: providerMessageId,
                  timestamp,
                  type: "text",
                  text: { body: text },
                },
              ],
            },
          },
        ],
      },
    ],
  });
}

export function retryAfterMilliseconds(value, now = Date.now()) {
  if (typeof value !== "string" || value.length > 128) return 1000;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) {
    const milliseconds = Number(value.trim()) * 1000;
    return Number.isFinite(milliseconds) && milliseconds >= 0
      ? milliseconds
      : 1000;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : 1000;
}

/** Every request is initiated without pacing; application workers retain their own concurrency caps. */
export async function submitBurst(config, envelopes, fetchImpl = fetch) {
  const started = performance.now();
  return Promise.all(
    envelopes.map(async ({ body, ordinal }) => {
      const initiated = performance.now();
      const signature = `sha256=${createHmac("sha256", config.webhookSecret).update(body).digest("hex")}`;
      try {
        const response = await fetchImpl(
          `${config.apiBaseUrl.replace(/\/$/, "")}/webhooks/loan-whatsapp/whap`,
          {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(120_000),
            headers: {
              "content-type": "application/json",
              "x-hub-signature-256": signature,
            },
            body,
          },
        );
        // Never log provider payloads, raw errors, requests or credential-bearing response bodies.
        const bytes = await response.arrayBuffer();
        let result = null;
        if (bytes.byteLength <= 16_384) {
          try {
            result = JSON.parse(Buffer.from(bytes).toString("utf8"));
          } catch {
            /* Preserve the received HTTP status even when its body is not JSON. */
          }
        }
        return {
          ordinal,
          initiatedAfterMs: initiated - started,
          elapsedMs: performance.now() - initiated,
          status: response.status,
          retryAfterMs: retryAfterMilliseconds(
            response.headers.get("retry-after"),
          ),
          accepted:
            response.ok && result?.received === 1 && result?.queued === true,
          errorCode:
            typeof result?.error?.code === "string" &&
            /^[A-Z][A-Z0-9_]{0,99}$/.test(result.error.code)
              ? result.error.code
              : null,
        };
      } catch (error) {
        return {
          ordinal,
          initiatedAfterMs: initiated - started,
          elapsedMs: performance.now() - initiated,
          status: null,
          retryAfterMs: null,
          accepted: false,
          errorCode:
            error?.name === "TimeoutError"
              ? "HTTP_TIMEOUT"
              : "HTTP_REQUEST_FAILED",
        };
      }
    }),
  );
}

/** Retry only explicit transient HTTP refusals, reusing the original signed bytes and IDs. */
export async function retryTransientIngress(
  config,
  envelopes,
  initialResults,
  options = {},
) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? delay;
  const now = options.now ?? (() => performance.now());
  const stopCheck =
    options.stopCheck ?? (() => guardStopExists(config.stopFile));
  const deadline = options.deadline ?? Infinity;
  const finalResults = initialResults.map((row) => ({ ...row }));
  const byOrdinal = new Map(
    envelopes.map((envelope) => [envelope.ordinal, envelope]),
  );
  const retryCandidates = finalResults.filter(
    (row) => !row.accepted && [503, 429].includes(row.status),
  );
  const retryResults = [];
  let nextCandidate = 0;
  let stoppedByGuard = false;
  let timedOut = false;
  async function canContinue() {
    if (await stopCheck()) {
      stoppedByGuard = true;
      return false;
    }
    if (now() >= deadline) {
      timedOut = true;
      return false;
    }
    return true;
  }
  async function waitBeforeRetry(milliseconds) {
    const until = now() + milliseconds;
    while (now() < until) {
      if (!(await canContinue())) return false;
      await sleep(Math.max(0, Math.min(250, until - now())));
    }
    return canContinue();
  }
  const worker = async () => {
    for (;;) {
      const index = nextCandidate++;
      if (index >= retryCandidates.length || !(await canContinue())) return;
      const row = retryCandidates[index];
      for (let attempt = 2; attempt <= 10; attempt++) {
        if (!(await waitBeforeRetry(row.retryAfterMs ?? 1000))) return;
        const envelope = byOrdinal.get(row.ordinal);
        invariant(envelope, "Retry envelope must match an original request");
        const [retried] = await submitBurst(config, [envelope], fetchImpl);
        retryResults.push({ ...retried, attempt });
        Object.assign(row, retried);
        if (options.onProgress)
          await options.onProgress({
            retryAttempts: retryResults.length,
            accepted: finalResults.filter((result) => result.accepted).length,
          });
        if (row.accepted || ![503, 429].includes(row.status)) break;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(10, retryCandidates.length) }, worker),
  );
  return {
    finalResults,
    retryResults,
    stoppedByGuard,
    timedOut,
    recoveredAfterRetry: finalResults.filter(
      (row, index) => row.accepted && !initialResults[index].accepted,
    ).length,
  };
}

async function preflight(client, config, messageIds) {
  await client.query("SET ROLE durbash_owner");
  await client.query("SET default_transaction_read_only=on");
  const {
    rows: [database],
  } = await client.query("SELECT current_database() AS name");
  invariant(
    database.name === new URL(config.databaseUrl).pathname.slice(1),
    "Connected to an unexpected database",
  );
  const {
    rows: [counts],
  } = await client.query(
    `SELECT
    (SELECT count(*)::integer FROM loan.contacts WHERE workspace_id=$1::uuid) AS contacts,
    (SELECT count(*)::integer FROM loan.campaigns WHERE workspace_id=$1::uuid) AS campaigns,
    (SELECT count(*)::integer FROM loan.messages WHERE workspace_id=$1::uuid) AS messages,
    (SELECT count(*)::integer FROM loan.whatsapp_cloud_inbox WHERE workspace_id=$1::uuid) AS inbox,
    (SELECT count(*)::integer FROM loan.provider_call_observations WHERE workspace_id=$1::uuid) AS provider_calls`,
    [config.workspaceId],
  );
  invariant(
    counts.contacts === MESSAGE_COUNT &&
      counts.campaigns === 1 &&
      counts.messages === 0 &&
      counts.inbox === 0 &&
      counts.provider_calls === 0,
    "Disposable workspace must contain precisely 1000 contacts, one campaign and no conversation or provider history",
  );
  const { rows: fixtures } = await client.query(
    `SELECT c.id,c.phone,b.active,b.campaign_id,
    p.payload->>'status' AS campaign_status,a.payload->>'status' AS agent_status
    FROM loan.contacts c JOIN loan.whatsapp_bindings b ON b.workspace_id=c.workspace_id AND b.contact_id=c.id
    JOIN loan.campaigns p ON p.workspace_id=b.workspace_id AND p.id=b.campaign_id
    JOIN loan.agents a ON a.workspace_id=b.workspace_id AND a.id=b.agent_id
    WHERE c.workspace_id=$1::uuid`,
    [config.workspaceId],
  );
  const expected = new Map(
    config.contacts.map((contact) => [contact.contactId, contact.phone]),
  );
  invariant(
    fixtures.length === MESSAGE_COUNT &&
      fixtures.every(
        (row) =>
          expected.get(row.id) === row.phone.replace(/\D/g, "") &&
          row.active &&
          row.campaign_id === config.campaignId &&
          row.campaign_status === "Active",
      ),
    "Every fixture must have the expected active campaign binding",
  );
  invariant(
    new Set(messageIds).size === MESSAGE_COUNT,
    "Message IDs must be unique",
  );
}

async function queueProgress(client, config, messageIds) {
  const { rows } = await client.query(
    `SELECT state,count(*)::integer AS count
    FROM loan.whatsapp_cloud_inbox WHERE workspace_id=$1::uuid AND account_id=$2
      AND provider_message_id=ANY($3::text[]) GROUP BY state`,
    [config.workspaceId, config.accountId, messageIds],
  );
  return Object.fromEntries(rows.map((row) => [row.state, row.count]));
}

async function evidence(client, config, messageIds) {
  const parameters = [config.workspaceId, config.accountId, messageIds];
  const { rows: arrivals } = await client.query(
    `SELECT
    (extract(epoch FROM max(i.received_at)-min(i.received_at))*1000)::double precision AS arrival_spread_ms,
    count(*)::integer AS inbox_count,count(DISTINCT i.partition_key)::integer AS distinct_customers,
    count(*) FILTER(WHERE i.completed_at IS NOT NULL)::integer AS completed_receipts,
    sum(greatest(i.attempts-1,0))::integer AS additional_queue_attempts,
    min(i.received_at) AS first_received_at,max(i.completed_at) AS last_completed_at
    FROM loan.whatsapp_cloud_inbox i WHERE i.workspace_id=$1::uuid AND i.account_id=$2
      AND i.provider_message_id=ANY($3::text[])`,
    parameters,
  );
  const { rows: outcomes } = await client.query(
    `SELECT i.state AS queue_state,i.last_error_code,
    a.status AS admission_status,a.reason AS admission_reason,t.status AS turn_status,t.reason AS turn_reason,
    o.status AS outbox_status,count(*)::integer AS count
    FROM loan.whatsapp_cloud_inbox i LEFT JOIN loan.whatsapp_admissions a ON a.workspace_id=i.workspace_id
      AND a.account_id=i.account_id AND a.provider_message_id=i.provider_message_id
    LEFT JOIN loan.response_turns t ON t.workspace_id=a.workspace_id AND t.admission_id=a.admission_id
    LEFT JOIN loan.response_outbox o ON o.workspace_id=t.workspace_id AND o.turn_id=t.turn_id
    WHERE i.workspace_id=$1::uuid AND i.account_id=$2 AND i.provider_message_id=ANY($3::text[])
    GROUP BY i.state,i.last_error_code,a.status,a.reason,t.status,t.reason,o.status`,
    parameters,
  );
  const { rows: latencies } = await client.query(
    `SELECT
    (extract(epoch FROM i.completed_at-i.received_at)*1000)::double precision AS completion_ms,
    (extract(epoch FROM o.sent_at-i.received_at)*1000)::double precision AS reply_sent_ms,
    q.queue_wait_ms
    FROM loan.whatsapp_cloud_inbox i LEFT JOIN loan.whatsapp_admissions a ON a.workspace_id=i.workspace_id
      AND a.account_id=i.account_id AND a.provider_message_id=i.provider_message_id
    LEFT JOIN loan.response_turns t ON t.workspace_id=a.workspace_id AND t.admission_id=a.admission_id
    LEFT JOIN loan.response_outbox o ON o.workspace_id=t.workspace_id AND o.turn_id=t.turn_id
    LEFT JOIN LATERAL (SELECT min(e.duration_ms) AS queue_wait_ms FROM loan.activity_events e
      WHERE e.workspace_id=i.workspace_id AND e.trace_id=i.trace_id AND e.stage='queue' AND e.outcome='started') q ON true
    WHERE i.workspace_id=$1::uuid AND i.account_id=$2 AND i.provider_message_id=ANY($3::text[])`,
    parameters,
  );
  const { rows: physicalCalls } = await client.query(
    `SELECT p.provider,p.model,p.status,p.attempted,p.purpose,
    p.http_status,p.error_code,p.business_round,p.repair_attempt,p.duration_ms,p.input_tokens::float8,
    p.output_tokens::float8,p.cached_input_tokens::float8,p.estimated_cost_usd
    FROM loan.provider_call_observations p JOIN loan.whatsapp_cloud_inbox i ON i.workspace_id=p.workspace_id
      AND i.trace_id=p.trace_id WHERE i.workspace_id=$1::uuid AND i.account_id=$2
      AND i.provider_message_id=ANY($3::text[])`,
    parameters,
  );
  const { rows: activity } = await client.query(
    `SELECT e.stage,e.outcome,e.error_code,count(*)::integer AS count
    FROM loan.activity_events e JOIN loan.whatsapp_cloud_inbox i ON i.workspace_id=e.workspace_id AND i.trace_id=e.trace_id
    WHERE i.workspace_id=$1::uuid AND i.account_id=$2 AND i.provider_message_id=ANY($3::text[])
    GROUP BY e.stage,e.outcome,e.error_code`,
    parameters,
  );
  const {
    rows: [cardinality],
  } = await client.query(
    `SELECT count(DISTINCT a.admission_id)::integer AS admissions,
    count(DISTINCT t.turn_id)::integer AS turns,count(DISTINCT o.outbound_message_id)::integer AS replies,
    count(DISTINCT o.outbound_message_id) FILTER(WHERE o.status='SENT')::integer AS sent_replies,
    count(DISTINCT a.inbound_message_id)::integer AS inbound_messages
    FROM loan.whatsapp_admissions a LEFT JOIN loan.response_turns t ON t.workspace_id=a.workspace_id AND t.admission_id=a.admission_id
    LEFT JOIN loan.response_outbox o ON o.workspace_id=t.workspace_id AND o.turn_id=t.turn_id
    WHERE a.workspace_id=$1::uuid AND a.account_id=$2 AND a.provider_message_id=ANY($3::text[])`,
    parameters,
  );
  const histogram = (rows, key) =>
    Object.fromEntries(
      [...new Set(rows.map((row) => row[key] ?? "none"))].map((value) => [
        value,
        rows.filter((row) => (row[key] ?? "none") === value).length,
      ]),
    );
  const attempted = physicalCalls.filter((call) => call.attempted);
  const knownUsage = attempted.filter((call) => call.input_tokens !== null);
  const knownCost = attempted.filter(
    (call) => call.estimated_cost_usd !== null,
  );
  const sum = (rows, key) =>
    rows.reduce((total, row) => total + (row[key] ?? 0), 0);
  return {
    ...arrivals[0],
    cardinality,
    outcomes,
    latenciesMs: {
      queueWait: distribution(latencies.map((row) => row.queue_wait_ms)),
      endToEndReply: distribution(latencies.map((row) => row.reply_sent_ms)),
      queueCompletion: distribution(latencies.map((row) => row.completion_ms)),
      actualProviderCall: distribution(
        attempted.map((call) => call.duration_ms),
      ),
    },
    provider: {
      observations: physicalCalls.length,
      attemptedCalls: attempted.length,
      byProvider: histogram(physicalCalls, "provider"),
      byModel: histogram(physicalCalls, "model"),
      byStatus: histogram(physicalCalls, "status"),
      byPurpose: histogram(physicalCalls, "purpose"),
      byHttpStatus: histogram(physicalCalls, "http_status"),
      byErrorCode: histogram(physicalCalls, "error_code"),
      continuations: attempted.filter((call) => call.business_round === 2)
        .length,
      formatRepairs: attempted.filter((call) => call.purpose === "repair")
        .length,
      usageKnownCalls: knownUsage.length,
      usageUnknownCalls: attempted.length - knownUsage.length,
      tokens: {
        input: sum(knownUsage, "input_tokens"),
        output: sum(knownUsage, "output_tokens"),
        cachedInput: sum(knownUsage, "cached_input_tokens"),
      },
      pricedCalls: knownCost.length,
      unpricedCalls: attempted.length - knownCost.length,
      estimatedCostUsd: knownCost.length
        ? sum(knownCost, "estimated_cost_usd")
        : null,
    },
    activity,
  };
}

async function verifyWhapDelivery(client, config, messageIds) {
  const { rows: expected } = await client.query(
    `SELECT o.provider_message_id,o.recipient,o.account_id,o.reply_text
    FROM loan.whatsapp_admissions a JOIN loan.response_turns t ON t.workspace_id=a.workspace_id AND t.admission_id=a.admission_id
    JOIN loan.response_outbox o ON o.workspace_id=t.workspace_id AND o.turn_id=t.turn_id
    WHERE a.workspace_id=$1::uuid AND a.account_id=$2 AND a.provider_message_id=ANY($3::text[]) AND o.status='SENT'`,
    [config.workspaceId, config.accountId, messageIds],
  );
  const response = await fetch(
    `${config.whapBaseUrl.replace(/\/$/, "")}/conversation`,
    {
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    },
  );
  invariant(response.ok, "Whap delivery verification unavailable");
  const bytes = await response.arrayBuffer();
  invariant(
    bytes.byteLength <= 8_388_608,
    "Whap delivery verification exceeds bounded fixture history",
  );
  const history = JSON.parse(Buffer.from(bytes).toString("utf8"));
  invariant(
    Array.isArray(history.messages),
    "Whap simulator history unavailable",
  );
  const byId = new Map(
    history.messages
      .filter((message) => message.direction === "sent")
      .map((message) => [message.id, message]),
  );
  let matched = 0;
  let missing = 0;
  let mismatched = 0;
  for (const row of expected) {
    const message = byId.get(row.provider_message_id);
    if (!message) {
      missing++;
      continue;
    }
    if (
      String(message.to).replace(/\D/g, "") ===
        row.recipient.replace(/\D/g, "") &&
      message.from === row.account_id &&
      message.text === row.reply_text
    )
      matched++;
    else mismatched++;
  }
  return {
    sentRepliesExpected: expected.length,
    exactRepliesFound: matched,
    missingReplies: missing,
    mismatchedReplies: mismatched,
    duplicateProviderIds:
      history.messages.filter((message) => message.direction === "sent")
        .length - byId.size,
  };
}

export async function runLoadTest(config, outputPath) {
  validateConfig(config);
  const { Client } = require("pg");
  const client = new Client({ connectionString: config.databaseUrl });
  await client.connect();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const messageIds = config.contacts.map(
    (_, ordinal) => `${config.runId}-${String(ordinal + 1).padStart(4, "0")}`,
  );
  const envelopes = config.contacts.map((contact, ordinal) => ({
    ordinal: ordinal + 1,
    body: webhookBody({
      accountId: config.accountId,
      contact,
      providerMessageId: messageIds[ordinal],
      timestamp,
      text:
        config.messageText ??
        "Hello. What information do you need from me to begin a home loan enquiry?",
    }),
  }));
  try {
    await preflight(client, config, messageIds);
    if (config.stopFile) {
      const parent = await stat(dirname(config.stopFile));
      invariant(
        parent.isDirectory() && (parent.mode & 0o077) === 0,
        "Provider stop file must be within a protected private directory",
      );
      invariant(
        !(await guardStopExists(config.stopFile)),
        "Provider stop guard already exists; no message burst was submitted",
      );
    }
    const result = {
      runId: config.runId,
      requestedMessages: MESSAGE_COUNT,
      distinctFictionalCustomers: MESSAGE_COUNT,
      channel: "local Whap signed webhook",
      modelProvider: "real OpenAI",
      liveWhatsapp: false,
      startedAt: new Date().toISOString(),
      runtime: config.runtime ?? null,
      completed: false,
      stoppedByGuard: false,
    };
    await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
    const save = () =>
      writeFile(outputPath, `${JSON.stringify(result, null, 2)}\n`, {
        mode: 0o600,
      });
    const started = performance.now();
    const deadline = started + (config.maxWaitMs ?? 5_400_000);
    const http = await submitBurst(config, envelopes);
    const initialAccepted = http.filter((row) => row.accepted).length;
    result.http = {
      accepted: initialAccepted,
      initialAccepted,
      initialRejected: http.length - initialAccepted,
      initialResults: http,
      totalHttpAttempts: http.length,
      retryAttempts: 0,
      recoveredAfterRetry: 0,
      durationMs: distribution(http.map((row) => row.elapsedMs)),
      initiationSpreadMs: Math.max(...http.map((row) => row.initiatedAfterMs)),
      burstAcknowledgedMs: performance.now() - started,
      statuses: Object.fromEntries(
        [...new Set(http.map((row) => row.status ?? "network-error"))].map(
          (status) => [
            status,
            http.filter((row) => (row.status ?? "network-error") === status)
              .length,
          ],
        ),
      ),
      failedRequestOrdinals: http
        .filter((row) => !row.accepted)
        .map(({ ordinal, status, errorCode }) => ({
          ordinal,
          status,
          errorCode,
        })),
    };
    result.http.initialStatuses = { ...result.http.statuses };
    result.http.initialDurationMs = { ...result.http.durationMs };
    result.http.initialRejectedRequests = result.http.failedRequestOrdinals.map(
      (row) => ({ ...row }),
    );
    result.burstAcceptedWithoutRetry = initialAccepted === MESSAGE_COUNT;
    await save();
    console.log(
      JSON.stringify({
        event: "load_burst_acknowledged",
        accepted: result.http.accepted,
        requested: MESSAGE_COUNT,
        httpMs: result.http.durationMs,
        initiationSpreadMs: result.http.initiationSpreadMs,
      }),
    );
    if (
      config.retryTransientIngress === true &&
      initialAccepted < MESSAGE_COUNT
    ) {
      let nextRetryLog = 0;
      const retried = await retryTransientIngress(config, envelopes, http, {
        deadline,
        onProgress: async (progress) => {
          result.http.retryAttempts = progress.retryAttempts;
          result.http.totalHttpAttempts = http.length + progress.retryAttempts;
          result.http.accepted = progress.accepted;
          const elapsedMs = performance.now() - started;
          if (elapsedMs >= nextRetryLog) {
            nextRetryLog = elapsedMs + 30_000;
            console.log(
              JSON.stringify({
                event: "load_ingress_retry_progress",
                ...progress,
              }),
            );
            await save();
          }
        },
      });
      result.http.retryResults = retried.retryResults;
      result.http.retryAttempts = retried.retryResults.length;
      result.http.totalHttpAttempts = http.length + retried.retryResults.length;
      result.http.recoveredAfterRetry = retried.recoveredAfterRetry;
      result.http.accepted = retried.finalResults.filter(
        (row) => row.accepted,
      ).length;
      result.http.finalAccepted = result.http.accepted;
      result.http.finalResults = retried.finalResults;
      result.http.failedAfterRetries = retried.finalResults
        .filter((row) => !row.accepted)
        .map(({ ordinal, status, errorCode }) => ({
          ordinal,
          status,
          errorCode,
        }));
      result.stoppedByGuard = retried.stoppedByGuard;
      if (retried.timedOut) result.timedOut = true;
      await save();
      console.log(
        JSON.stringify({
          event: "load_ingress_retries_finished",
          initialAccepted,
          finalAccepted: result.http.accepted,
          recoveredAfterRetry: retried.recoveredAfterRetry,
          retryAttempts: result.http.retryAttempts,
          totalHttpAttempts: result.http.totalHttpAttempts,
          stoppedByGuard: result.stoppedByGuard,
        }),
      );
    } else result.http.finalAccepted = initialAccepted;
    let nextProgressLog = 0;
    for (;;) {
      result.queueStates = await queueProgress(client, config, messageIds);
      const total = Object.values(result.queueStates).reduce(
        (left, right) => left + right,
        0,
      );
      const terminal = ["DONE", "IGNORED", "DEAD_LETTER", "UNKNOWN"].reduce(
        (sum, state) => sum + (result.queueStates[state] ?? 0),
        0,
      );
      const elapsedMs = performance.now() - started;
      if (elapsedMs >= nextProgressLog) {
        console.log(
          JSON.stringify({
            event: "load_progress",
            elapsedSeconds: Math.round(elapsedMs / 1000),
            states: result.queueStates,
            accepted: result.http.accepted,
          }),
        );
        nextProgressLog = elapsedMs + 30_000;
        result.elapsedMs = elapsedMs;
        await save();
      }
      if (result.stoppedByGuard || (await guardStopExists(config.stopFile))) {
        result.stoppedByGuard = true;
        console.log(
          JSON.stringify({ event: "load_stopped_by_provider_guard" }),
        );
        break;
      }
      if (total >= result.http.accepted && terminal === total && total > 0)
        break;
      if (performance.now() >= deadline) {
        result.timedOut = true;
        break;
      }
      await delay(5_000);
    }
    // Business completion and asynchronous telemetry persistence have separate lifecycles.
    await delay(2_000);
    result.queueStates = await queueProgress(client, config, messageIds);
    Object.assign(result, await evidence(client, config, messageIds));
    result.whapDelivery = await verifyWhapDelivery(client, config, messageIds);
    result.finishedAt = new Date().toISOString();
    result.elapsedMs = performance.now() - started;
    result.completed =
      !result.timedOut &&
      !result.stoppedByGuard &&
      result.http.accepted === MESSAGE_COUNT &&
      result.queueStates.DONE === MESSAGE_COUNT &&
      result.cardinality.sent_replies === MESSAGE_COUNT &&
      result.cardinality.admissions === MESSAGE_COUNT &&
      result.cardinality.turns === MESSAGE_COUNT &&
      result.whapDelivery.exactRepliesFound === MESSAGE_COUNT &&
      result.whapDelivery.missingReplies === 0 &&
      result.whapDelivery.mismatchedReplies === 0 &&
      result.whapDelivery.duplicateProviderIds === 0 &&
      result.provider.attemptedCalls >= MESSAGE_COUNT &&
      !Object.keys(result.provider.byProvider).some(
        (provider) => !provider.toLowerCase().includes("openai"),
      );
    result.replyThroughputPerSecond =
      result.cardinality.sent_replies / (result.elapsedMs / 1000);
    await save();
    console.log(
      JSON.stringify({
        event: "load_test_finished",
        completed: result.completed,
        stoppedByGuard: result.stoppedByGuard,
        elapsedSeconds: result.elapsedMs / 1000,
        queueStates: result.queueStates,
        cardinality: result.cardinality,
        tokens: result.provider.tokens,
        actualCalls: result.provider.attemptedCalls,
        endToEndReplyMs: result.latenciesMs.endToEndReply,
        outputPath,
      }),
    );
    return result;
  } finally {
    await client.end();
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.umask(0o077);
  const [configPath, outputPath] = process.argv.slice(2);
  try {
    invariant(
      configPath && outputPath,
      "Usage: node scripts/loan-openai-load-test.mjs PRIVATE_CONFIG_PATH OUTPUT_PATH",
    );
    const metadata = await stat(configPath);
    invariant(
      (metadata.mode & 0o077) === 0,
      "Load-test configuration must have private filesystem permissions",
    );
    const result = await runLoadTest(
      JSON.parse(await readFile(configPath, "utf8")),
      resolve(outputPath),
    );
    if (!result.completed) process.exitCode = 1;
  } catch (error) {
    // Database/network exceptions may embed private configuration; expose only a fixed safe failure.
    console.error(
      JSON.stringify({
        event: "load_test_driver_failed",
        errorCode:
          typeof error?.code === "string" &&
          /^[A-Z0-9_]{1,40}$/.test(error.code)
            ? error.code
            : "DRIVER_FAILURE",
      }),
    );
    process.exitCode = 1;
  }
}
