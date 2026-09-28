#!/usr/bin/env node
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  REQUIRED_SCHEMA,
  uuid,
  issue,
  readEnvironment,
  cliOptions,
  databaseJson,
  printReport,
  safeRun,
  composeArgs,
} from "./operations.mjs";

const productionOrigin = "https://app.durbash.com";
const booleanKeys = [
  "LOAN_STAFF_ENABLED",
  "ALLOW_LIVE_LLM",
  "LOAN_RESPONSE_ENABLED",
  "LOAN_SIMULATOR_ENABLED",
  "LOAN_DOCUMENT_EXTRACTION_ENABLED",
  "LOAN_WHATSAPP_CLOUD_ENABLED",
  "LOAN_WHATSAPP_CLOUD_ALLOW_LIVE",
];
const wrappingKeys = [
  "LOAN_AI_PROVIDER_ENCRYPTION_KEY",
  "LOAN_WHATSAPP_CLOUD_ENCRYPTION_KEY",
];
const requiredKeys = [
  "RELEASE_TAG",
  "POSTGRES_DB",
  "POSTGRES_USER",
  "POSTGRES_PASSWORD",
  "DURBASH_MIGRATOR_PASSWORD",
  "DURBASH_APP_PASSWORD",
  "DURBASH_WORKER_PASSWORD",
  "DURBASH_WORKSPACE_ID",
  "DURBASH_WORKSPACE_SLUG",
  "DURBASH_WORKSPACE_NAME",
  "DURBASH_PRINCIPAL_ID",
  "DURBASH_PRINCIPAL_NAME",
  "LOAN_KNOWLEDGE_WORKER_PRINCIPAL_ID",
  "LOAN_AUTOMATION_PRINCIPAL_ID",
];
const oidcUrls = [
  "LOAN_STAFF_OIDC_ISSUER",
  "LOAN_STAFF_OIDC_AUTHORIZATION_ENDPOINT",
  "LOAN_STAFF_OIDC_TOKEN_ENDPOINT",
  "LOAN_STAFF_OIDC_JWKS_URL",
];
const validHttps = (value) => {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    );
  } catch {
    return false;
  }
};
export const validWrappingKey = (value) =>
  typeof value === "string" &&
  Buffer.from(value, "base64").length === 32 &&
  Buffer.from(value, "base64").toString("base64") === value;

