// delivery-kit command dispatcher. `status` and `check` are top-level verbs that take PROJECT
// positionals, Coordination Kit project IDs; the per-project delivery actions are
// `delivery ship|show|pause|resume|recheck PROJECT`, and the runner commands are
// `runner start|stop|run|unit` and act on the root's one runner. The global options go anywhere before
// --. Handlers write JSON results, printed here as text unless --format is json, and throw what
// they cannot do: this module is the one owner of how a refusal or failure is printed.
import { realpathSync } from "node:fs";
import { join } from "node:path";

import { check } from "./commands/check.ts";
import { recheck } from "./commands/ci.ts";
import { pause, resume } from "./commands/control.ts";
import { ship } from "./commands/deliver.ts";
import { run } from "./commands/run.ts";
import { show } from "./commands/show.ts";
import { type Command, commandUsage, SPECS, synopsis } from "./commands/spec.ts";
import { status } from "./commands/status.ts";
import { start, stop, unit } from "./commands/supervise.ts";
import { renderText } from "./commands/text.ts";
import { distSha256, PACKAGE, VERSION } from "./compatibility.ts";
import {
  EXIT_INVALID,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_USAGE,
  type Handler,
  type Io,
  type OutputFormat,
  UsageError,
} from "./lib/cli.ts";
import { coordinationRoot } from "./lib/coordination.ts";
import { sortedJson } from "./lib/json.ts";
import { problemLine, ProblemsError, Refusal } from "./lib/problems.ts";
import { errorMessage } from "./lib/values.ts";
const PROJECT_COMMANDS = ["status", "check"] as const;
const DELIVERY_COMMANDS = [
  "delivery ship",
  "delivery show",
  "delivery pause",
  "delivery resume",
  "delivery recheck",
] as const;
const RUNNER_COMMANDS = ["runner start", "runner stop", "runner run", "runner unit"] as const;
/** The nouns whose commands are the noun and a verb: the commands and their verbs as text. */
const NOUNS: Readonly<Record<string, { commands: readonly Command[]; verbs: string }>> = {
  delivery: { commands: DELIVERY_COMMANDS, verbs: "ship, show, pause, resume or recheck" },
  runner: { commands: RUNNER_COMMANDS, verbs: "start, stop, run or unit" },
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
  "usage: delivery-kit [GLOBAL] COMMAND [PROJECT...] [options]",
  "",
  "Project operations:",
  ...commandLines(PROJECT_COMMANDS),
  "",
  "Delivery:",
  ...commandLines(DELIVERY_COMMANDS),
  "",
  "Runner:",
  ...commandLines(RUNNER_COMMANDS),
  "",
  "  help [COMMAND]      print this text, or command help",
  "",
  "Global options, anywhere before --:",
  "  --root DIR          The root; else COORDINATION_KIT_ROOT, else the working directory. A linked",
  "                      worktree means its repository's primary checkout.",
  "  --format text|json  Text by default; JSON for programs.",
  "  -h, --help          The help of the command or topic the other words name.",
  "  --version           The version; with --format json, {schema, version, distSha256}.",
  "",
  "PROJECT is a Coordination Kit project ID whose checkout, from coordination-kit session list,",
  "holds delivery-kit.json. One runner per Coordination Kit root runs every such project.",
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
  "runner unit": unit,
  status,
};
/** The global options a command line gives before the option terminator. */
interface Globals {
  readonly root?: string;
  readonly format?: string;
  /** Whether `-h` or `--help` is given. */
  readonly help: boolean;
  readonly version: boolean;
  /** The first problem with `--root` or `--format`. */
  readonly error?: string;
}

const VALUE_OPTIONS = ["root", "format"] as const;

/** Remove the global options before the option terminator from `args` and return them. */
function extractGlobals(args: string[]): Globals {
  const values: { root?: string; format?: string } = {};
  let help = false;
  let version = false;
  let error: string | undefined;
  for (let at = 0; at < args.length; at++) {
    const token = args[at]!;
    if (token === "--") {
      break;
    }
    if (token === "-h" || token === "--help" || token === "--version") {
      help ||= token !== "--version";
      version ||= token === "--version";
      args.splice(at--, 1);
      continue;
    }
    const name = VALUE_OPTIONS.find((option) => optionName(token) === `--${option}`);
    if (name === undefined) {
      continue;
    }
    const separate = token === `--${name}`;
    const value = separate ? args[at + 1] : token.slice(`--${name}=`.length);
    const usable =
      value !== undefined &&
      value !== "" &&
      !(separate && (value.startsWith("--") || value === "-h"));
    args.splice(at--, separate && usable ? 2 : 1);
    if (values[name] !== undefined) {
      error ??= `--${name} is given more than once`;
    } else if (!usable) {
      error ??= `--${name} needs a value`;
    } else if (name === "format" && value !== "json" && value !== "text") {
      error ??= "--format must be text or json";
    } else {
      values[name] = value;
    }
  }
  return { ...values, ...(error === undefined ? {} : { error }), help, version };
}

