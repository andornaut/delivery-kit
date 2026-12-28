// delivery-kit command dispatcher. `status` and `check` are top-level verbs that take PROJECT
// positionals, Coordination Kit project IDs; the per-project delivery actions are
// `delivery ship|show|pause|resume|recheck PROJECT`, and the runner commands are
// `runner start|stop|run|service` and act on the workspace's one runner. `completion bash|suggest` serve
// the shell. The global options go anywhere before --. The dispatcher renders JSON results as text
// unless --format is json and prints errors thrown by handlers. When stderr is attached to the
// journal, `runner run` logs its own errors except for usage errors.
import { check } from "./commands/check.ts";
import { recheck } from "./commands/ci.ts";
import { completionBash, completionSuggest } from "./commands/completion.ts";
import { pause, resume } from "./commands/control.ts";
import { ship } from "./commands/deliver.ts";
import { parseAndOpen, parseCommandArgs } from "./commands/project.ts";
import { run } from "./commands/run.ts";
import { show } from "./commands/show.ts";
import {
  type Command,
  commandOf,
  commandUsage,
  SPECS,
  synopsis,
  WORKSPACE_OPTION,
} from "./commands/spec.ts";
import { status } from "./commands/status.ts";
import { service, start, stop } from "./commands/supervise.ts";
import { renderText } from "./commands/text.ts";
import { distSha256, otherPinnedCli, VERSION } from "./compatibility.ts";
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
import { WorkspaceSearch } from "./lib/coordination.ts";
import { sortedJson } from "./lib/json.ts";
import { naming, problemLine, ProblemsError, Refusal, refusalText } from "./lib/problems.ts";
import { errorMessage } from "./lib/values.ts";
const PROJECT_COMMANDS = ["status", "check"] as const;
const DELIVERY_COMMANDS = [
  "delivery ship",
  "delivery show",
  "delivery pause",
  "delivery resume",
  "delivery recheck",
] as const;
const RUNNER_COMMANDS = ["runner start", "runner stop", "runner run", "runner service"] as const;
const COMPLETION_COMMANDS = ["completion bash", "completion suggest"] as const;
/** The nouns whose commands are the noun and a verb: the commands and their verbs as text. */
const NOUNS: Readonly<Record<string, { commands: readonly Command[]; verbs: string }>> = {
  completion: { commands: COMPLETION_COMMANDS, verbs: "bash or suggest" },
  delivery: { commands: DELIVERY_COMMANDS, verbs: "ship, show, pause, resume or recheck" },
  runner: { commands: RUNNER_COMMANDS, verbs: "start, stop, run or service" },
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
  "Shell completion:",
  ...commandLines(COMPLETION_COMMANDS),
  "",
  "  help [COMMAND]      print this text, or command help",
  "",
  "Global options, anywhere before --:",
  `  ${`--${WORKSPACE_OPTION} DIR`.padEnd(20)}The workspace; else COORDINATION_KIT_WORKSPACE, else the one of the`,
  "                      working directory, else the one that has PROJECT. A linked worktree",
  "                      means its repository's primary checkout.",
  "  --format text|json  Text by default; JSON for programs.",
  "  -h, --help          The help of the command or topic the other words name.",
  "  --version           The version; with --format json, {schema, version, distSha256}.",
  "",
  "PROJECT is a Coordination Kit project ID whose checkout, from coordination-kit session list,",
  "holds delivery-kit.json. One runner per workspace runs every such project.",
  "",
].join("\n");
const HANDLERS: Readonly<Record<Command, Handler>> = {
  check,
  "completion bash": completionBash,
  "completion suggest": completionSuggest,
  "delivery pause": pause,
  "delivery recheck": recheck,
  "delivery resume": resume,
  "delivery ship": ship,
  "delivery show": show,
  "runner run": run,
  "runner service": service,
  "runner start": start,
  "runner stop": stop,
  status,
};
/** The global options a command line gives before the option terminator. */
interface Globals {
  readonly workspace?: string;
  readonly format?: string;
  /** Whether `-h` or `--help` is given. */
  readonly help: boolean;
  readonly version: boolean;
  /** The first problem with `--workspace` or `--format`. */
  readonly error?: string;
}

const VALUE_OPTIONS = [WORKSPACE_OPTION, "format"] as const;

/**
 * Remove the global options before the option terminator from `args` and return them.
 */
