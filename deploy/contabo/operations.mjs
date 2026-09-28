import { readFileSync, lstatSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parseEnv } from "node:util";

export const REQUIRED_SCHEMA = 62;
export const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const issue = (code, message, level = "error") => ({
  code,
  level,
  message,
});

// Read literal dotenv assignments, never source an operator file as shell code.
// Requiring quotes for whitespace/$ keeps Node, Compose and shell readers aligned.
export function parseLiteralEnv(text) {
  const seen = new Set();
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)$/u.exec(line);
    if (!match || seen.has(match[1]))
      throw new Error("Invalid literal environment assignments");
    seen.add(match[1]);
    const value = match[2].trimEnd();
    if (value.trimStart() !== value)
      throw new Error("Whitespace before assignment value");
    if (value.startsWith("'")) {
      if (!/^'[^']*'\s*(?:#.*)?$/u.test(value))
        throw new Error("Invalid quoted assignment");
    } else if (value.startsWith('"')) {
      if (!/^"[^"\\$`]*"\s*(?:#.*)?$/u.test(value))
        throw new Error("Invalid quoted assignment");
    } else if (!/^[^\s#$`'"\\;|&<>]*(?:\s+#.*)?$/u.test(value)) {
      throw new Error("Unsupported environment interpolation");
    }
  }
  return parseEnv(text);
}

export function readEnvironment(envFile) {
  const metadata = lstatSync(envFile);
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    (metadata.mode & 0o077) !== 0
  )
    throw new Error("Environment file must be a private regular file");
  return parseLiteralEnv(readFileSync(envFile, "utf8"));
}

export function cliOptions(argv, scriptDirectory, allowOffline = false) {
  const options = { stackDir: scriptDirectory, offline: false };
  const names = new Map([
    ["--stack-dir", "stackDir"],
    ["--env-file", "envFile"],
    ["--source-dir", "sourceDir"],
  ]);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--offline" && allowOffline) options.offline = true;
    else if (argv[i] === "--require-live" && allowOffline)
      options.requireLive = true;
    else if (argv[i] === "--help") options.help = true;
    else if (names.has(argv[i]) && argv[i + 1] && !argv[i + 1].startsWith("--"))
      options[names.get(argv[i])] = resolve(argv[++i]);
    else throw new Error("Unsupported command option");
  }
  options.stackDir = resolve(options.stackDir);
  options.envFile ??= resolve(options.stackDir, ".env");
  options.sourceDir ??= resolve(options.stackDir, "source");
  return options;
}

export function safeRun(command, args, input) {
  const result = spawnSync(command, args, {
    input,
    encoding: "utf8",
    timeout: 20_000,
    maxBuffer: 1024 * 1024,
    // Compose reads only the explicit env file; ambient deployment overrides and
    // credentials must not reach commands or an optional notification hook.
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/root",
      LANG: "C.UTF-8",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0)
    throw new Error("Operational command failed");
  return result.stdout;
}

export function composeArgs(options) {
  return [
    "compose",
    "--project-name",
    "durbash-loan",
    "--env-file",
    options.envFile,
    "--file",
    resolve(options.stackDir, "compose.yaml"),
  ];
}

export function databaseJson(options, env, sql, run = safeRun) {
  if (
    ![env.POSTGRES_USER, env.POSTGRES_DB].every((value) =>
      /^[a-z][a-z0-9_]{2,62}$/u.test(value ?? ""),
    )
  )
    throw new Error("Invalid database identifiers");
  const output = run(
    "docker",
    [
      ...composeArgs(options),
      "exec",
      "-T",
      "postgres",
      "psql",
      "-X",
      "--no-password",
      "--username",
      env.POSTGRES_USER,
      "--dbname",
      env.POSTGRES_DB,
      "--set",
      "ON_ERROR_STOP=1",
      "--tuples-only",
      "--no-align",
      "--quiet",
    ],
    `BEGIN READ ONLY;\nSET LOCAL statement_timeout = '10000ms';\nSET LOCAL lock_timeout = '2000ms';\n${sql}\nCOMMIT;\n`,
  );
  return JSON.parse(output.trim());
}

export function printReport(report) {
  // Reports are constructed solely from fixed messages/codes and aggregate numbers.
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
