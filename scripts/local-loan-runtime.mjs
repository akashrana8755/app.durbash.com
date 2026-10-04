import { spawn, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// Local credentials and file bytes belong in Application Support, never /tmp.
process.umask(0o077);
const directory = join(homedir(), "Library/Application Support/DurbashLocal");
const names = [
  "whap",
  "whap-ui",
  "backend",
  "messaging-worker",
  "document-worker",
  "knowledge-worker",
  "frontend",
];
const domain = `gui/${process.getuid()}`;
const label = (name) => `com.durbash.local.${name}`;
const launchctl = (args, stdio = "pipe") =>
  spawnSync("/bin/launchctl", args, { encoding: "utf8", stdio });
const configuration = async () =>
  JSON.parse(await readFile(join(directory, "runtime.json"), "utf8"));
const xml = (value) =>
  String(value).replace(
    /[<>&"']/gu,
    (character) =>
      ({
        "<": "&lt;",
        ">": "&gt;",
        "&": "&amp;",
        '"': "&quot;",
        "'": "&apos;",
      })[character],
  );

async function runService(name) {
  if (!names.includes(name)) throw new Error("Unknown local service");
  const runtime = await configuration();
  const env = JSON.parse(await readFile(join(directory, "env.json"), "utf8"));
  const shared = { ...process.env };
  const root = runtime.workspaceDirectory;
  let command = process.execPath;
  let cwd = root;
  let args;
  let extra;
  if (
    [
      "backend",
      "messaging-worker",
      "document-worker",
      "knowledge-worker",
    ].includes(name)
  ) {
    // This launcher is for simulator development, even if the protected
    // configuration has been copied from an environment that enables Meta.
    extra = {
      ...env,
      LOAN_WHATSAPP_ENABLED: "true",
      LOAN_WHATSAPP_PROVIDER: "whap",
      LOAN_WHATSAPP_CLOUD_ALLOW_LIVE: "false",
      LOAN_SIMULATOR_ENABLED: "false",
      LOAN_PROCESS_ROLE:
        name === "backend"
          ? "api"
          : name === "document-worker"
            ? "document-worker"
            : "messaging-worker",
      LOAN_RESPONSE_CONCURRENCY: env.LOAN_RESPONSE_CONCURRENCY ?? "4",
      ...(name === "messaging-worker"
        ? { NODE_ENV: "development", HOST: "127.0.0.1", PORT: "3320" }
        : name === "document-worker"
          ? { NODE_ENV: "development", HOST: "127.0.0.1", PORT: "3321" }
          : name === "backend"
            ? { NODE_ENV: "development", HOST: "127.0.0.1", PORT: "3319" }
            : {}),
    };
    if (name !== "knowledge-worker") {
      try {
        extra.OPENAI_API_KEY = (
          await readFile(join(directory, "openai-api-key.txt"), "utf8")
        ).trim();
      } catch (error) {
        // A configured encrypted workspace credential needs no legacy key file.
        if (
          error.code !== "ENOENT" ||
          env.LOAN_STAFF_ENABLED !== "true" ||
          !env.LOAN_AI_PROVIDER_ENCRYPTION_KEY
        )
          throw error;
      }
    } else extra.NODE_ENV = "production";
    args = [
      "--import",
      "tsx",
      `apps/kernel/src/entrypoints/${name === "knowledge-worker" ? "loan-knowledge-worker" : "loan-whap-server"}.ts`,
    ];
  } else if (name === "whap") {
    command = runtime.bunBinary;
    cwd = runtime.whapDirectory;
    args = [
      "-e",
      'import { startServer } from "./src/server/server.ts"; await startServer(3310)',
    ];
    extra = {
      WEBHOOK_SECRET: env.WHAP_WEBHOOK_SECRET,
      WEBHOOK_URL: env.WEBHOOK_URL,
    };
  } else if (name === "whap-ui") {
    args = ["scripts/whap-ui/server.mjs"];
    extra = {
      WHAP_BASE_URL: "http://127.0.0.1:3310",
      WHAP_UI_PORT: "3311",
      WHAP_UPLOAD_DIR: join(directory, "whap-uploads"),
      WHAP_MEDIA_WEBHOOK_URL: env.WEBHOOK_URL,
      WHAP_MEDIA_WEBHOOK_SECRET: env.WHAP_WEBHOOK_SECRET,
    };
  } else {
    args = [
      "apps/harness/node_modules/vite/bin/vite.js",
      "--host",
      "127.0.0.1",
      "--port",
      "5173",
      "--strictPort",
      "--config",
      "apps/harness/vite.config.ts",
      "apps/harness",
    ];
    extra = {
      NODE_ENV: "development",
      VITE_LOAN_DATA_MODE: "server",
      VITE_LOAN_DEPLOYMENT: "true",
      VITE_PROXY_TARGET: "http://127.0.0.1:3319",
      VITE_API_BASE_URL: "",
      HARNESS_PORT: "5173",
    };
  }
  const child = spawn(command, args, {
    cwd,
    env: { ...shared, ...extra },
    stdio: "inherit",
  });
  console.log(
    JSON.stringify({
      event: "service_started",
      service: name,
      pid: child.pid,
      at: new Date().toISOString(),
    }),
  );
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"])
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      child.kill(signal);
      setTimeout(() => child.kill("SIGKILL"), 185_000).unref();
    });
  child.once("error", () => {
    console.error(`Local ${name} failed to start`);
    process.exit(1);
  });
  child.once("exit", (code, signal) => {
    console.log(
      JSON.stringify({
        event: "service_exited",
        service: name,
        code,
        signal,
        at: new Date().toISOString(),
      }),
    );
    process.exit(code ?? (stopping ? 0 : 1));
  });
}

