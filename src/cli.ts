// delivery-kit command dispatcher. `status` and `check` are top-level verbs that take APP
// positionals, Coordination Kit app IDs; the per-app delivery actions are
// `delivery ship|show|pause|resume|recheck APP`, and the runner commands are
// `runner start|stop|run` and act on the root's one runner. The global options --root, --format,
// -h and --help go anywhere before --. The Coordination Kit root is --root, else a nonempty
// COORDINATION_KIT_ROOT, else the working directory, as the coordination-kit CLI resolves it.
import { check } from "./commands/check.ts";
import { recheck } from "./commands/ci.ts";
import { pause, resume } from "./commands/control.ts";
import { ship } from "./commands/deliver.ts";
import { run } from "./commands/run.ts";
import { show } from "./commands/show.ts";
import { type Command, commandUsage, SPECS, synopsis } from "./commands/spec.ts";
import { status } from "./commands/status.ts";
import { start, stop } from "./commands/supervise.ts";
import { renderText } from "./commands/text.ts";
import { distSha256, VERSION } from "./compatibility.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler, type Io } from "./lib/cli.ts";
import { coordinationRoot } from "./lib/coordination.ts";
import { sortedJson } from "./lib/json.ts";
import { errorMessage } from "./lib/values.ts";
const APP_COMMANDS = ["status", "check"] as const;
const DELIVERY_COMMANDS = [
  "delivery ship",
  "delivery show",
  "delivery pause",
  "delivery resume",
  "delivery recheck",
] as const;
const RUNNER_COMMANDS = ["runner start", "runner stop", "runner run"] as const;
/** The nouns whose commands are the noun and a verb: the commands and their verbs as text. */
const NOUNS: Readonly<Record<string, { commands: readonly Command[]; verbs: string }>> = {
  delivery: { commands: DELIVERY_COMMANDS, verbs: "ship, show, pause, resume or recheck" },
  runner: { commands: RUNNER_COMMANDS, verbs: "start, stop or run" },
};

function isNoun(word: string | undefined): word is string {
  return word !== undefined && Object.hasOwn(NOUNS, word);
}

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
  "Delivery:",
  ...commandLines(DELIVERY_COMMANDS),
  "",
  "Runner:",
  ...commandLines(RUNNER_COMMANDS),
  "",
  "  help [COMMAND]            print this text, or command help",
  "  --version                 print the version",
  "  --version --format json   print {schema, version, distSha256} as one JSON line",
  "  --version --json          the same",
  "",
  "Global options, anywhere before --:",
  "  --root DIR          the Coordination Kit root",
  "  --format json|text  text (the default) or the documented JSON, for tools",
  "  -h, --help          print help for the command given, or this text",
  "",
  "APP is a Coordination Kit app ID whose checkout, from coordination-kit crew list,",
  "holds delivery-kit.json. One runner per Coordination Kit root runs every such app.",
  "The default root is COORDINATION_KIT_ROOT, then the working directory.",
  "",
].join("\n");
const HANDLERS: Readonly<Record<Command, Handler>> = {
  check,
  "delivery pause": pause,
  "delivery recheck": recheck,
  "delivery resume": resume,
  "delivery ship": ship,
  "delivery show": show,
  "runner run": run,
  "runner start": start,
  "runner stop": stop,
  status,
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
/** The command a line names: its first word, or a noun and the verb after it. */
function commandOf(args: readonly string[]):
  | {
      command: Command;
      rest: string[];
    }
  | undefined {
  const [first = "", second = ""] = args;
  const noun = isNoun(first);
  const name = noun ? `${first} ${second}` : first;
  return isCommand(name) ? { command: name, rest: args.slice(noun ? 2 : 1) } : undefined;
}

/** The problem with a line that names no command. */
function unknownCommand(args: readonly string[], noun: string): string {
  const [first, second] = args;
  if (first === undefined) {
    return "a command is required";
  }
  if (!isNoun(first)) {
    return `unknown ${noun}: ${first}`;
  }
  return second === undefined || second.startsWith("-")
    ? `${first} requires a verb: ${NOUNS[first]?.verbs ?? ""}`
    : `unknown ${noun}: ${first} ${second}`;
}
function commandHelp(command: Command): string {
  const spec = SPECS[command];
  const details = "details" in spec ? `\n${spec.details}\n` : "";
  return `${commandUsage(command)}\n\n${spec.summary}\n${details}`;
}

/** The one-line hint after a usage error: the command's or noun's help, or the general help. */
function hint(command: string | undefined): string {
  return `Hint: run delivery-kit ${command === undefined ? "" : `${command} `}--help\n`;
}

function usageError(io: Io, command: string | undefined, problem: string): number {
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
    const [noun] = topic;
    if (isNoun(noun) && (topic.length === 1 || !verb)) {
      io.out(`${commandLines(NOUNS[noun]?.commands ?? []).join("\n")}\n`);
      return EXIT_OK;
    }
    return usageError(io, undefined, unknownCommand(topic, verb ? "help topic" : "command"));
  }
  if (verb && found.rest.length > 0) {
    return usageError(io, undefined, `help takes one COMMAND, not: ${topic.join(" ")}`);
  }
  io.out(commandHelp(found.command));
  return EXIT_OK;
}

/** Print the version: as JSON with `--json` or `--format json`, otherwise as plain text. */
function printVersion(io: Io, args: readonly string[], format: string | undefined): number {
  const unexpected = args.find((arg, index) => arg !== "--json" || index > 0);
  if (unexpected !== undefined) {
    return usageError(io, undefined, `unexpected argument: ${unexpected}`);
  }
  if (args[0] === "--json" && format === "text") {
    return usageError(io, undefined, "--json conflicts with --format text");
  }
  if (args[0] === undefined && format !== "json") {
    io.out(`${VERSION}\n`);
    return EXIT_OK;
  }
  let digest: string;
  try {
    digest = distSha256(VERSION, io.entry);
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  io.out(`${sortedJson({ distSha256: digest, schema: 1, version: VERSION })}\n`);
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
    return printHelp(io, word === undefined || word.startsWith("-") ? [] : args, false);
  }
  if (globals.error !== undefined) {
    return usageError(io, commandOf(args)?.command, globals.error);
  }
  if (word === "--version") {
    return printVersion(io, args.slice(1), globals.format);
  }
  const found = commandOf(args);
  if (found === undefined) {
    return usageError(io, isNoun(word) ? word : undefined, unknownCommand(args, "command"));
  }
  const { command, rest } = found;
  const root = coordinationRoot(io.env, io.cwd, globals.root);
  const out =
    globals.format === "json" ? io.out : (text: string) => io.out(renderText(command, text));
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
