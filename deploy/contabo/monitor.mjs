#!/usr/bin/env node
import {
  lstatSync,
  readdirSync,
  readFileSync,
  statfsSync,
  mkdirSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { dirname, resolve, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import {
  uuid,
  issue,
  readEnvironment,
  cliOptions,
  safeRun,
  composeArgs,
  databaseJson,
  printReport,
} from "./operations.mjs";

const metricKeys = [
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
];
export function monitorSettings(env) {
  const backupMode = env.DURBASH_BACKUP_MODE ?? "application";
  if (!["application", "provider_managed"].includes(backupMode))
    throw new Error("Invalid backup mode");
  const integer = (key, fallback, maximum = Number.MAX_SAFE_INTEGER) => {
    if (env[key] === undefined || env[key] === "") return fallback;
    if (
      !/^\d+$/u.test(env[key]) ||
      Number(env[key]) < 1 ||
      !Number.isSafeInteger(Number(env[key])) ||
      Number(env[key]) > maximum
    )
      throw new Error("Invalid monitoring threshold");
    return Number(env[key]);
  };
  return {
    backupMode,
    minFreeBytes: integer("DURBASH_MONITOR_MIN_FREE_BYTES", 2 * 1024 ** 3),
    minFreePercent: integer("DURBASH_MONITOR_MIN_FREE_PERCENT", 10, 99),
    maxBackupAgeHours:
      backupMode === "application"
        ? integer("DURBASH_MONITOR_MAX_BACKUP_AGE_HOURS", 36, 8760)
        : undefined,
    maxQueueAgeSeconds: integer("DURBASH_MONITOR_MAX_QUEUE_AGE_SECONDS", 300),
    maxExtractionAgeSeconds: integer(
      "DURBASH_MONITOR_MAX_EXTRACTION_AGE_SECONDS",
      600,
    ),
    failureLookbackHours: integer(
      "DURBASH_MONITOR_FAILURE_LOOKBACK_HOURS",
      24,
      8760,
    ),
    backupDir:
      backupMode === "application"
        ? env.DURBASH_BACKUP_DIR || "/var/backups/durbash-loan"
        : undefined,
    stateDir: env.DURBASH_MONITOR_STATE_DIR || "/var/lib/durbash-loan-monitor",
    alertHook: env.DURBASH_MONITOR_ALERT_HOOK || undefined,
  };
}

export function monitoringSql(workspaceId, lookbackHours) {
  if (
    !uuid.test(workspaceId ?? "") ||
    !Number.isInteger(lookbackHours) ||
    lookbackHours < 1 ||
    lookbackHours > 8760
  )
    throw new Error("Invalid query scope");
  const scope = `workspace_id='${workspaceId}'::uuid`;
  const recent = `clock_timestamp() - interval '${lookbackHours} hours'`;
  const oldest = (column) =>
    `COALESCE(GREATEST(0,extract(epoch FROM clock_timestamp()-min(${column}))),0)::bigint`;
  return `WITH incoming AS (SELECT count(*) n, ${oldest("received_at")} age FROM loan.whatsapp_cloud_inbox WHERE ${scope} AND state IN ('PENDING','PROCESSING')),
  simulator AS (SELECT count(*) n, ${oldest("received_at")} age FROM loan.simulator_inbox WHERE ${scope} AND state IN ('PENDING','PROCESSING')),
  outgoing AS (SELECT status,created_at FROM loan.outbound_commands WHERE ${scope} UNION ALL SELECT status,created_at FROM loan.response_outbox WHERE ${scope}),
  extraction AS (SELECT count(*) n, ${oldest("created_at")} age FROM loan.document_extraction_jobs WHERE ${scope} AND status IN ('QUEUED','PROCESSING')),
  publication AS (SELECT count(*) n, ${oldest("created_at")} age FROM infra.jobs WHERE ${scope} AND status IN ('QUEUED','RUNNING','FAILED') AND available_at <= clock_timestamp()),
  receipts AS (SELECT count(*) n, ${oldest("received_at")} age FROM loan.whatsapp_cloud_receipts WHERE ${scope} AND NOT applied)
  SELECT json_build_object(
    'simulatorPending',(SELECT n FROM simulator),'simulatorOldestSeconds',(SELECT age FROM simulator),
    'simulatorRetrying',(SELECT count(*) FROM loan.simulator_inbox WHERE ${scope} AND state IN ('PENDING','PROCESSING') AND error_code IS NOT NULL),
    'simulatorFailed',(SELECT count(*) FROM loan.simulator_inbox WHERE ${scope} AND state='FAILED' AND received_at>=${recent}),
    'launchPending',(SELECT count(*) FROM loan.outbound_launch_jobs WHERE ${scope} AND state IN ('QUEUED','PROCESSING')),
    'launchOldestSeconds',(SELECT ${oldest("l.created_at")} FROM loan.outbound_launch_jobs j JOIN loan.outbound_launches l USING(workspace_id,command_id) WHERE j.${scope} AND j.state IN ('QUEUED','PROCESSING')),
    'launchPartial',(SELECT count(*) FROM loan.outbound_launch_jobs WHERE ${scope} AND state='PARTIAL' AND updated_at>=${recent}),
    'launchRetrying',(SELECT count(*) FROM loan.outbound_launch_jobs WHERE ${scope} AND state IN ('QUEUED','PROCESSING') AND last_error_code IS NOT NULL),
    'followupDue',(SELECT count(*) FROM loan.followup_sequences WHERE ${scope} AND status IN ('ACTIVE','PAUSED') AND next_due_at<=clock_timestamp()),
    'followupOldestSeconds',(SELECT ${oldest("next_due_at")} FROM loan.followup_sequences WHERE ${scope} AND status IN ('ACTIVE','PAUSED') AND next_due_at<=clock_timestamp()),
    'followupPaused',(SELECT count(*) FROM loan.followup_sequences WHERE ${scope} AND status='PAUSED'),
    'followupUnknown',(SELECT count(*) FROM loan.followup_sequences WHERE ${scope} AND status='UNKNOWN'),
    'inboxRetrying',(SELECT count(*) FROM loan.whatsapp_cloud_inbox WHERE ${scope} AND state IN ('PENDING','PROCESSING') AND last_error_code IS NOT NULL),
    'inboxPending',(SELECT n FROM incoming),'inboxOldestSeconds',(SELECT age FROM incoming),
    'inboxDeadLetter',(SELECT count(*) FROM loan.whatsapp_cloud_inbox WHERE ${scope} AND state='DEAD_LETTER'),
    'inboxUnknown',(SELECT count(*) FROM loan.whatsapp_cloud_inbox WHERE ${scope} AND state='UNKNOWN'),
    'admissionFailed',(SELECT count(*) FROM loan.whatsapp_admissions WHERE ${scope} AND status='FAILED' AND COALESCE(completed_at,admitted_at)>=${recent}),
    'outgoingPending',(SELECT count(*) FROM outgoing WHERE status='SENDING'),'outgoingOldestSeconds',(SELECT ${oldest("created_at")} FROM outgoing WHERE status='SENDING'),
    'outgoingUnknown',(SELECT count(*) FROM outgoing WHERE status='UNKNOWN'),
    'deliveryFailed',(SELECT count(*) FROM loan.whatsapp_cloud_receipts WHERE ${scope} AND status='failed' AND received_at>=${recent}),
    'extractionPending',(SELECT n FROM extraction),'extractionOldestSeconds',(SELECT age FROM extraction),
    'extractionFailed',(SELECT count(*) FROM loan.document_extraction_jobs WHERE ${scope} AND status='FAILED' AND updated_at>=${recent}),
    'publicationPending',(SELECT n FROM publication),'publicationOldestSeconds',(SELECT age FROM publication),
    'publicationFailed',(SELECT count(*) FROM infra.jobs WHERE ${scope} AND status IN ('FAILED','DEAD_LETTER') AND updated_at>=${recent}),
    'receiptsPending',(SELECT n FROM receipts),'receiptsOldestSeconds',(SELECT age FROM receipts));`;
}

export function safeMetrics(value) {
  const metrics = {};
  for (const key of metricKeys) {
    if (
      typeof value?.[key] !== "number" ||
      !Number.isSafeInteger(value[key]) ||
      value[key] < 0
    )
      throw new Error("Invalid aggregate result");
    metrics[key] = value[key];
  }
  return metrics;
}

export function evaluateMetrics(metrics, settings) {
  const issues = [];
  for (const key of [
    "simulatorOldestSeconds",
    "inboxOldestSeconds",
    "launchOldestSeconds",
    "followupOldestSeconds",
    "outgoingOldestSeconds",
    "publicationOldestSeconds",
    "receiptsOldestSeconds",
  ])
    if (metrics[key] > settings.maxQueueAgeSeconds)
      issues.push(
        issue(key, "A due queue item exceeded the configured age threshold."),
      );
  if (metrics.extractionOldestSeconds > settings.maxExtractionAgeSeconds)
    issues.push(
      issue(
        "extraction_backlog",
        "Document extraction exceeded the configured age threshold.",
      ),
    );
  if (metrics.outgoingUnknown > 0 || metrics.followupUnknown > 0)
    issues.push(
      issue(
        "unknown_delivery",
        "Unknown outgoing delivery needs operator reconciliation; never automatically resend.",
      ),
    );
  if (metrics.inboxDeadLetter > 0)
    issues.push(
      issue(
        "inboxDeadLetter",
        "A customer message exhausted its retry budget and is blocking later messages; review Settings > Messaging.",
      ),
    );
  if (metrics.inboxUnknown > 0)
    issues.push(
      issue(
        "inboxUnknown",
        "A customer message has uncertain delivery and is blocking later messages; reconcile delivery before releasing it, never automatically resend.",
      ),
    );
  for (const key of [
    "simulatorRetrying",
    "simulatorFailed",
    "launchPartial",
    "launchRetrying",
    "inboxRetrying",
    "admissionFailed",
    "deliveryFailed",
    "extractionFailed",
    "publicationFailed",
  ])
    if (metrics[key] > 0)
      issues.push(
        issue(
          key,
          "Failed work exists within the configured failure lookback.",
        ),
      );
  return issues;
}

export function completedBackup(backupDir, database, now = Date.now()) {
  if (!/^[a-z][a-z0-9_]{2,62}$/u.test(database ?? ""))
    throw new Error("Invalid database identifier");
  let newest;
  for (const entry of readdirSync(backupDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(`${database}_v2_`))
      continue;
    try {
      const directory = resolve(backupDir, entry.name);
      const marker = JSON.parse(
        readFileSync(resolve(directory, "COMPLETED.json"), "utf8"),
      );
      const completedAt = Date.parse(marker.completedAt);
      if (
        marker.formatVersion !== 2 ||
        marker.database !== database ||
        typeof marker.offsiteConfigured !== "boolean" ||
        !Number.isFinite(completedAt) ||
        completedAt > now + 300_000
      )
        continue;
      for (const file of [
        "backup.tar.age",
        "config.env.age",
        "SHA256SUMS",
        "COMPLETED.json",
      ]) {
        const metadata = lstatSync(resolve(directory, file));
        if (
          !metadata.isFile() ||
          metadata.isSymbolicLink() ||
          metadata.size === 0
        )
          throw new Error();
      }
      let offsiteConfirmed = false;
      try {
        const confirmedFile = resolve(directory, "OFFSITE_CONFIRMED.json");
        const metadata = lstatSync(confirmedFile);
        const confirmation = JSON.parse(readFileSync(confirmedFile, "utf8"));
        const confirmedAt = Date.parse(confirmation.confirmedAt);
        offsiteConfirmed =
          marker.offsiteConfigured &&
          metadata.isFile() &&
          !metadata.isSymbolicLink() &&
          Number.isFinite(confirmedAt) &&
          confirmedAt >= completedAt &&
          confirmedAt <= now + 300_000;
      } catch {
        /* A configured but failed hook is not off-server evidence. */
      }
      if (!newest || completedAt > newest.completedAt)
        newest = {
          completedAt,
          ageHours: Math.max(0, (now - completedAt) / 3600_000),
          offsiteConfigured: marker.offsiteConfigured,
          offsiteConfirmed,
        };
    } catch {
      /* Incomplete or malformed bundles never count as successful backups. */
    }
  }
  return newest;
}

export function checkServices(output) {
  const trimmed = output.trim();
  const parsed = trimmed.startsWith("[")
    ? JSON.parse(trimmed)
    : trimmed
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
  if (!Array.isArray(parsed)) throw new Error("Invalid Compose status");
  return [
    "postgres",
    "api",
    "messaging-worker",
    "document-worker",
    "knowledge-worker",
    "web",
  ].flatMap((name) => {
    const instances = parsed.filter((entry) => entry.Service === name);
    return instances.length > 0 &&
      instances.every(
        (service) =>
          service.State === "running" && service.Health === "healthy",
      )
      ? []
      : [
          issue(
            `service_${name}`,
            `Required service ${name} is missing, stopped or unhealthy.`,
          ),
        ];
  });
}

export function runMonitor(options, dependencies = {}) {
  const now = dependencies.now ?? Date.now();
  const issues = [];
  const metrics = {};
  let env, settings;
  try {
    env = (dependencies.readEnvironment ?? readEnvironment)(options.envFile);
    settings = monitorSettings(env);
    if (
      !isAbsolute(settings.stateDir) ||
      (settings.backupDir && !isAbsolute(settings.backupDir)) ||
      (settings.alertHook && !isAbsolute(settings.alertHook))
    )
      throw new Error();
  } catch {
    return {
      report: {
        ok: false,
        checkedAt: new Date(now).toISOString(),
        metrics,
        issues: [
          issue(
            "monitor_configuration",
            "Monitoring needs a protected literal environment file, valid thresholds/absolute paths, and DURBASH_BACKUP_MODE set to application or provider_managed when specified.",
          ),
        ],
      },
    };
  }
  const run = dependencies.run ?? safeRun;
  try {
    issues.push(
      ...checkServices(
        run("docker", [
          ...composeArgs(options),
          "ps",
          "--all",
          "--format",
          "json",
        ]),
      ),
    );
  } catch {
    issues.push(
      issue("service_check", "Docker service health could not be read."),
    );
  }
  for (const [name, path] of [
    ["stack", options.stackDir],
    ...(settings.backupMode === "application"
      ? [["backup", settings.backupDir]]
      : []),
  ]) {
    try {
      const stats = (dependencies.statfs ?? statfsSync)(path);
      const freeBytes = Number(stats.bavail) * Number(stats.bsize);
      const freePercent = (Number(stats.bavail) / Number(stats.blocks)) * 100;
      if (!Number.isFinite(freeBytes) || !Number.isFinite(freePercent))
        throw new Error();
      metrics[`${name}FreeBytes`] = freeBytes;
      metrics[`${name}FreePercent`] = Math.round(freePercent * 10) / 10;
      if (
        freeBytes < settings.minFreeBytes ||
        freePercent < settings.minFreePercent
      )
        issues.push(
          issue(
            `${name}_disk`,
            "Free disk space is below the configured threshold.",
          ),
        );
    } catch {
      issues.push(
        issue(`${name}_disk_check`, "Disk capacity could not be measured."),
      );
    }
  }
  if (settings.backupMode === "provider_managed")
    issues.push(
      issue(
        "backup_provider_managed",
        "Backups are externally managed by the hosting provider; schedule, coverage, retention and recovery remain unverified by this monitor.",
        "warning",
      ),
    );
  else {
    try {
      const backup = (dependencies.completedBackup ?? completedBackup)(
        settings.backupDir,
        env.POSTGRES_DB,
        now,
      );
      if (!backup)
        issues.push(
          issue(
            "backup_missing",
            "No complete encrypted database/files/config backup bundle was found.",
          ),
        );
      else {
        metrics.backupAgeHours = Math.round(backup.ageHours * 100) / 100;
        if (backup.ageHours > settings.maxBackupAgeHours)
          issues.push(
            issue(
              "backup_stale",
              "The latest complete backup is older than the configured threshold.",
            ),
          );
        if (!backup.offsiteConfirmed)
          issues.push(
            issue(
              "backup_offsite",
              "Latest backup has no valid off-server hook success confirmation.",
              backup.offsiteConfigured ? "error" : "warning",
            ),
          );
      }
    } catch {
      issues.push(
        issue(
          "backup_check",
          "Completed backup metadata could not be inspected.",
        ),
      );
    }
  }
  try {
    Object.assign(
      metrics,
      safeMetrics(
        (dependencies.databaseJson ?? databaseJson)(
          options,
          env,
          monitoringSql(
            env.DURBASH_WORKSPACE_ID,
            settings.failureLookbackHours,
          ),
          run,
        ),
      ),
    );
    issues.push(...evaluateMetrics(metrics, settings));
  } catch {
    issues.push(
      issue(
        "queue_check",
        "Read-only queue aggregates could not be read; verify schema and database availability.",
      ),
    );
  }
  if (!settings.alertHook)
    issues.push(
      issue(
        "alert_hook_unconfigured",
        "No external alert hook is configured; reports remain in the systemd journal.",
        "warning",
      ),
    );
  return {
    report: {
      ok: !issues.some((entry) => entry.level === "error"),
      checkedAt: new Date(now).toISOString(),
      backupMode: settings.backupMode,
      metrics,
      issues,
    },
    settings,
  };
}

export function notifyOnChange(report, settings, run = safeRun) {
  if (!settings) return;
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify(
        report.issues
          .map(({ code, level }) => ({ code, level }))
          .sort((a, b) => a.code.localeCompare(b.code)),
      ),
    )
    .digest("hex");
  mkdirSync(settings.stateDir, { recursive: true, mode: 0o700 });
  const metadata = lstatSync(settings.stateDir);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    (metadata.mode & 0o077) !== 0 ||
    metadata.uid !== process.getuid()
  )
    throw new Error("Unsafe monitor state directory");
  const stateFile = resolve(settings.stateDir, "state.json");
  let previous;
  try {
    previous = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    /* First run. */
  }
  const changed = previous?.fingerprint !== fingerprint;
  if (
    settings.alertHook &&
    changed &&
    (!report.ok ||
      previous?.ok === false ||
      report.issues.some((entry) => entry.level === "warning"))
  ) {
    const hook = lstatSync(settings.alertHook);
    if (
      !hook.isFile() ||
      hook.isSymbolicLink() ||
      (hook.mode & 0o022) !== 0 ||
      (hook.mode & 0o111) === 0 ||
      hook.uid !== process.getuid()
    )
      throw new Error("Unsafe alert hook");
    run(settings.alertHook, [], JSON.stringify(report));
  }
  // Persist after a successful hook so a failed delivery is retried next run.
  const temporary = resolve(settings.stateDir, `.state-${process.pid}.json`);
  writeFileSync(temporary, JSON.stringify({ fingerprint, ok: report.ok }), {
    mode: 0o600,
  });
  renameSync(temporary, stateFile);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const options = cliOptions(
      process.argv.slice(2),
      dirname(fileURLToPath(import.meta.url)),
    );
    if (options.help)
      process.stdout.write(
        "Usage: node monitor.mjs [--stack-dir DIR] [--env-file FILE]\nRead-only health, disk, complete-backup and queue checks. Optional alert hook receives aggregate JSON on stdin.\n",
      );
    else {
      const { report, settings } = runMonitor(options);
      try {
        notifyOnChange(report, settings);
      } catch {
        report.ok = false;
        report.issues.push(
          issue(
            "monitor_state_or_hook",
            "Monitor state could not be saved or the configured alert hook failed; no raw output was disclosed.",
          ),
        );
      }
      printReport(report);
      process.exitCode = report.ok ? 0 : 1;
    }
  } catch {
    printReport({
      ok: false,
      issues: [issue("invocation", "Invalid monitor options; use --help.")],
    });
    process.exitCode = 1;
  }
}