async function start() {
  const runtime = await configuration();
  const agents = join(homedir(), "Library/LaunchAgents");
  await mkdir(agents, { recursive: true });
  await mkdir(join(directory, "logs"), { recursive: true, mode: 0o700 });
  for (const name of names) {
    const service = label(name);
    const args = [
      runtime.nodeBinary,
      join(runtime.workspaceDirectory, "scripts/local-loan-runtime.mjs"),
      "service",
      name,
    ];
    const path = join(agents, `${service}.plist`);
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${service}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
<key>WorkingDirectory</key><string>${xml(directory)}</string>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>10</integer><key>ExitTimeOut</key><integer>195</integer>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
<key>StandardOutPath</key><string>${xml(join(directory, "logs", `${name}.log`))}</string>
<key>StandardErrorPath</key><string>${xml(join(directory, "logs", `${name}.log`))}</string>
</dict></plist>\n`;
    const previous = await readFile(path, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    await writeFile(path, plist, { mode: 0o600 });
    let loaded = launchctl(["print", `${domain}/${service}`]).status === 0;
    // Drain the old configuration before registering new split workers. Updating
    // the file alone does not change launchd's loaded shutdown deadline or job.
    const reloadable = [
      "backend",
      "messaging-worker",
      "document-worker",
      "knowledge-worker",
    ].includes(name);
    if (loaded && previous !== plist && reloadable) {
      if (
        launchctl(["bootout", `${domain}/${service}`], "inherit").status !== 0
      )
        throw new Error(`Could not update ${name}`);
      loaded = false;
    }
    if (
      !loaded &&
      launchctl(["bootstrap", domain, path], "inherit").status !== 0
    )
      throw new Error(`Could not register ${name}`);
  }
  console.log(
    "Local services registered. Portal: http://127.0.0.1:5173; Whap: http://127.0.0.1:3311",
  );
}

try {
  const [operation, name] = process.argv.slice(2);
  if (operation === "service") await runService(name);
  else if (operation === "start") await start();
  else if (operation === "restart" && names.includes(name)) {
    // kickstart -k kills an in-flight model/send without waiting for its drain.
    // bootout honours ExitTimeOut and forwards SIGTERM through the launcher.
    if (
      launchctl(["bootout", `${domain}/${label(name)}`], "inherit").status !== 0
    )
      throw new Error(`Could not restart ${name}`);
    if (
      launchctl(
        [
          "bootstrap",
          domain,
          join(homedir(), "Library/LaunchAgents", `${label(name)}.plist`),
        ],
        "inherit",
      ).status !== 0
    )
      throw new Error(`Could not restart ${name}`);
  } else if (operation === "stop") {
    for (const service of [...names].reverse())
      if (launchctl(["print", `${domain}/${label(service)}`]).status === 0)
        if (
          launchctl(["bootout", `${domain}/${label(service)}`], "inherit")
            .status !== 0
        )
          throw new Error(`Could not stop ${service}`);
  } else if (operation === "status") {
    for (const service of names) {
      const state = launchctl(["print", `${domain}/${label(service)}`]);
      console.log(
        `${service}: ${state.stdout?.match(/state = (\w+)/u)?.[1] ?? "not loaded"}`,
      );
    }
  } else
    throw new Error(
      "Usage: node scripts/local-loan-runtime.mjs start|stop|status|restart <service>",
    );
} catch (error) {
  // No raw configuration, provider bodies or environment values in diagnostics.
  console.error(
    error instanceof Error && error.message.startsWith("Usage:")
      ? error.message
      : "Local runtime operation failed; check protected configuration and service logs.",
  );
  process.exitCode = 1;
}
