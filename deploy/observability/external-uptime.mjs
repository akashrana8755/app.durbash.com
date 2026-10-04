#!/usr/bin/env node
import {
  readFileSync,
  mkdirSync,
  lstatSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { resolve, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { safeRun, issue } from "../contabo/operations.mjs";
import { notifyOnChange } from "../contabo/monitor.mjs";

/** Run on a separate machine. A static SPA HTTP 200 never counts as ready. */
export async function checkPublicReadiness(url, dependencies = {}) {
  const parsed = new URL(url);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (
    (parsed.protocol !== "https:" && !(local && parsed.protocol === "http:")) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== "/health/public"
  )
    throw new Error(
      "An HTTPS /health/public endpoint without credentials is required",
    );
  const started = (dependencies.now ?? Date.now)();
  let ok = false,
    code = "uptime_unreachable";
  try {
    const response = await (dependencies.fetch ?? fetch)(parsed, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { accept: "application/json" },
    });
    if (
      response.ok &&
      response.headers.get("content-type")?.includes("application/json")
    ) {
      const reader = response.body?.getReader();
      if (reader) {
        let bytes = 0,
          body = "";
        const decoder = new TextDecoder();
        try {
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            bytes += part.value.byteLength;
            if (bytes > 4096) throw new Error();
            body += decoder.decode(part.value, { stream: true });
          }
          body += decoder.decode();
          ok = JSON.parse(body)?.status === "ready";
        } finally {
          await reader.cancel().catch(() => {});
        }
      }
      code = "uptime_not_ready";
    } else {
      await response.body?.cancel().catch(() => {});
      code = "uptime_not_ready";
    }
  } catch {
    /* No response, redirect, exception text or URLs are logged. */
  }
  return {
    ok,
    code: ok ? "uptime_ready" : code,
    durationMs: Math.max(0, (dependencies.now ?? Date.now)() - started),
  };
}

export function uptimeTransition(previous, result, now = Date.now()) {
  const prior =
    previous && Number.isInteger(previous.failures)
      ? previous
      : { failures: 0, down: false };
  const failures = result.ok
    ? 0
    : Math.min(1_000_000, Math.max(0, prior.failures) + 1);
  const down = !result.ok && (prior.down || failures >= 3);
  return {
    state: { failures, down },
    report: {
      ok: !down,
      checkedAt: new Date(now).toISOString(),
      metrics: {
        consecutiveFailures: failures,
        probeReady: result.ok,
        probeDurationMs: result.durationMs,
      },
      issues: down
        ? [
            issue(
              "external_uptime",
              "The public API/database readiness probe failed three times or remains down. Check the application host, DNS and TLS.",
            ),
          ]
        : [],
    },
  };
}

export async function runExternalUptime(options) {
  if (
    !isAbsolute(options.stateDir) ||
    !options.alertHook ||
    !isAbsolute(options.alertHook)
  )
    throw new Error(
      "Absolute private state directory and executable alert hook required",
    );
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(options.stateDir);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    stat.uid !== process.getuid()
  )
    throw new Error("Unsafe uptime state directory");
  const stateFile = resolve(options.stateDir, "probe.json");
  let previous;
  try {
    previous = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    /* First run. */
  }
  const next = uptimeTransition(
    previous,
    await checkPublicReadiness(options.url),
  );
  // Persist a notification fingerprint only after a successful hook. Hook failure
  // is retried next run and cannot silently acknowledge an undelivered alert.
  notifyOnChange(
    next.report,
    { stateDir: options.stateDir, alertHook: options.alertHook },
    safeRun,
  );
  const temporary = resolve(options.stateDir, `.probe-${process.pid}.json`);
  writeFileSync(temporary, JSON.stringify(next.state), { mode: 0o600 });
  renameSync(temporary, stateFile);
  return next.report;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const report = await runExternalUptime({
      url:
        process.env.DURBASH_UPTIME_URL ??
        "https://app.durbash.com/health/public",
      stateDir:
        process.env.DURBASH_UPTIME_STATE_DIR ??
        "/var/lib/durbash-external-uptime",
      alertHook: process.env.DURBASH_UPTIME_ALERT_HOOK,
    });
    process.stdout.write(`${JSON.stringify(report)}\n`);
    process.exitCode = report.ok ? 0 : 1;
  } catch {
    process.stderr.write(
      "External uptime check failed; verify its protected configuration, state directory and alert hook.\n",
    );
    process.exitCode = 1;
  }
}
