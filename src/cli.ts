// delivery-kit command dispatcher. The runner command group takes a verb.
// Every command resolves the coordinator from --root, DELIVERY_KIT_ROOT or
// the working directory, in that order.
import { lstatSync } from "node:fs";
import { join } from "node:path";

import { checkConfig } from "./commands/check-config.ts";
import { control } from "./commands/control.ts";
import { request } from "./commands/request.ts";
import { run } from "./commands/run.ts";
import { runnerStart, runnerStop } from "./commands/runner.ts";
import { type Command, commandUsage, SPECS, synopsis } from "./commands/spec.ts";
import { status } from "./commands/status.ts";
import { VERSION } from "./compatibility.ts";
import { EXIT_OK, EXIT_USAGE, type Handler, type Io } from "./lib/cli.ts";
import { errorMessage } from "./lib/values.ts";
const APP_COMMANDS = ["status", "check-config", "request", "control"] as const;
const RUNNER_COMMANDS = ["runner start", "runner stop", "runner run"] as const;

function commandLines(commands: readonly Command[]): string[] {
  return commands.flatMap((command) => [
    ...synopsis(command).map((line) => `  ${line}`),
    `      ${SPECS[command].summary}`,
  ]);
}
const RUNNER_USAGE = [
  "usage: delivery-kit runner COMMAND [options]",
  "",
  ...commandLines(RUNNER_COMMANDS),
  "",
  "Run delivery-kit runner COMMAND --help for command options.",
  "",
].join("\n");

/** Help text, generated from each command's parser options. */
export const USAGE = [
  "usage: delivery-kit COMMAND [options] [--root WORKSPACE_ROOT]",
  "",
  "App operations:",
  ...commandLines(APP_COMMANDS),
  "",
  "Runner supervision:",
  ...commandLines(RUNNER_COMMANDS),
  "      Use runner --help for group help.",
  "",
  "Foreground runner:",
  ...commandLines(["run"]),
  "",
  "  help, --help      print this text",
  "  help COMMAND      print command or group help",
  "  COMMAND --help    print command or group help",
  "  --version         print the version",
  "",
  "Set the workspace root once with --root DIR or --root=DIR before --.",
  "The default is DELIVERY_KIT_ROOT, then the working directory.",
  "",
].join("\n");
const HANDLERS: Readonly<Record<Command, Handler>> = {
  "check-config": checkConfig,
  control,
  request,
  run,
  "runner run": run,
  "runner start": runnerStart,
  "runner stop": runnerStop,
  status,
};
/** Extract one global root option before the option terminator. */
function extractRoot(args: string[]): {
  root?: string;
  error?: string;
} {
  let root: string | undefined;
  for (let at = 0; at < args.length; at++) {
    const token = args[at]!;
    if (token === "--") {
      break;
    }
    const separate = token === "--root";
    if (!separate && !token.startsWith("--root=")) {
      continue;
    }
    if (root !== undefined) {
      return { error: "--root is given more than once" };
    }
    const value = separate ? args[at + 1] : token.slice("--root=".length);
    if (value === undefined || value === "" || (separate && value.startsWith("--"))) {
      return { error: "--root needs a directory" };
    }
    root = value;
    args.splice(at, separate ? 2 : 1);
    at--;
  }
  return root === undefined ? {} : { root };
}
function isCommand(name: string): name is Command {
  return Object.hasOwn(HANDLERS, name);
}
/** The command a line names: two words for a noun group, otherwise one. */
function commandOf(args: readonly string[]):
  | {
      command: Command;
      rest: string[];
    }
  | undefined {
  const [first = "", second = ""] = args;
  const pair = `${first} ${second}`;
  if (isCommand(pair)) {
    return { command: pair, rest: args.slice(2) };
  }
  if (isCommand(first)) {
    return { command: first, rest: args.slice(1) };
  }
  return undefined;
}
function commandHelp(command: Command): string {
  const spec = SPECS[command];
  const details = "details" in spec ? `\n${spec.details}\n` : "";
  return `${commandUsage(command)}\n\n${spec.summary}\n${details}`;
}

export async function main(io: Io, argv: readonly string[]): Promise<number> {
  const args = [...argv];
  const extracted = extractRoot(args);
  if (extracted.error !== undefined) {
    io.err(`delivery-kit: ${extracted.error}\n${USAGE}Hint: Use --root DIR or --root=DIR once.\n`);
    return EXIT_USAGE;
  }
  const root = extracted.root ?? io.env.DELIVERY_KIT_ROOT ?? io.cwd;
  const [word] = args;
  if (word === "runner" && args.length === 2 && args[1] === "--help") {
    io.out(RUNNER_USAGE);
    return EXIT_OK;
  }
  if (word === "help" || word === "--help") {
    const topic = word === "help" ? args.slice(1) : [];
    const command = commandOf(topic);
    if (topic.length === 1 && topic[0] === "runner") {
      io.out(RUNNER_USAGE);
    } else if (command && command.rest.length === 0) {
      io.out(commandHelp(command.command));
    } else {
      io.out(USAGE);
    }
    return EXIT_OK;
  }
  if (word === "--version") {
    io.out(`${VERSION}\n`);
    return EXIT_OK;
  }
  const found = commandOf(args);
  if (found === undefined) {
    io.err(`${USAGE}Hint: Run delivery-kit --help for available commands.\n`);
    return EXIT_USAGE;
  }
  const { command, rest } = found;
  if (rest.length === 1 && rest[0] === "--help") {
    io.out(commandHelp(command));
    return EXIT_OK;
  }
  let code: number;
  try {
    if (
      lstatSync(join(root, ".coordination-kit/delivery-kit-admission.json"), {
        throwIfNoEntry: false,
      })
    ) {
      throw new Error(
        "Selected Delivery Kit admission pin remains; complete offline retirement first",
      );
    }
    code = await HANDLERS[command](io, root, rest);
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    if (command === "run" || command === "runner run") {
      // The resident command handles argument errors before starting the runner.
      return EXIT_USAGE;
    }
    code = EXIT_USAGE;
  }
  if (code === EXIT_USAGE) {
    io.err(`Hint: Run delivery-kit ${command} --help for accepted syntax.\n`);
  }
  return code;
}
