// delivery-kit command dispatcher. Every command is one verb; app commands take APP positionals,
// Coordination Kit app IDs, and the runner commands act on the root's one runner. The global
// options --root, --format, -h and --help go anywhere before --. The Coordination Kit root is
// --root, else a nonempty COORDINATION_KIT_ROOT, else the working directory, as the
// coordination-kit CLI resolves it.
import { check } from "./commands/check.ts";
import { pause, resume } from "./commands/control.ts";
import { deliver } from "./commands/deliver.ts";
import { run } from "./commands/run.ts";
import { type Command, commandUsage, SPECS, synopsis } from "./commands/spec.ts";
import { status } from "./commands/status.ts";
import { start, stop } from "./commands/supervise.ts";
import { renderText } from "./commands/text.ts";
import { distSha256, VERSION } from "./compatibility.ts";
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
  "usage: delivery-kit COMMAND [APP...] [options] [--root DIR] [--format json|text]",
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
  "  help [COMMAND]    print this text, or command help",
  "  --version         print the version",
  "  --version --json  print {schema, version, distSha256} as one JSON line",
  "",
  "Global options, anywhere before --:",
  "  --root DIR          the Coordination Kit root",
  "  --format json|text  json (the default) or a short text rendering for people",
  "  -h, --help          print help for the command given, or this text",
  "",
  "APP is a Coordination Kit app ID whose checkout, from coordination-kit role list,",
  "holds delivery-kit.json. One runner per Coordination Kit root runs every such app.",
  "The default root is COORDINATION_KIT_ROOT, then the working directory.",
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
/** The global options a command line gives before the option terminator. */
interface Globals {
  readonly root?: string;
  readonly format?: string;
  /** Whether `-h` or `--help` is given. */
  readonly help: boolean;
  /** The first problem with `--root` or `--format`. */
  readonly error?: string;
}

const VALUE_OPTIONS = { format: "json or text", root: "a directory" } as const;
const FORMATS = ["json", "text"];

/** The value option a token names, if any, and whether its value is the next token. */
function valueOption(
  token: string,
): { name: keyof typeof VALUE_OPTIONS; separate: boolean } | undefined {
  for (const name of Object.keys(VALUE_OPTIONS) as (keyof typeof VALUE_OPTIONS)[]) {
    if (token === `--${name}` || token.startsWith(`--${name}=`)) {
      return { name, separate: token === `--${name}` };
    }
  }
  return undefined;
}

/** Remove the global options before the option terminator from `args` and return them. */
function extractGlobals(args: string[]): Globals {
  const values: Partial<Record<keyof typeof VALUE_OPTIONS, string>> = {};
  let help = false;
  let error: string | undefined;
  for (let at = 0; at < args.length; at++) {
    const token = args[at]!;
    if (token === "--") {
      break;
    }
    if (token === "-h" || token === "--help") {
      help = true;
      args.splice(at--, 1);
      continue;
    }
    const option = valueOption(token);
    if (option === undefined) {
      continue;
    }
    const { name, separate } = option;
    const value = separate ? args[at + 1] : token.slice(`--${name}=`.length);
    const usable =
      value !== undefined &&
      value !== "" &&
      !(separate && (value.startsWith("--") || value === "-h"));
    args.splice(at--, separate && usable ? 2 : 1);
    if (error !== undefined) {
      continue;
    }
    if (values[name] !== undefined) {
      error = `--${name} is given more than once`;
    } else if (!usable) {
      error = `--${name} needs ${VALUE_OPTIONS[name]}`;
    } else if (name === "format" && !FORMATS.includes(value)) {
      error = `--format must be json or text, not ${value}`;
    } else {
      values[name] = value;
    }
  }
  return {
    ...(values.root === undefined ? {} : { root: values.root }),
    ...(values.format === undefined ? {} : { format: values.format }),
    ...(error === undefined ? {} : { error }),
    help,
  };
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

/** The one-line hint after a usage error: the command's help, or the general help. */
function hint(command: Command | undefined): string {
  return `Hint: run delivery-kit ${command === undefined ? "" : `${command} `}--help\n`;
}

function usageError(io: Io, command: Command | undefined, problem: string): number {
  io.err(`delivery-kit: ${problem}\n${hint(command)}`);
  return EXIT_USAGE;
}

/**
 * Print help: `topic` names the command, or is empty for the general help. From the `help` verb
 * the topic is every word after it; from `-h` or `--help` it is the first word only.
 */
function printHelp(io: Io, topic: readonly string[], verb: boolean): number {
  if (topic.length === 0) {
    io.out(USAGE);
    return EXIT_OK;
  }
  const found = commandOf(topic);
  if (found === undefined) {
    const problem = verb ? `unknown help topic: ${topic[0]}` : `unknown command: ${topic[0]}`;
    return usageError(io, undefined, problem);
  }
  if (verb && found.rest.length > 0) {
    return usageError(io, undefined, `help takes one COMMAND, not: ${topic.join(" ")}`);
  }
  io.out(commandHelp(found.command));
  return EXIT_OK;
}

function printVersion(io: Io, args: readonly string[]): number {
  const [format, extra] = args;
  if (format === undefined) {
    io.out(`${VERSION}\n`);
    return EXIT_OK;
  }
  if (format !== "--json" || extra !== undefined) {
    const unexpected = (format === "--json" ? extra : format) ?? "";
    return usageError(io, undefined, `unexpected argument: ${unexpected}`);
  }
  let digest: string;
  try {
    digest = distSha256(VERSION, io.entry);
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  // The identity leads with its schema, then the version and the bundle digest.
  io.out(`{"schema": 1, "version": ${dumpsJson(VERSION)}, "distSha256": ${dumpsJson(digest)}}\n`);
  return EXIT_OK;
}

export async function main(io: Io, argv: readonly string[]): Promise<number> {
  const args = [...argv];
  const globals = extractGlobals(args);
  const [word] = args;
  if (word === "help") {
    return printHelp(io, args.slice(1), true);
  }
  if (globals.help) {
    return printHelp(io, word === undefined || word.startsWith("-") ? [] : [word], false);
  }
  if (globals.error !== undefined) {
    return usageError(io, commandOf(args)?.command, globals.error);
  }
  if (word === "--version") {
    return printVersion(io, args.slice(1));
  }
  const found = commandOf(args);
  if (found === undefined) {
    return usageError(
      io,
      undefined,
      word === undefined ? "a command is required" : `unknown command: ${word}`,
    );
  }
  const { command, rest } = found;
  const root = coordinationRoot(io.env, io.cwd, globals.root);
  const out =
    globals.format === "text" ? (text: string) => io.out(renderText(command, text)) : io.out;
  let code: number;
  try {
    code = await HANDLERS[command]({ ...io, out }, root, rest);
  } catch (error) {
    // Handlers report usage errors themselves; anything thrown is a runtime error.
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  if (code === EXIT_USAGE) {
    io.err(hint(command));
  }
  return code;
}
