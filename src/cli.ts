// delivery-kit command dispatcher. Every command is one verb; app commands take an APP positional,
// the Coordination Kit app ID, and the runner commands act on the root's one runner. The
// Coordination Kit root is --root, else a nonempty COORDINATION_KIT_ROOT, else the working
// directory, as the coordination-kit CLI resolves it.
import { check } from "./commands/check.ts";
import { pause, resume } from "./commands/control.ts";
import { deliver } from "./commands/deliver.ts";
import { run } from "./commands/run.ts";
import { type Command, commandUsage, SPECS, synopsis } from "./commands/spec.ts";
import { status } from "./commands/status.ts";
import { start, stop } from "./commands/supervise.ts";
import { VERSION } from "./compatibility.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler, type Io } from "./lib/cli.ts";
import { coordinationRoot } from "./lib/coordination.ts";
import { dumpsJson } from "./lib/json.ts";
import { errorMessage } from "./lib/values.ts";
const APP_COMMANDS = ["status", "check", "deliver", "pause", "resume"] as const;
const RUNNER_COMMANDS = ["start", "stop"] as const;

function commandLines(commands: readonly Command[]): string[] {
  return commands.flatMap((command) => [
    `  ${synopsis(command)}`,
    `      ${SPECS[command].summary}`,
  ]);
}

/** Help text, generated from each command's parser options. */
export const USAGE = [
  "usage: delivery-kit COMMAND [APP] [options] [--root DIR]",
  "",
  "App operations:",
  ...commandLines(APP_COMMANDS),
  "",
  "Runner supervision:",
  ...commandLines(RUNNER_COMMANDS),
  "",
  "Foreground runner:",
  ...commandLines(["run"]),
  "",
  "  help, --help      print this text",
  "  help COMMAND      print command help",
  "  COMMAND --help    print command help",
  "  --version         print the version",
  "  --version --json  print the version as one JSON line",
  "",
  "APP is a Coordination Kit app ID whose checkout, from coordination-kit role list,",
  "holds delivery-kit.json. One runner per Coordination Kit root runs every such app.",
  "Set the Coordination Kit root once with --root DIR or --root=DIR before --.",
  "The default is COORDINATION_KIT_ROOT, then the working directory.",
  "",
].join("\n");
const HANDLERS: Readonly<Record<Command, Handler>> = {
  check,
  deliver,
  pause,
  resume,
  run,
  start,
  status,
  stop,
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
/** The command a line names: its first word. */
function commandOf(args: readonly string[]):
  | {
      command: Command;
      rest: string[];
    }
  | undefined {
  const [first = ""] = args;
  return isCommand(first) ? { command: first, rest: args.slice(1) } : undefined;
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
  const root = coordinationRoot(io.env, io.cwd, extracted.root);
  const [word] = args;
  if (word === "help" || word === "--help") {
    const topic = word === "help" ? args.slice(1) : [];
    if (topic.length === 0) {
      io.out(USAGE);
      return EXIT_OK;
    }
    const command = commandOf(topic);
    if (command === undefined || command.rest.length > 0) {
      const problem =
        command === undefined
          ? `unknown help topic: ${topic[0]}`
          : `help takes one COMMAND, not: ${topic.join(" ")}`;
      io.err(
        `delivery-kit: ${problem}\n${USAGE}Hint: Run delivery-kit --help for available commands.\n`,
      );
      return EXIT_USAGE;
    }
    io.out(commandHelp(command.command));
    return EXIT_OK;
  }
  if (word === "--version") {
    const [, format, extra] = args;
    if (format === undefined) {
      io.out(`${VERSION}\n`);
      return EXIT_OK;
    }
    if (format === "--json" && extra === undefined) {
      io.out(`${dumpsJson({ version: VERSION })}\n`);
      return EXIT_OK;
    }
    const unexpected = (format === "--json" ? extra : format) ?? "";
    io.err(
      `delivery-kit: unexpected argument: ${unexpected}\n${USAGE}Hint: Use --version or --version --json.\n`,
    );
    return EXIT_USAGE;
  }
  const found = commandOf(args);
  if (found === undefined) {
    const problem = word === undefined ? "a command is required" : `unknown command: ${word}`;
    io.err(
      `delivery-kit: ${problem}\n${USAGE}Hint: Run delivery-kit --help for available commands.\n`,
    );
    return EXIT_USAGE;
  }
  const { command, rest } = found;
  if (rest.length === 1 && rest[0] === "--help") {
    io.out(commandHelp(command));
    return EXIT_OK;
  }
  let code: number;
  try {
    code = await HANDLERS[command](io, root, rest);
  } catch (error) {
    // Handlers report usage errors themselves; anything thrown is a runtime error.
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  if (code === EXIT_USAGE) {
    io.err(`Hint: Run delivery-kit ${command} --help for accepted syntax.\n`);
  }
  return code;
}