export function checkConfiguration(env, requireLive = false) {
  const issues = [];
  const backupMode = env.DURBASH_BACKUP_MODE ?? "application";
  if (!["application", "provider_managed"].includes(backupMode))
    issues.push(
      issue(
        "backup_mode",
        "DURBASH_BACKUP_MODE must be application or provider_managed.",
      ),
    );
  if (backupMode === "provider_managed")
    issues.push(
      issue(
        "backup_provider_managed",
        "Backups are externally managed by the hosting provider; schedule, coverage, retention and recovery remain unverified by preflight.",
        "warning",
      ),
    );
  const missing = (key) => {
    if (!env[key]?.trim()) issues.push(issue(key, `${key} is required.`));
  };
  requiredKeys.forEach(missing);
  for (const key of booleanKeys)
    if (env[key] !== undefined && !["true", "false"].includes(env[key]))
      issues.push(issue(key, `${key} must be true or false.`));
  if (env.LOAN_STAFF_ENABLED !== "true")
    issues.push(
      issue(
        "staff_required",
        "LOAN_STAFF_ENABLED must be true for the production staff launch.",
        requireLive ? "error" : "warning",
      ),
    );
  if (env.LOAN_STAFF_ENABLED === "true" || requireLive) {
    if (env.LOAN_STAFF_APPLICATION_ORIGIN !== productionOrigin)
      issues.push(
        issue(
          "production_origin",
          "LOAN_STAFF_APPLICATION_ORIGIN must match the production HTTPS origin.",
        ),
      );
    for (const key of oidcUrls)
      if (!validHttps(env[key]))
        issues.push(issue(key, `${key} requires a trusted HTTPS endpoint.`));
    for (const key of [
      "LOAN_STAFF_BOOTSTRAP_OWNER_EMAIL",
      "LOAN_STAFF_OIDC_CLIENT_ID",
      "LOAN_STAFF_OIDC_CLIENT_SECRET",
    ])
      missing(key);
    if (
      env.LOAN_STAFF_BOOTSTRAP_OWNER_EMAIL &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(env.LOAN_STAFF_BOOTSTRAP_OWNER_EMAIL)
    )
      issues.push(
        issue(
          "owner_email",
          "LOAN_STAFF_BOOTSTRAP_OWNER_EMAIL must be an email address.",
        ),
      );
    if (
      env.LOAN_STAFF_SESSION_SECONDS &&
      (!/^\d+$/u.test(env.LOAN_STAFF_SESSION_SECONDS) ||
        Number(env.LOAN_STAFF_SESSION_SECONDS) < 300 ||
        Number(env.LOAN_STAFF_SESSION_SECONDS) > 43200)
    )
      issues.push(
        issue(
          "session_duration",
          "LOAN_STAFF_SESSION_SECONDS must be 300–43200.",
        ),
      );
  }
  for (const key of ["POSTGRES_DB", "POSTGRES_USER"])
    if (env[key] && !/^[a-z][a-z0-9_]{2,62}$/u.test(env[key]))
      issues.push(issue(key, `${key} must be a lowercase SQL identifier.`));
  for (const key of [
    "POSTGRES_PASSWORD",
    "DURBASH_MIGRATOR_PASSWORD",
    "DURBASH_APP_PASSWORD",
    "DURBASH_WORKER_PASSWORD",
  ])
    if (env[key] && !/^[a-f0-9]{64}$/iu.test(env[key]))
      issues.push(
        issue(
          key,
          `${key} must use 64 hexadecimal characters, safe for the deployment database URLs.`,
        ),
      );
  const identities = [
    "DURBASH_WORKSPACE_ID",
    "DURBASH_PRINCIPAL_ID",
    "LOAN_KNOWLEDGE_WORKER_PRINCIPAL_ID",
    "LOAN_AUTOMATION_PRINCIPAL_ID",
  ];
  for (const key of identities)
    if (env[key] && (!uuid.test(env[key]) || env[key].startsWith("00000000-")))
      issues.push(issue(key, `${key} requires a non-demo UUID.`));
  if (
    new Set(identities.map((key) => env[key]).filter(Boolean)).size !==
    identities.filter((key) => env[key]).length
  )
    issues.push(
      issue(
        "separate_identities",
        "Workspace, owner and SERVICE identities must be distinct.",
      ),
    );
  for (const key of wrappingKeys)
    if (env[key] && !validWrappingKey(env[key]))
      issues.push(
        issue(key, `${key} must encode exactly 32 bytes in canonical base64.`),
      );
  if (
    (env.LOAN_STAFF_ENABLED === "true" || requireLive) &&
    !env.LOAN_AI_PROVIDER_ENCRYPTION_KEY
  )
    issues.push(
      issue(
        "LOAN_AI_PROVIDER_ENCRYPTION_KEY",
        "LOAN_AI_PROVIDER_ENCRYPTION_KEY is required for Owner-managed AI settings.",
      ),
    );
  issues.push(
    issue(
      "wrapping_key_retention",
      "Key shape does not prove continuity. Preserve the installed wrapping keys and keep an encrypted recovery copy.",
      "warning",
    ),
  );
  if (
    env.LOAN_RESPONSE_ENABLED === "true" &&
    (env.ALLOW_LIVE_LLM !== "true" ||
      (env.LOAN_RESPONSE_PROVIDER ?? "openai") !== "openai" ||
      (env.LOAN_WHATSAPP_CLOUD_ENABLED !== "true" &&
        env.LOAN_SIMULATOR_ENABLED !== "true"))
  )
    issues.push(
      issue(
        "response_configuration",
        "Enabled responses require live OpenAI permission and either the Cloud runtime or authenticated hosted simulator.",
      ),
    );
  if (
    env.LOAN_SIMULATOR_ENABLED === "true" &&
    (env.LOAN_STAFF_ENABLED !== "true" ||
      !env.LOAN_AUTOMATION_PRINCIPAL_ID ||
      env.LOAN_RESPONSE_ENABLED !== "true" ||
      env.ALLOW_LIVE_LLM !== "true" ||
      (env.LOAN_RESPONSE_PROVIDER ?? "openai") !== "openai" ||
      !validWrappingKey(env.LOAN_AI_PROVIDER_ENCRYPTION_KEY) ||
      (env.LOAN_DOCUMENT_STORAGE_DIR ?? "/data/loan-private") !==
        "/data/loan-private")
  )
    issues.push(
      issue(
        "simulator_configuration",
        "Hosted Whap requires staff sign-in, a dedicated automation identity, enabled managed OpenAI responses, live LLM permission and the private-file mount.",
      ),
    );
  if (env.LOAN_WHATSAPP_ENABLED === "true")
    issues.push(
      issue(
        "legacy_whap_configuration",
        "The loopback Whap adapter is development-only; use LOAN_SIMULATOR_ENABLED for authenticated hosted testing.",
      ),
    );
  if (env.LOAN_WHATSAPP_CLOUD_ENABLED === "true") {
    if (
      (env.LOAN_WHATSAPP_CLOUD_PUBLIC_WEBHOOK_BASE_URL ?? "").replace(
        /\/$/u,
        "",
      ) !== productionOrigin
    )
      issues.push(
        issue(
          "cloud_origin",
          "LOAN_WHATSAPP_CLOUD_PUBLIC_WEBHOOK_BASE_URL must match the production HTTPS origin.",
        ),
      );
    if (
      !validWrappingKey(
        env.LOAN_WHATSAPP_CLOUD_ENCRYPTION_KEY ||
          env.LOAN_AI_PROVIDER_ENCRYPTION_KEY,
      )
    )
      issues.push(
        issue(
          "cloud_wrapping_key",
          "Cloud transport requires a valid persistent wrapping key.",
        ),
      );
  }
  if (
    env.LOAN_WHATSAPP_CLOUD_ALLOW_LIVE === "true" &&
    env.LOAN_WHATSAPP_CLOUD_ENABLED !== "true"
  )
    issues.push(
      issue(
        "cloud_live",
        "Enable Cloud transport before permitting live Cloud calls.",
      ),
    );
  if (!/^v[0-9]{2}\.0$/u.test(env.LOAN_WHATSAPP_CLOUD_GRAPH_VERSION ?? "v23.0"))
    issues.push(
      issue(
        "graph_version",
        "LOAN_WHATSAPP_CLOUD_GRAPH_VERSION has an invalid version shape.",
      ),
    );
  const ocr = env.LOAN_DOCUMENT_OCR_PROVIDER ?? "disabled";
  if (
    !["disabled", "openai"].includes(ocr) ||
    (ocr === "openai" &&
      (env.LOAN_DOCUMENT_EXTRACTION_ENABLED !== "true" ||
        env.ALLOW_LIVE_LLM !== "true"))
  )
    issues.push(
      issue(
        "ocr_configuration",
        "OpenAI OCR requires extraction and live LLM permission; supported OCR providers are disabled and openai.",
      ),
    );
  for (const key of ["LOAN_RESPONSE_MODEL", "LOAN_DOCUMENT_OCR_MODEL"])
    if (
      env[key] &&
      !["gpt-4.1-2025-04-14", "gpt-4.1-mini-2025-04-14"].includes(env[key])
    )
      issues.push(issue(key, `${key} must use a supported pinned model.`));
  if (
    env.LOAN_DOCUMENT_STORAGE_DIR &&
    env.LOAN_DOCUMENT_STORAGE_DIR !== "/data/loan-private"
  )
    issues.push(
      issue(
        "private_mount_path",
        "LOAN_DOCUMENT_STORAGE_DIR must match the Compose private-file mount.",
      ),
    );
  for (const key of [
    "LOAN_RESPONSE_ENABLED",
    "LOAN_WHATSAPP_CLOUD_ENABLED",
    "LOAN_WHATSAPP_CLOUD_ALLOW_LIVE",
    "LOAN_DOCUMENT_EXTRACTION_ENABLED",
  ])
    if (env[key] !== "true")
      issues.push(
        issue(
          key,
          `${key} is disabled; that feature is not ready for the live pilot.`,
          "warning",
        ),
      );
  if (ocr === "disabled")
    issues.push(
      issue(
        "ocr_disabled",
        "Cloud OCR is disabled; readable document extraction does not require a paid OCR service.",
        "warning",
      ),
    );
  if (!requireLive) {
    for (const key of [
      ...(backupMode === "provider_managed"
        ? []
        : ["DURBASH_BACKUP_AGE_RECIPIENT", "DURBASH_BACKUP_OFFSITE_HOOK"]),
      "DURBASH_MONITOR_ALERT_HOOK",
    ])
      if (!env[key])
        issues.push(
          issue(
            `pending_${key}`,
            `${key} is not configured; launch recovery/notification setup remains pending.`,
            "warning",
          ),
        );
  }
  if (requireLive) {
    if (
      backupMode !== "provider_managed" &&
      !/^age1[0-9a-z]{20,200}$/u.test(env.DURBASH_BACKUP_AGE_RECIPIENT ?? "")
    )
      issues.push(
        issue(
          "launch_backup_recipient",
          "DURBASH_BACKUP_AGE_RECIPIENT requires the independent recovery public recipient.",
        ),
      );
    for (const key of [
      "LOAN_STAFF_ENABLED",
      "ALLOW_LIVE_LLM",
      "LOAN_RESPONSE_ENABLED",
      "LOAN_WHATSAPP_CLOUD_ENABLED",
      "LOAN_WHATSAPP_CLOUD_ALLOW_LIVE",
      "LOAN_DOCUMENT_EXTRACTION_ENABLED",
    ])
      if (env[key] !== "true")
        issues.push(
          issue(
            `launch_${key}`,
            `${key} must be true for the requested live launch gate.`,
          ),
        );
    if (ocr !== "openai")
      issues.push(
        issue(
          "launch_ocr",
          "LOAN_DOCUMENT_OCR_PROVIDER must be openai for the requested full OCR launch gate.",
        ),
      );
    for (const key of [
      ...(backupMode === "provider_managed"
        ? []
        : ["DURBASH_BACKUP_OFFSITE_HOOK"]),
      "DURBASH_MONITOR_ALERT_HOOK",
    ]) {
      try {
        const metadata = lstatSync(env[key] ?? "");
        if (
          !env[key]?.startsWith("/") ||
          !metadata.isFile() ||
          metadata.isSymbolicLink() ||
          metadata.uid !== process.getuid() ||
          !(metadata.mode & 0o111) ||
          (metadata.mode & 0o022) !== 0
        )
          throw new Error();
      } catch {
        issues.push(
          issue(
            `launch_${key}`,
            `${key} requires an installed absolute executable hook with no group/other write access.`,
          ),
        );
      }
    }
  }
  issues.push(
    issue(
      "external_acceptance",
      "Auth0 production callbacks, Meta account/templates/webhook delivery, Owner provider settings, exposed-key revocation, and restore/notification acceptance remain operator checks.",
      "warning",
    ),
  );
  return issues;
}