function extractGlobals(args: string[]): Globals {
  const values: Partial<Record<(typeof VALUE_OPTIONS)[number], string>> = {};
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
    const flag = optionName(token);
    const name = VALUE_OPTIONS.find((option) => flag === `--${option}`);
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
  const workspace = values[WORKSPACE_OPTION];
  return {
    ...(error === undefined ? {} : { error }),
    ...(values.format === undefined ? {} : { format: values.format }),
    help,
    ...(workspace === undefined ? {} : { workspace }),
    version,
  };
}

/** The name of an option token: the text before `=`, or a dash and one letter; never a value. */
function optionName(token: string): string {
  return token.startsWith("--") ? token.split("=", 1)[0]! : token.slice(0, 2);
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

/** The `help` verb rejects trailing arguments. Help flags ignore them after a recognised command. */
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

/** The one project that a command line names. */
function namedProject(command: Command, args: string[]): string | undefined {
  try {
    return parseCommandArgs(command, args).project;
  } catch {
    return undefined;
  }
}

/**
 * Print what a command threw and return its exit code. A refusal is text, or the last stderr line
 * as JSON with `--format json`; everything else is text in both formats. Each names the project, or
 * else the workspace.
 */
function failure(
  io: Io,
  { command, rest }: { readonly command: Command; readonly rest: string[] },
  workspace: string | undefined,
  error: unknown,
): number {
  if (error instanceof UsageError) {
    return usageError(io, command, error.message);
  }
  const project = namedProject(command, rest);
  const owner = project ?? workspace;
  if (error instanceof Refusal) {
    const { code, reason, subject } = error;
    if (io.format === "json") {
      const about = { ...(project && { project }), ...(workspace && { workspace }), ...subject };
      const why = reason === undefined ? {} : { reason };
      io.err(`${sortedJson({ ...about, error: code, ...why })}\n`);
      return EXIT_REFUSED;
    }
  }
  const text = error instanceof Refusal ? refusalText(error) : errorMessage(error);
  io.err(
    error instanceof ProblemsError
      ? error.problems.map((problem) => `${problemLine("error", owner ?? "", problem)}\n`).join("")
      : `delivery-kit: ${owner === undefined ? text : naming(owner, text)}\n`,
  );
  return error instanceof Refusal ? EXIT_REFUSED : EXIT_INVALID;
}

/** The workspace search of a command line. */
export const searchOf = (
  { cwd, env }: Pick<Io, "cwd" | "env">,
  argv: readonly string[],
): WorkspaceSearch => new WorkspaceSearch(env, cwd, extractGlobals([...argv]).workspace);

/** Commands of the copy that was called: a Tab runs no code of the folder it is pressed in. */
const NEVER_PINNED: ReadonlySet<Command> = new Set(["completion bash", "completion suggest"]);

/** The CLI to hand over to, and the folder of its workspace when the search found it. */
interface PinnedCli {
  readonly cli: string;
  readonly workspace?: string;
}

/**
 * The CLI that the workspace of `argv` pins in its `node_modules`, when it is another copy than `entry`,
 * the one that runs, so that a kit on PATH hands over to it. The copy in the working directory comes before
 * a search, which it makes itself. Undefined without one, for completion, and for what `main` reports: bad
 * options, or a workspace that is not found.
 */
export function pinnedCli(
  entry: string,
  argv: readonly string[],
  search: WorkspaceSearch,
): PinnedCli | undefined {
  const args = [...argv];
  const { error, help, version } = extractGlobals(args);
  const found = commandOf(args);
  if (error !== undefined || (found !== undefined && NEVER_PINNED.has(found.command))) {
    return undefined;
  }
  const own = otherPinnedCli(entry, search.folder);
  if (own !== undefined) {
    return { cli: own };
  }
  const settled = search.named !== undefined || help || version;
  if (settled || found === undefined || found.command === "runner run") {
    return undefined;
  }
  try {
    const { workspace } = parseAndOpen(search, found.command, found.rest).listing;
    const cli = otherPinnedCli(entry, workspace);
    return cli === undefined ? undefined : { cli, workspace };
  } catch {
    return undefined;
  }
}

export async function main(
  io: Omit<Io, "format">,
  argv: readonly string[],
  search: WorkspaceSearch = searchOf(io, argv),
): Promise<number> {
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
  const out = format === "json" ? io.out : (text: string) => io.out(renderText(command, text));
  const context: Io = { ...io, format, out };
  try {
    return await HANDLERS[command](context, search, rest);
  } catch (error) {
    return failure(context, found, search.workspace, error);
  }
}