/** The name of an option token: the text before `=`, or a dash and one letter; never a value. */
function optionName(token: string): string {
  return token.startsWith("--") ? token.split("=", 1)[0]! : token.slice(0, 2);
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
function unknownCommand(args: readonly string[]): string {
  const [first, second] = args;
  if (first === undefined) {
    return "COMMAND is required";
  }
  if (first.startsWith("-") && first !== "--") {
    return `unknown option ${optionName(first)}`;
  }
  if (!isNoun(first)) {
    return `unknown command ${JSON.stringify(first)}`;
  }
  return second === undefined || second.startsWith("-")
    ? `${first} requires a verb: ${NOUNS[first]?.verbs ?? ""}`
    : `unknown command ${JSON.stringify(`${first} ${second}`)}`;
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

type Output = Pick<Io, "err" | "out">;

function usageError(io: Output, command: string | undefined, problem: string): number {
  io.err(`delivery-kit: ${problem}\n${hint(command)}`);
  return EXIT_USAGE;
}

/**
 * Print help: `topic` names the command, or is empty for the general help. From the `help` verb
 * the topic is every word after it; from `-h` or `--help` it is the first word only.
 */
function printHelp(io: Output, topic: readonly string[], verb: boolean): number {
  if (topic.length === 0) {
    io.out(USAGE);
    return EXIT_OK;
  }
  const found = commandOf(topic);
  if (found === undefined) {
    const [noun] = topic;
    if (isNoun(noun) && (topic.length === 1 || !verb)) {
      const lines = commandLines(NOUNS[noun]?.commands ?? []);
      io.out(`usage: delivery-kit ${noun} VERB [options]\n\n${lines.join("\n")}\n`);
      return EXIT_OK;
    }
    return usageError(io, undefined, unknownCommand(topic));
  }
  if (verb && found.rest.length > 0) {
    return usageError(io, undefined, "help takes one COMMAND");
  }
  io.out(commandHelp(found.command));
  return EXIT_OK;
}

/** Print the version, as JSON with `--format json`. Words that name a command are ignored. */
function printVersion(
  io: Output & Pick<Io, "entry">,
  args: readonly string[],
  format: OutputFormat,
): number {
  const option = args.find((arg) => arg.startsWith("-"));
  if (option !== undefined) {
    return usageError(io, undefined, `unknown option ${optionName(option)}`);
  }
  const noun = args.length === 1 && isNoun(args[0]);
  if (args.length > 0 && !noun && commandOf(args) === undefined) {
    return usageError(io, undefined, unknownCommand(args));
  }
  if (format === "text") {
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

/**
 * Print what a command threw and return its exit code. A refusal is text, or the last stderr line
 * as JSON with `--format json`; everything else is text in both formats.
 */
function failure(io: Io, command: Command, root: string, error: unknown): number {
  if (error instanceof UsageError) {
    return usageError(io, command, error.message);
  }
  if (error instanceof Refusal) {
    const { code, reason, subject } = error;
    const json = { ...subject, error: code, ...(reason === undefined ? {} : { reason }) };
    const text = `delivery-kit: ${reason === undefined ? code : `${reason} (${code})`}`;
    io.err(`${io.format === "json" ? sortedJson(json) : text}\n`);
    return EXIT_REFUSED;
  }
  io.err(
    error instanceof ProblemsError
      ? error.problems.map((problem) => `${problemLine("error", root, problem)}\n`).join("")
      : `delivery-kit: ${errorMessage(error)}\n`,
  );
  return EXIT_INVALID;
}

/**
 * The CLI installed in the `node_modules` of the root that `argv` names, when it is another copy
 * than `entry`, the one that runs. That copy is the version the root pins, so a kit on PATH hands
 * over to it. Undefined without one, and for bad options or an unreadable root, which `main`
 * reports.
 */
export function pinnedCli(
  { cwd, entry, env }: Pick<Io, "cwd" | "env"> & { readonly entry: string },
  argv: readonly string[],
): string | undefined {
  const { error, root } = extractGlobals([...argv]);
  if (error !== undefined) {
    return undefined;
  }
  try {
    const pinned = realpathSync.native(
      join(coordinationRoot(env, cwd, root), "node_modules", PACKAGE, "dist", "cli.js"),
    );
    return pinned === realpathSync.native(entry) ? undefined : pinned;
  } catch {
    return undefined;
  }
}

export async function main(io: Omit<Io, "format">, argv: readonly string[]): Promise<number> {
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
  const format = globals.format === "json" ? "json" : "text";
  if (globals.version) {
    return printVersion(io, args, format);
  }
  const found = commandOf(args);
  if (found === undefined) {
    return usageError(io, isNoun(word) ? word : undefined, unknownCommand(args));
  }
  const { command, rest } = found;
  const root = coordinationRoot(io.env, io.cwd, globals.root);
  const out =
    format === "json" ? io.out : (text: string) => io.out(renderText(command, root, text));
  const context: Io = { ...io, format, out };
  try {
    return await HANDLERS[command](context, root, rest);
  } catch (error) {
    return failure(context, command, root, error);
  }
}