export function checkPrivateDirectory(metadata) {
  return (
    metadata.isDirectory() &&
    !metadata.isSymbolicLink() &&
    metadata.uid === 1000 &&
    (metadata.mode & 0o700) === 0o700 &&
    (metadata.mode & 0o077) === 0
  );
}

export function checkRelease(options) {
  const issues = [];
  for (const name of [
    "compose.yaml",
    "database-init.sh",
    "bootstrap-workspace.sql",
    "bootstrap-knowledge.sql",
    "bootstrap-automation.sql",
    "backup.sh",
    "backup.py",
    "backup-file-references.sql",
    "preflight.mjs",
    "monitor.mjs",
    "operations.mjs",
  ])
    try {
      if (!lstatSync(resolve(options.stackDir, name)).isFile())
        throw new Error();
    } catch {
      issues.push(issue("release_file", `Release file is missing: ${name}.`));
    }
  try {
    const schema = readFileSync(
      resolve(
        options.sourceDir,
        "apps/kernel/src/composition/schema-version.ts",
      ),
      "utf8",
    );
    const migrations = readdirSync(
      resolve(options.sourceDir, "database/migrations"),
    ).filter((name) => /^\d{4}_.*\.sql$/u.test(name));
    const versions = migrations.map((name) => Number(name.slice(0, 4)));
    if (
      !new RegExp(`KERNEL_MIGRATION_VERSION = ${REQUIRED_SCHEMA};`, "u").test(
        schema,
      ) ||
      Math.max(...versions) !== REQUIRED_SCHEMA ||
      !Array.from({ length: REQUIRED_SCHEMA }, (_, i) => i + 1).every(
        (version) => versions.includes(version),
      )
    )
      throw new Error();
  } catch {
    issues.push(
      issue(
        "release_schema",
        `Source snapshot must include the complete migration chain through schema ${REQUIRED_SCHEMA} and matching runtime.`,
      ),
    );
  }
  for (const name of [
    "pnpm-lock.yaml",
    "package.json",
    "deploy/contabo/Dockerfile",
    "deploy/contabo/web.conf",
  ])
    try {
      if (!lstatSync(resolve(options.sourceDir, name)).isFile())
        throw new Error();
    } catch {
      issues.push(issue("source_file", `Source file is missing: ${name}.`));
    }
  try {
    if (
      !checkPrivateDirectory(
        lstatSync(resolve(options.stackDir, "private-files")),
      )
    )
      throw new Error();
  } catch {
    issues.push(
      issue(
        "private_files",
        "private-files must be a real directory owned by container UID 1000 with mode 0700.",
      ),
    );
  }
  return issues;
}

