import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  safeRun,
  REQUIRED_SCHEMA,
  parseLiteralEnv,
  readEnvironment,
  databaseJson,
  cliOptions,
} from "./operations.mjs";
import {
  checkConfiguration,
  validWrappingKey,
  checkPrivateDirectory,
  runPreflight,
  preflightSql,
  checkRelease,
} from "./preflight.mjs";
import {
  monitorSettings,
  monitoringSql,
  safeMetrics,
  evaluateMetrics,
  completedBackup,
  checkServices,
  runMonitor,
  notifyOnChange,
} from "./monitor.mjs";

const env = {
  RELEASE_TAG: "test-release",
  POSTGRES_DB: "durbash_test",
  POSTGRES_USER: "bootstrap_test",
  POSTGRES_PASSWORD: "a".repeat(64),
  DURBASH_MIGRATOR_PASSWORD: "b".repeat(64),
  DURBASH_APP_PASSWORD: "c".repeat(64),
  DURBASH_WORKER_PASSWORD: "d".repeat(64),
  DURBASH_WORKSPACE_ID: "11111111-1111-4111-8111-111111111111",
  DURBASH_WORKSPACE_SLUG: "test",
  DURBASH_WORKSPACE_NAME: "Test",
  DURBASH_PRINCIPAL_ID: "22222222-2222-4222-8222-222222222222",
  DURBASH_PRINCIPAL_NAME: "Test",
  LOAN_KNOWLEDGE_WORKER_PRINCIPAL_ID: "33333333-3333-4333-8333-333333333333",
  LOAN_AUTOMATION_PRINCIPAL_ID: "44444444-4444-4444-8444-444444444444",
  LOAN_STAFF_ENABLED: "true",
  LOAN_STAFF_APPLICATION_ORIGIN: "https://app.durbash.com",
  LOAN_STAFF_BOOTSTRAP_OWNER_EMAIL: "owner@example.test",
  LOAN_STAFF_OIDC_ISSUER: "https://identity.example.test/",
  LOAN_STAFF_OIDC_AUTHORIZATION_ENDPOINT:
    "https://identity.example.test/authorize",
  LOAN_STAFF_OIDC_TOKEN_ENDPOINT: "https://identity.example.test/token",
  LOAN_STAFF_OIDC_JWKS_URL: "https://identity.example.test/jwks",
  LOAN_STAFF_OIDC_CLIENT_ID: "test-client",
  LOAN_STAFF_OIDC_CLIENT_SECRET: "synthetic-client-secret",
  LOAN_AI_PROVIDER_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  ALLOW_LIVE_LLM: "true",
  LOAN_RESPONSE_ENABLED: "true",
  LOAN_WHATSAPP_CLOUD_ENABLED: "true",
  LOAN_WHATSAPP_CLOUD_ALLOW_LIVE: "true",
  LOAN_WHATSAPP_CLOUD_PUBLIC_WEBHOOK_BASE_URL: "https://app.durbash.com",
  LOAN_DOCUMENT_EXTRACTION_ENABLED: "true",
  LOAN_DOCUMENT_OCR_PROVIDER: "openai",
};
const zeroMetrics = () =>
  Object.fromEntries(
    [
      "simulatorPending",
      "simulatorOldestSeconds",
      "simulatorRetrying",
      "simulatorFailed",
      "inboxRetrying",
      "launchPending",
      "launchOldestSeconds",
      "launchPartial",
      "launchRetrying",
      "followupDue",
      "followupOldestSeconds",
      "followupPaused",
      "followupUnknown",
      "inboxPending",
      "inboxOldestSeconds",
      "inboxDeadLetter",
      "inboxUnknown",
      "admissionFailed",
      "outgoingPending",
      "outgoingOldestSeconds",
      "outgoingUnknown",
      "deliveryFailed",
      "extractionPending",
      "extractionOldestSeconds",
      "extractionFailed",
      "publicationPending",
      "publicationOldestSeconds",
      "publicationFailed",
      "receiptsPending",
      "receiptsOldestSeconds",
    ].map((key) => [key, 0]),
  );
