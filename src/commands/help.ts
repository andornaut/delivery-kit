// Help text, generated from each command's specification.
import { type Command, COMMANDS, commandUsage, SPECS, synopsis, WORKSPACE_OPTION } from "./spec.ts";

/** The commands of the general help, by heading. */
const SECTIONS: readonly (readonly [heading: string, commands: readonly Command[]])[] = [
  ["Workspace", ["status", "check"]],
  [
    "Delivery",
    ["delivery ship", "delivery show", "delivery pause", "delivery resume", "delivery recheck"],
  ],
  ["Runner", ["runner start", "runner stop", "runner run", "runner service"]],
  ["Shell completion", ["completion bash"]],
  ["Run by other programs, not by hand", ["workspace move", "completion suggest"]],
];

/** The commands that start with `noun`, in the order of the general help. */
function commandsOf(noun: string): readonly Command[] {
  return SECTIONS.flatMap(([, commands]) => commands).filter((command) =>
    command.startsWith(`${noun} `),
  );
}

const NOUNS: ReadonlySet<string> = new Set(
  COMMANDS.filter((command) => command.includes(" ")).map((command) => command.split(" ")[0]!),
);

export function isNoun(word: string | undefined): word is string {
  return word !== undefined && NOUNS.has(word);
}

/** The verbs of `noun`, such as `start, stop, run or service`. */
export function verbsOf(noun: string): string {
  const verbs = commandsOf(noun).map((command) => command.slice(noun.length + 1));
  const last = verbs.pop() ?? "";
  return verbs.length === 0 ? last : `${verbs.join(", ")} or ${last}`;
}

function commandLines(commands: readonly Command[]): string[] {
  return commands.flatMap((command) => [
    `  ${synopsis(command)}`,
    `      ${SPECS[command].summary}`,
  ]);
}

export const USAGE = [
  "usage: delivery-kit COMMAND [options]",
  "       delivery-kit help [COMMAND]",
  "",
  ...SECTIONS.flatMap(([heading, commands]) => [`${heading}:`, ...commandLines(commands), ""]),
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

export function nounHelp(noun: string): string {
  const lines = commandLines(commandsOf(noun));
  return `usage: delivery-kit ${noun} VERB [options]\n\n${lines.join("\n")}\n`;
}

export function commandHelp(command: Command): string {
  const { details, summary } = SPECS[command];
  return `${commandUsage(command)}\n\n${summary}\n\n${details}\n`;
}