export function preflightSql(env) {
  for (const key of [
    "DURBASH_WORKSPACE_ID",
    "LOAN_AUTOMATION_PRINCIPAL_ID",
    "LOAN_KNOWLEDGE_WORKER_PRINCIPAL_ID",
  ])
    if (!uuid.test(env[key] ?? "")) throw new Error("Invalid identity");
  return `SELECT json_build_object('schema', (SELECT max(version) FROM platform.schema_migrations),
    'automation', EXISTS(SELECT 1 FROM iam.workspace_memberships m JOIN iam.principals p USING(principal_id) WHERE m.workspace_id='${env.DURBASH_WORKSPACE_ID}'::uuid AND m.principal_id='${env.LOAN_AUTOMATION_PRINCIPAL_ID}'::uuid AND m.role='SERVICE' AND m.status='ACTIVE' AND p.principal_type='SERVICE' AND p.status='ACTIVE' AND m.permissions @> ARRAY['loan:read','loan:write','knowledge:read'] AND cardinality(m.permissions)=3),
    'worker', EXISTS(SELECT 1 FROM iam.workspace_memberships m JOIN iam.principals p USING(principal_id) WHERE m.workspace_id='${env.DURBASH_WORKSPACE_ID}'::uuid AND m.principal_id='${env.LOAN_KNOWLEDGE_WORKER_PRINCIPAL_ID}'::uuid AND m.role='SERVICE' AND m.status='ACTIVE' AND p.principal_type='SERVICE' AND p.status='ACTIVE' AND m.permissions=ARRAY['job:execute']));`;
}