const services = JSON.stringify(
  [
    "postgres",
    "api",
    "messaging-worker",
    "document-worker",
    "knowledge-worker",
    "web",
  ].map((Service) => ({
    Service,
    State: "running",
    Health: "healthy",
  })),
);
const errors = (issues) => issues.filter((entry) => entry.level === "error");
const temporary = (t) => {
  const directory = mkdtempSync(resolve(tmpdir(), "durbash-ops-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

test("literal dotenv parsing never evaluates shell substitutions and rejects ambiguous input", () => {
  assert.equal(
    parseLiteralEnv(
      "A='literal$not-expanded'\nB=example # comment\nC=\"literal value\"\n",
    ).A,
    "literal$not-expanded",
  );
  for (const text of [
    "A=$(touch /tmp/nope)",
    "A=one\nA=two",
    "A=hello world",
    'A="$EXPANSION"',
    "A='one\ntwo'",
    "A=one;anything",
    "A=secret#suffix",
    "A= command",
  ])
    assert.throws(() => parseLiteralEnv(text));
});

test("environment file must be private and regular", (t) => {
  const file = resolve(temporary(t), ".env");
  writeFileSync(file, "SECRET='synthetic-secret'", { mode: 0o600 });
  assert.equal(readEnvironment(file).SECRET, "synthetic-secret");
  chmodSync(file, 0o644);
  assert.throws(() => readEnvironment(file));
});

test("valid production flags pass structural checks while external evidence remains explicit", () => {
  assert.deepEqual(errors(checkConfiguration(env)), []);
  assert.ok(
    checkConfiguration(env).some(
      (entry) => entry.code === "external_acceptance",
    ),
  );
  assert.ok(
    checkConfiguration(env).some(
      (entry) => entry.code === "wrapping_key_retention",
    ),
  );
  const bad = checkConfiguration({
    ...env,
    LOAN_STAFF_APPLICATION_ORIGIN: "http://localhost:3000",
    LOAN_WHATSAPP_CLOUD_ALLOW_LIVE: "yes",
    LOAN_DOCUMENT_EXTRACTION_ENABLED: "false",
    DURBASH_APP_PASSWORD: "private-value-with-@",
  });
  assert.ok(errors(bad).length >= 4);
  assert.equal(JSON.stringify(bad).includes("private-value-with-@"), false);
});

test("production rejects retired Whap and requires Cloud for responses", () => {
  assert.deepEqual(
    errors(checkConfiguration({ ...env, LOAN_SIMULATOR_ENABLED: "false" })),
    [],
  );
  assert.ok(
    errors(checkConfiguration({ ...env, LOAN_SIMULATOR_ENABLED: "true" })).some(
      (entry) => entry.code === "simulator_retired",
    ),
  );
  assert.ok(
    errors(
      checkConfiguration({
        ...env,
        LOAN_SIMULATOR_ENABLED: "false",
        LOAN_WHATSAPP_CLOUD_ENABLED: "false",
      }),
    ).some((entry) => entry.code === "response_configuration"),
  );
  assert.ok(
    errors(checkConfiguration({ ...env, LOAN_WHATSAPP_ENABLED: "true" })).some(
      (entry) => entry.code === "legacy_whap_configuration",
    ),
  );
});

test("both production proxies block retired Whap without exposing development endpoints", () => {
  for (const name of ["mailcow-app.conf", "web.conf"]) {
    const configuration = readFileSync(
      fileURLToPath(new URL(`./${name}`, import.meta.url)),
      "utf8",
    );
    for (const route of [
      "= /whap",
      "^~ /whap/",
      "= /api/v1/loan-whap",
      "^~ /api/v1/loan-whap/",
    ]) {
      assert.ok(
        configuration.includes(`location ${route} {`),
        `${name}: ${route}`,
      );
      const body = configuration.split(`location ${route} {`)[1].split("}")[0];
      assert.match(body, /return 404;/u);
      assert.doesNotMatch(body, /proxy_pass/u);
    }
    assert.doesNotMatch(
      configuration,
      /location[^\n]*(?:\/mock|\/internal\/business-documents)/u,
    );
  }
  const compose = readFileSync(
    fileURLToPath(new URL("./compose.yaml", import.meta.url)),
    "utf8",
  );
  assert.ok(compose.includes('LOAN_SIMULATOR_ENABLED: "false"'));
  assert.doesNotMatch(compose, /LOAN_WHATSAPP_ENABLED:/u);
});

test("both production proxies forward only bounded messaging recovery routes", () => {
  const route = "location ~ ^/api/v1/loan-messaging/(health|failures|retry)$ {";
  for (const name of ["mailcow-app.conf", "web.conf"]) {
    const configuration = readFileSync(
      fileURLToPath(new URL(`./${name}`, import.meta.url)),
      "utf8",
    );
    assert.ok(configuration.includes(route), `${name}: messaging routes`);
    const body = configuration.split(route)[1].split("\n  }")[0];
    assert.match(body, /limit_except GET POST \{ deny all; \}/u);
    assert.match(body, /client_max_body_size 4k;/u);
    assert.match(body, /proxy_read_timeout (?:25|30)s;/u);
    assert.match(body, /proxy_connect_timeout 5s;/u);
    assert.match(body, /proxy_pass /u);
    assert.doesNotMatch(configuration, /loan-messaging\(\/\|\$\)/u);
  }
});

test("both production proxies forward private messaging metrics through an exact GET-only route", () => {
  const route = "location = /api/v1/loan-messaging/metrics {";
  for (const name of ["mailcow-app.conf", "web.conf"]) {
    const configuration = readFileSync(
      fileURLToPath(new URL(`./${name}`, import.meta.url)),
      "utf8",
    );
    assert.equal(
      configuration.split(route).length,
      2,
      `${name}: exact metrics route`,
    );
    const body = configuration.split(route)[1].split("\n  }")[0];
    assert.match(body, /access_log off;/u);
    assert.match(body, /limit_except GET \{ deny all; \}/u);
    assert.match(body, /proxy_read_timeout (?:25|30)s;/u);
    assert.match(body, /proxy_connect_timeout 5s;/u);
    assert.match(body, /proxy_pass /u);
    if (name === "web.conf") {
      assert.match(body, /proxy_pass http:\/\/api:3000;/u);
      assert.match(body, /proxy_set_header X-Forwarded-Proto https;/u);
      assert.match(body, /proxy_hide_header Cache-Control;/u);
      assert.match(configuration, /add_header Cache-Control no-store always;/u);
    } else {
      assert.match(
        body,
        /limit_req zone=durbash_loan_requests burst=40 nodelay;/u,
      );
      assert.match(body, /limit_req_status 429;/u);
      assert.match(
        body,
        /include \/etc\/nginx\/conf\.d\/durbash-proxy-headers\.inc;/u,
      );
    }
  }
});

test("production proxies expose minimal health and Owner diagnostics while blocking internal scrapes", () => {
  for (const name of ["mailcow-app.conf", "web.conf"]) {
    const configuration = readFileSync(
      fileURLToPath(new URL(`./${name}`, import.meta.url)),
      "utf8",
    );
    const health = configuration
      .split("location = /health/public {")[1]
      ?.split("\n  }")[0];
    assert.ok(health, `${name}: exact public health route`);
    assert.match(health, /limit_except GET \{ deny all; \}/u);
    assert.match(health, /proxy_pass /u);
    assert.match(health, /proxy_connect_timeout 3s;/u);
    assert.match(configuration, /location \^~ \/internal\/ \{ return 404; \}/u);
    const diagnostics = configuration
      .split(
        "location ~ ^/api/v1/loan-observability/(activity(/[0-9]+)?|summary)$ {",
      )[1]
      ?.split("\n  }")[0];
    assert.ok(diagnostics, `${name}: bounded diagnostics routes`);
    assert.match(diagnostics, /access_log off;/u);
    assert.match(diagnostics, /limit_except GET \{ deny all; \}/u);
    assert.match(diagnostics, /proxy_pass /u);
    assert.doesNotMatch(
      diagnostics,
      /proxy_set_header (?:Cookie|Authorization) "";/u,
    );
  }
});

test("deployment schema matches the current messaging worker runtime", () => {
  const runtime = readFileSync(
    fileURLToPath(
      new URL(
        "../../apps/kernel/src/composition/schema-version.ts",
        import.meta.url,
      ),
    ),
    "utf8",
  );
  assert.equal(REQUIRED_SCHEMA, 67);
  assert.match(
    runtime,
    new RegExp(`KERNEL_MIGRATION_VERSION = ${REQUIRED_SCHEMA};`, "u"),
  );
});

test("disabled optional integrations permit setup but explicit launch gate requires flags and hooks", (t) => {
  const setup = {
    ...env,
    LOAN_STAFF_ENABLED: "false",
    LOAN_RESPONSE_ENABLED: "false",
    ALLOW_LIVE_LLM: "false",
    LOAN_WHATSAPP_CLOUD_ENABLED: "false",
    LOAN_WHATSAPP_CLOUD_ALLOW_LIVE: "false",
    LOAN_DOCUMENT_EXTRACTION_ENABLED: "false",
    LOAN_DOCUMENT_OCR_PROVIDER: "disabled",
  };
  assert.equal(errors(checkConfiguration(setup)).length, 0);
  assert.ok(errors(checkConfiguration(setup, true)).length >= 8);
  const directory = temporary(t),
    hook = resolve(directory, "fake-hook");
  writeFileSync(hook, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  assert.equal(
    errors(
      checkConfiguration(
        {
          ...env,
          DURBASH_BACKUP_AGE_RECIPIENT: "age1" + "a".repeat(58),
          DURBASH_BACKUP_OFFSITE_HOOK: hook,
          DURBASH_MONITOR_ALERT_HOOK: hook,
        },
        true,
      ),
    ).length,
    0,
  );
  chmodSync(hook, 0o777);
  assert.ok(
    errors(
      checkConfiguration(
        {
          ...env,
          DURBASH_BACKUP_AGE_RECIPIENT: "age1" + "a".repeat(58),
          DURBASH_BACKUP_OFFSITE_HOOK: hook,
          DURBASH_MONITOR_ALERT_HOOK: hook,
        },
        true,
      ),
    ).length >= 2,
  );
});

test("provider-managed backups skip only application backup prerequisites while live activation remains strict", (t) => {
  const hook = resolve(temporary(t), "fake-alert-hook");
  writeFileSync(hook, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const provider = {
    ...env,
    DURBASH_BACKUP_MODE: "provider_managed",
    DURBASH_MONITOR_ALERT_HOOK: hook,
  };
  for (const requireLive of [false, true]) {
    const issues = checkConfiguration(provider, requireLive);
    assert.deepEqual(errors(issues), []);
    assert.ok(
      issues.some(
        (entry) =>
          entry.code === "backup_provider_managed" &&
          entry.level === "warning" &&
          entry.message.includes("unverified"),
      ),
    );
    assert.equal(
      issues.some((entry) => /AGE_RECIPIENT|OFFSITE_HOOK/u.test(entry.code)),
      false,
    );
  }
  const missingAlert = checkConfiguration(
    { ...provider, DURBASH_MONITOR_ALERT_HOOK: "" },
    true,
  );
  assert.ok(
    errors(missingAlert).some(
      (entry) => entry.code === "launch_DURBASH_MONITOR_ALERT_HOOK",
    ),
  );
  const deferredMeta = {
    ...provider,
    LOAN_RESPONSE_ENABLED: "false",
    LOAN_WHATSAPP_CLOUD_ENABLED: "false",
    LOAN_WHATSAPP_CLOUD_ALLOW_LIVE: "false",
  };
  assert.deepEqual(errors(checkConfiguration(deferredMeta)), []);
  for (const key of [
    "LOAN_RESPONSE_ENABLED",
    "LOAN_WHATSAPP_CLOUD_ENABLED",
    "LOAN_WHATSAPP_CLOUD_ALLOW_LIVE",
  ])
    assert.ok(
      errors(checkConfiguration(deferredMeta, true)).some(
        (entry) => entry.code === `launch_${key}`,
      ),
    );
  assert.ok(
    errors(
      checkConfiguration(
        { ...provider, LOAN_AI_PROVIDER_ENCRYPTION_KEY: "" },
        true,
      ),
    ).some((entry) => entry.code === "LOAN_AI_PROVIDER_ENCRYPTION_KEY"),
  );
});

test("backup policy defaults to application and rejects unsupported modes", () => {
  assert.equal(monitorSettings({}).backupMode, "application");
  assert.deepEqual(
    monitorSettings({}),
    monitorSettings({ DURBASH_BACKUP_MODE: "application" }),
  );
  assert.deepEqual(
    checkConfiguration(env, true),
    checkConfiguration({ ...env, DURBASH_BACKUP_MODE: "application" }, true),
  );
  for (const code of [
    "launch_backup_recipient",
    "launch_DURBASH_BACKUP_OFFSITE_HOOK",
  ])
    assert.ok(
      errors(checkConfiguration(env, true)).some(
        (entry) => entry.code === code,
      ),
    );
  for (const mode of ["", "provider", "Provider_Managed", "off"])
    assert.ok(
      errors(checkConfiguration({ ...env, DURBASH_BACKUP_MODE: mode })).some(
        (entry) => entry.code === "backup_mode",
      ),
    );
  assert.throws(() => monitorSettings({ DURBASH_BACKUP_MODE: "provider" }));
  const { report, settings } = runMonitor(
    { stackDir: "/unused", envFile: "/unused" },
    {
      readEnvironment: () => ({ ...env, DURBASH_BACKUP_MODE: "provider" }),
      run: () =>
        assert.fail("Invalid mode must stop before operational commands"),
    },
  );
  assert.equal(report.ok, false);
  assert.equal(settings, undefined);
  assert.equal(report.issues[0].code, "monitor_configuration");
});

test("wrapping keys and automation identities reject malformed or reused values", () => {
  assert.equal(validWrappingKey(Buffer.alloc(32, 7).toString("base64")), true);
  assert.equal(validWrappingKey(Buffer.alloc(31).toString("base64")), false);
  assert.equal(
    validWrappingKey(`${env.LOAN_AI_PROVIDER_ENCRYPTION_KEY}\n`),
    false,
  );
  assert.ok(
    errors(
      checkConfiguration({
        ...env,
        LOAN_AUTOMATION_PRINCIPAL_ID: env.DURBASH_PRINCIPAL_ID,
      }),
    ).some((entry) => entry.code === "separate_identities"),
  );
  assert.throws(() =>
    preflightSql({
      ...env,
      DURBASH_WORKSPACE_ID: "'; DELETE FROM loan.contacts; --",
    }),
  );
});

test("private mount checks require container UID 1000 ownership and owner-only rwx", () => {
  const metadata = {
    isDirectory: () => true,
    isSymbolicLink: () => false,
    uid: 1000,
    mode: 0o40700,
  };
  assert.equal(checkPrivateDirectory(metadata), true);
  for (const override of [
    { uid: 0 },
    { mode: 0o40755 },
    { mode: 0o40500 },
    { isSymbolicLink: () => true },
  ])
    assert.equal(checkPrivateDirectory({ ...metadata, ...override }), false);
});

test("offline preflight reports missing configuration without calling Docker or disclosing values", (t) => {
  let called = false;
  const directory = temporary(t);
  const report = runPreflight(
    {
      stackDir: directory,
      sourceDir: directory,
      envFile: resolve(directory, ".env"),
      offline: true,
    },
    {
      readEnvironment: () => ({
        ...env,
        LOAN_AI_PROVIDER_ENCRYPTION_KEY: "synthetic-private-value",
      }),
      databaseJson: () => {
        called = true;
        throw new Error();
      },
    },
  );
  assert.equal(called, false);
  assert.equal(report.ok, false);
  assert.equal(
    JSON.stringify(report).includes("synthetic-private-value"),
    false,
  );
  const missing = runPreflight({
    stackDir: directory,
    sourceDir: directory,
    envFile: resolve(directory, "missing"),
    offline: true,
  });
  assert.ok(missing.issues.some((entry) => entry.code === "environment_file"));
  assert.ok(
    missing.issues.some((entry) => entry.code === "DURBASH_APP_PASSWORD"),
  );
  assert.equal(
    cliOptions(["--offline", "--require-live"], directory, true).requireLive,
    true,
  );
});

test("release check detects missing migration chain even if final schema file exists", (t) => {
  const directory = temporary(t);
  mkdirSync(resolve(directory, "apps/kernel/src/composition"), {
    recursive: true,
  });
  mkdirSync(resolve(directory, "database/migrations"), { recursive: true });
  writeFileSync(
    resolve(directory, "apps/kernel/src/composition/schema-version.ts"),
    `export const KERNEL_MIGRATION_VERSION = ${REQUIRED_SCHEMA};`,
  );
  writeFileSync(
    resolve(directory, `database/migrations/00${REQUIRED_SCHEMA}_example.sql`),
    "SELECT 1;",
  );
  assert.ok(
    checkRelease({ stackDir: directory, sourceDir: directory }).some(
      (entry) => entry.code === "release_schema",
    ),
  );
});

test("database execution uses read-only transaction, bounded statements and no password arguments", () => {
  let captured;
  const result = databaseJson(
    { stackDir: "/test", envFile: "/test/.env" },
    env,
    "SELECT json_build_object('count',0);",
    (command, args, input) => {
      captured = { command, args, input };
      return '{"count":0}\n';
    },
  );
  assert.deepEqual(result, { count: 0 });
  assert.match(captured.input, /^BEGIN READ ONLY;/u);
  assert.match(captured.input, /statement_timeout/u);
  assert.equal(captured.args.includes(env.POSTGRES_PASSWORD), false);
  assert.equal(captured.input.includes(env.POSTGRES_PASSWORD), false);
});

test("monitoring queries are scoped aggregates with no customer columns or mutation", () => {
  const query = monitoringSql(env.DURBASH_WORKSPACE_ID, 24);
  assert.doesNotMatch(
    query,
    /\b(INSERT|UPDATE|DELETE|SELECT \*|recipient|reply_text|message|payload|contact_id)\b/iu,
  );
  assert.match(query, /available_at <= clock_timestamp\(\)/u);
  assert.match(query, /clock_timestamp\(\)-min\(received_at\)/u);
  assert.match(query, /loan.followup_sequences/u);
  assert.match(query, /loan.outbound_launch_jobs/u);
  assert.match(query, /loan.simulator_inbox/u);
  assert.match(query, /'inboxDeadLetter'.*state='DEAD_LETTER'/u);
  assert.match(query, /'inboxUnknown'.*state='UNKNOWN'/u);
  assert.throws(() => monitoringSql("injection", 24));
  assert.throws(() => monitoringSql(env.DURBASH_WORKSPACE_ID, "24; SELECT"));
  assert.throws(() =>
    safeMetrics({ ...zeroMetrics(), outgoingUnknown: "private-message" }),
  );
  assert.equal(
    "unexpected" in safeMetrics({ ...zeroMetrics(), unexpected: "secret" }),
    false,
  );
});

test("monitor detects old due work, unknown delivery and recent failures while empty queues pass", () => {
  const settings = monitorSettings({});
  assert.deepEqual(evaluateMetrics(zeroMetrics(), settings), []);
  const issues = evaluateMetrics(
    {
      ...zeroMetrics(),
      inboxOldestSeconds: 301,
      extractionOldestSeconds: 601,
      outgoingUnknown: 1,
      deliveryFailed: 1,
    },
    settings,
  );
  assert.equal(issues.length, 4);
  assert.ok(issues.some((entry) => entry.code === "unknown_delivery"));
  assert.throws(() =>
    monitorSettings({ DURBASH_MONITOR_MIN_FREE_PERCENT: "0" }),
  );
});

test("monitor alerts on every terminal inbox barrier without relying on pending or outgoing work", () => {
  for (const key of ["inboxDeadLetter", "inboxUnknown"]) {
    const metrics = { ...zeroMetrics(), [key]: 1 };
    assert.deepEqual(
      evaluateMetrics(metrics, monitorSettings({})).map((entry) => entry.code),
      [key],
    );
  }
});

test("monitor detects stalled and failed hosted simulator work independently of Cloud", () => {
  const issues = evaluateMetrics(
    {
      ...zeroMetrics(),
      simulatorPending: 1,
      simulatorOldestSeconds: 301,
      simulatorRetrying: 1,
      simulatorFailed: 1,
    },
    monitorSettings({}),
  );
  assert.deepEqual(
    issues.map((entry) => entry.code),
    ["simulatorOldestSeconds", "simulatorRetrying", "simulatorFailed"],
  );
  assert.equal(
    issues.every((entry) => entry.level === "error"),
    true,
  );
});

test("only complete v2 encrypted backup bundles count; partial and future markers do not", (t) => {
  const directory = temporary(t),
    now = Date.parse("2026-09-27T12:00:00Z");
  const backup = resolve(directory, `${env.POSTGRES_DB}_v2_test`);
  mkdirSync(backup);
  const marker = {
    formatVersion: 2,
    database: env.POSTGRES_DB,
    completedAt: "2026-09-27T10:00:00Z",
    offsiteConfigured: false,
  };
  writeFileSync(resolve(backup, "COMPLETED.json"), JSON.stringify(marker));
  assert.equal(completedBackup(directory, env.POSTGRES_DB, now), undefined);
  for (const file of ["backup.tar.age", "config.env.age", "SHA256SUMS"])
    writeFileSync(resolve(backup, file), "synthetic-test-bytes");
  assert.deepEqual(completedBackup(directory, env.POSTGRES_DB, now), {
    completedAt: now - 7200_000,
    ageHours: 2,
    offsiteConfigured: false,
    offsiteConfirmed: false,
  });
  writeFileSync(
    resolve(backup, "COMPLETED.json"),
    JSON.stringify({ ...marker, offsiteConfigured: true }),
  );
  assert.equal(
    completedBackup(directory, env.POSTGRES_DB, now).offsiteConfirmed,
    false,
  );
  writeFileSync(
    resolve(backup, "OFFSITE_CONFIRMED.json"),
    JSON.stringify({ confirmedAt: "2026-09-27T09:00:00Z" }),
  );
  assert.equal(
    completedBackup(directory, env.POSTGRES_DB, now).offsiteConfirmed,
    false,
  );
  writeFileSync(
    resolve(backup, "OFFSITE_CONFIRMED.json"),
    JSON.stringify({ confirmedAt: "2026-09-27T10:01:00Z" }),
  );
  assert.equal(
    completedBackup(directory, env.POSTGRES_DB, now).offsiteConfirmed,
    true,
  );
  writeFileSync(
    resolve(backup, "COMPLETED.json"),
    JSON.stringify({ ...marker, completedAt: "2027-01-01T00:00:00Z" }),
  );
  assert.equal(completedBackup(directory, env.POSTGRES_DB, now), undefined);
});

test("Compose health requires all services to be running and healthy", () => {
  assert.deepEqual(checkServices(services), []);
  assert.equal(checkServices("[]").length, 6);
  assert.equal(
    checkServices(services.replace('"healthy"', '"unhealthy"')).length,
    1,
  );
  assert.deepEqual(
    checkServices(
      JSON.parse(services)
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    ),
    [],
  );
});

test("Compose health detects stopped and missing message and document workers", () => {
  for (const name of ["messaging-worker", "document-worker"]) {
    const stopped = JSON.parse(services).map((entry) =>
      entry.Service === name ? { ...entry, State: "exited" } : entry,
    );
    assert.deepEqual(
      checkServices(JSON.stringify(stopped)).map((entry) => entry.code),
      [`service_${name}`],
    );
    const missing = JSON.parse(services).filter(
      (entry) => entry.Service !== name,
    );
    assert.deepEqual(
      checkServices(JSON.stringify(missing)).map((entry) => entry.code),
      [`service_${name}`],
    );
  }
});

test("monitor reports disk, backup and command failure safely with fake dependencies", (t) => {
  const directory = temporary(t);
  const dependencies = {
    now: Date.parse("2026-09-27T12:00:00Z"),
    readEnvironment: () => ({
      ...env,
      DURBASH_BACKUP_DIR: directory,
      DURBASH_MONITOR_STATE_DIR: directory,
    }),
    run: () => services,
    statfs: () => ({ bavail: 100_000_000, bsize: 4096, blocks: 200_000_000 }),
    completedBackup: () => ({ ageHours: 2, offsiteConfigured: false }),
    databaseJson: () => zeroMetrics(),
  };
  const { report } = runMonitor(
    { stackDir: directory, envFile: "/unused" },
    dependencies,
  );
  assert.equal(report.ok, true);
  assert.ok(report.issues.some((entry) => entry.code === "backup_offsite"));
  assert.ok(
    report.issues.some((entry) => entry.code === "alert_hook_unconfigured"),
  );
  const offsiteFailed = runMonitor(
    { stackDir: directory, envFile: "/unused" },
    {
      ...dependencies,
      completedBackup: () => ({
        ageHours: 1,
        offsiteConfigured: true,
        offsiteConfirmed: false,
      }),
    },
  ).report;
  assert.equal(offsiteFailed.ok, false);
  assert.ok(
    offsiteFailed.issues.some(
      (entry) => entry.code === "backup_offsite" && entry.level === "error",
    ),
  );
  const failed = runMonitor(
    { stackDir: directory, envFile: "/unused" },
    {
      ...dependencies,
      statfs: () => ({ bavail: 1, bsize: 1, blocks: 10 }),
      completedBackup: () => ({ ageHours: 40, offsiteConfigured: true }),
      run: () => {
        throw new Error("private-command-error");
      },
      databaseJson: () => {
        throw new Error("private-database-error");
      },
    },
  ).report;
  assert.equal(failed.ok, false);
  assert.equal(JSON.stringify(failed).includes("private-"), false);
  assert.ok(failed.issues.some((entry) => entry.code === "backup_stale"));
});

test("provider mode skips local backup checks and keeps disk, service, queue and alert failures actionable", (t) => {
  const directory = temporary(t),
    hook = resolve(directory, "fake-alert-hook"),
    paths = [];
  writeFileSync(hook, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const dependencies = {
    now: Date.parse("2026-09-27T12:00:00Z"),
    readEnvironment: () => ({
      ...env,
      DURBASH_BACKUP_MODE: "provider_managed",
      DURBASH_BACKUP_DIR: "unused-relative-path",
      DURBASH_MONITOR_MAX_BACKUP_AGE_HOURS: "unused-threshold",
      DURBASH_MONITOR_STATE_DIR: resolve(directory, "state"),
      DURBASH_MONITOR_ALERT_HOOK: hook,
    }),
    run: () => services,
    statfs: (path) => {
      paths.push(path);
      return { bavail: 100_000_000, bsize: 4096, blocks: 200_000_000 };
    },
    completedBackup: () =>
      assert.fail("Provider mode must not inspect local backup artifacts"),
    databaseJson: () => zeroMetrics(),
  };
  const options = { stackDir: directory, envFile: "/unused" };
  const { report, settings } = runMonitor(options, dependencies);
  assert.equal(report.ok, true);
  assert.equal(report.backupMode, "provider_managed");
  assert.deepEqual(paths, [directory]);
  assert.equal("backupAgeHours" in report.metrics, false);
  assert.equal("backupFreeBytes" in report.metrics, false);
  assert.deepEqual(
    report.issues.map((entry) => entry.code),
    ["backup_provider_managed"],
  );
  assert.match(report.issues[0].message, /externally managed.*unverified/u);
  assert.equal(report.issues[0].level, "warning");
  const failed = runMonitor(options, {
    ...dependencies,
    run: () => services.replace('"healthy"', '"unhealthy"'),
    statfs: () => ({ bavail: 1, bsize: 1, blocks: 10 }),
    databaseJson: () => ({
      ...zeroMetrics(),
      inboxOldestSeconds: 301,
      outgoingUnknown: 1,
    }),
  }).report;
  assert.equal(failed.ok, false);
  for (const code of [
    "stack_disk",
    "service_postgres",
    "inboxOldestSeconds",
    "unknown_delivery",
  ])
    assert.ok(errors(failed.issues).some((entry) => entry.code === code));
  const alerts = [];
  const notify = (_command, _args, input) => alerts.push(JSON.parse(input));
  notifyOnChange(report, settings, notify);
  notifyOnChange(failed, settings, notify);
  notifyOnChange(failed, settings, notify);
  assert.equal(alerts.length, 2);
  assert.equal(alerts[1].ok, false);
  assert.ok(alerts[1].issues.some((entry) => entry.code === "stack_disk"));
  for (const overrides of [
    { DURBASH_MONITOR_MIN_FREE_BYTES: "0" },
    { DURBASH_MONITOR_MAX_QUEUE_AGE_SECONDS: "0" },
    { DURBASH_MONITOR_STATE_DIR: "relative" },
    { DURBASH_MONITOR_ALERT_HOOK: "relative" },
  ])
    assert.equal(
      runMonitor(options, {
        ...dependencies,
        readEnvironment: () => ({
          ...dependencies.readEnvironment(),
          ...overrides,
        }),
      }).report.issues[0].code,
      "monitor_configuration",
    );
});

test("alert hook receives aggregates once per changed condition and recovery; failed calls retry", (t) => {
  const directory = temporary(t),
    hook = resolve(directory, "fake-hook"),
    stateDir = resolve(directory, "state");
  writeFileSync(hook, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const settings = { stateDir, alertHook: hook },
    calls = [];
  const run = (command, args, input) =>
    calls.push({ command, args, report: JSON.parse(input) });
  const failed = {
    ok: false,
    metrics: { outgoingUnknown: 1 },
    issues: [
      {
        code: "unknown_delivery",
        level: "error",
        message: "Needs reconciliation.",
      },
    ],
  };
  notifyOnChange(failed, settings, run);
  notifyOnChange({ ...failed, metrics: { outgoingUnknown: 2 } }, settings, run);
  assert.equal(calls.length, 1);
  const recovered = { ok: true, metrics: {}, issues: [] };
  notifyOnChange(recovered, settings, run);
  assert.equal(calls.length, 2);
  assert.throws(() =>
    notifyOnChange(failed, settings, () => {
      throw new Error("fake hook failure");
    }),
  );
  notifyOnChange(failed, settings, run);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].args, []);
  assert.equal(
    readFileSync(resolve(stateDir, "state.json"), "utf8").includes(
      "Needs reconciliation",
    ),
    false,
  );
});

test("monitor timer and service use bounded local execution without a notification destination", () => {
  const service = readFileSync(
    fileURLToPath(new URL("./durbash-loan-monitor.service", import.meta.url)),
    "utf8",
  );
  const timer = readFileSync(
    fileURLToPath(new URL("./durbash-loan-monitor.timer", import.meta.url)),
    "utf8",
  );
  assert.match(service, /TimeoutStartSec=90/u);
  assert.match(service, /UMask=0077/u);
  assert.match(timer, /OnUnitActiveSec=5m/u);
  assert.doesNotMatch(service, /https?:\/\//u);
});

test("operational command runner strips ambient credentials and suppresses failing command output", () => {
  process.env.DURBASH_TEST_SECRET_SENTINEL = "synthetic-must-not-reach-hook";
  try {
    assert.equal(
      safeRun(process.execPath, [
        "-e",
        "process.stdout.write(String(process.env.DURBASH_TEST_SECRET_SENTINEL===undefined))",
      ]),
      "true",
    );
    assert.throws(
      () =>
        safeRun(process.execPath, [
          "-e",
          "process.stderr.write('synthetic-private-error');process.exit(1)",
        ]),
      (error) => error.message === "Operational command failed",
    );
  } finally {
    delete process.env.DURBASH_TEST_SECRET_SENTINEL;
  }
});
