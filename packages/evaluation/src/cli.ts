#!/usr/bin/env -S node --import tsx

import { access, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadScenarios } from "./loader.js";
import { reportJson } from "./report.js";
import { runEvaluation } from "./runner.js";

interface CliOptions {
  scenarioDirectory?: string;
  output?: string;
  suiteId?: string;
  suiteVersion?: string;
  pretty: boolean;
  failFast: boolean;
  help: boolean;
}

export interface CliIo {
  stdout(message: string): void;
  stderr(message: string): void;
}

const DEFAULT_IO: CliIo = {
  stdout: (message) => process.stdout.write(message),
  stderr: (message) => process.stderr.write(message),
};

const HELP = `Usage: durbash-eval [scenario-directory] [options]

Options:
  --scenarios <path>       Scenario directory or JSON file
  --output <path>          Also write the stable JSON report to a file
  --suite-id <id>          Report suite id (default: foundation)
  --suite-version <value>  Report suite version (default: 1)
  --compact                Emit compact JSON
  --fail-fast              Skip remaining scenarios after a failure/error
  -h, --help               Show this help
`;

function requireValue(
  argv: readonly string[],
  index: number,
  option: string,
): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--"))
    throw new Error(`${option} requires a value`);
  return value;
}

export function parseCliArguments(argv: readonly string[]): CliOptions {
  const options: CliOptions = { pretty: true, failFast: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] as string;
    switch (argument) {
      case "--scenarios":
        options.scenarioDirectory = requireValue(argv, index, argument);
        index += 1;
        break;
      case "--output":
        options.output = requireValue(argv, index, argument);
        index += 1;
        break;
      case "--suite-id":
        options.suiteId = requireValue(argv, index, argument);
        index += 1;
        break;
      case "--suite-version":
        options.suiteVersion = requireValue(argv, index, argument);
        index += 1;
        break;
      case "--compact":
        options.pretty = false;
        break;
      case "--fail-fast":
        options.failFast = true;
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      default:
        if (argument.startsWith("-"))
          throw new Error(`Unknown option: ${argument}`);
        if (options.scenarioDirectory !== undefined)
          throw new Error(`Unexpected positional argument: ${argument}`);
        options.scenarioDirectory = argument;
    }
  }
  return options;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function findDefaultScenarioDirectory(
  start = process.cwd(),
): Promise<string> {
  let current = resolve(start);
  while (true) {
    const candidate = resolve(current, "evaluation/scenarios/foundation");
    if (await exists(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const packageRelative = fileURLToPath(
    new URL("../../../evaluation/scenarios/foundation", import.meta.url),
  );
  if (await exists(packageRelative)) return packageRelative;
  throw new Error(
    "Unable to locate evaluation/scenarios/foundation; pass a scenario directory explicitly",
  );
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  io: CliIo = DEFAULT_IO,
): Promise<number> {
  try {
    const options = parseCliArguments(argv);
    if (options.help) {
      io.stdout(HELP);
      return 0;
    }
    const scenarioDirectory =
      options.scenarioDirectory === undefined
        ? await findDefaultScenarioDirectory()
        : resolve(options.scenarioDirectory);
    const scenarios = await loadScenarios(scenarioDirectory);
    const report = await runEvaluation(scenarios, {
      ...(options.suiteId === undefined ? {} : { suite_id: options.suiteId }),
      ...(options.suiteVersion === undefined
        ? {}
        : { suite_version: options.suiteVersion }),
      fail_fast: options.failFast,
    });
    const output = reportJson(report, options.pretty);
    if (options.output !== undefined)
      await writeFile(resolve(options.output), output, "utf8");
    io.stdout(output);
    return report.status === "FAIL" || report.status === "ERROR" ? 1 : 0;
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

const invokedPath =
  process.argv[1] === undefined
    ? undefined
    : pathToFileURL(resolve(process.argv[1])).href;
if (invokedPath === import.meta.url) {
  process.exitCode = await main();
}