export function runPreflight(options, dependencies = {}) {
  let env = {};
  const issues = [];
  try {
    env = (dependencies.readEnvironment ?? readEnvironment)(options.envFile);
  } catch {
    issues.push(
      issue(
        "environment_file",
        "Protected environment file is missing, unreadable, not mode 0600/0400, or contains unsupported assignments.",
      ),
    );
  }
  issues.push(
    ...checkConfiguration(env, options.requireLive),
    ...checkRelease(options),
  );
  if (
    env.DURBASH_BACKUP_MODE !== "provider_managed" &&
    env.DURBASH_BACKUP_PRIVATE_FILES_DIR &&
    resolve(env.DURBASH_BACKUP_PRIVATE_FILES_DIR) !==
      resolve(options.stackDir, "private-files")
  )
    issues.push(
      issue(
        "backup_private_path",
        "DURBASH_BACKUP_PRIVATE_FILES_DIR must refer to the Compose private-files directory.",
      ),
    );
  if (options.offline)
    issues.push(
      issue(
        "offline",
        "Offline check: database schema, provisioned memberships, built images and provider setup remain unverified.",
        "warning",
      ),
    );
  else if (!issues.some((entry) => entry.level === "error")) {
    try {
      const evidence = (dependencies.databaseJson ?? databaseJson)(
        options,
        env,
        preflightSql(env),
      );
      if (evidence.schema !== REQUIRED_SCHEMA)
        issues.push(
          issue(
            "database_schema",
            `Database must be at schema ${REQUIRED_SCHEMA}.`,
          ),
        );
      if (evidence.automation !== true || evidence.worker !== true)
        issues.push(
          issue(
            "service_memberships",
            "Required active, least-privilege SERVICE memberships are missing or invalid.",
          ),
        );
      try {
        (dependencies.run ?? safeRun)("docker", [
          ...composeArgs(options),
          "exec",
          "-T",
          "--user",
          "1000:1000",
          "api",
          "node",
          "-e",
          "require('node:fs').accessSync('/data/loan-private',require('node:fs').constants.R_OK|require('node:fs').constants.W_OK|require('node:fs').constants.X_OK)",
        ]);
      } catch {
        issues.push(
          issue(
            "private_mount_access",
            "Running API cannot access the private-file mount as container UID 1000.",
          ),
        );
      }
    } catch {
      issues.push(
        issue(
          "database_check",
          "Read-only database verification failed; no command output or connection values were disclosed.",
        ),
      );
    }
  }
  return {
    ok: !issues.some((entry) => entry.level === "error"),
    mode: options.offline ? "offline" : "live-read-only",
    launchGate: Boolean(options.requireLive),
    schemaRequired: REQUIRED_SCHEMA,
    issues,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const options = cliOptions(
      process.argv.slice(2),
      dirname(fileURLToPath(import.meta.url)),
      true,
    );
    if (options.help)
      process.stdout.write(
        "Usage: node preflight.mjs [--stack-dir DIR] [--env-file FILE] [--source-dir DIR] [--offline] [--require-live]\nOffline never runs Docker, contacts providers or writes configuration.\n",
      );
    else {
      const report = runPreflight(options);
      printReport(report);
      process.exitCode = report.ok ? 0 : 1;
    }
  } catch {
    printReport({
      ok: false,
      issues: [
        issue(
          "invocation",
          "Invalid options or unreadable release files; use --help.",
        ),
      ],
    });
    process.exitCode = 1;
  }
}
