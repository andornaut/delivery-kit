// Delivery Kit command I/O, exit codes and usage formatting.
import type { ParseArgsConfig } from "node:util";

export const EXIT_OK = 0;
export const EXIT_INVALID = 1;
export const EXIT_USAGE = 2;
/** `run` refused to start because another runner holds runner.lock or loop.lock. */
export const EXIT_REFUSED = 3;

export interface Io {
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** The running entry file (dist/cli.js in a build); absent for in-process callers. */
  readonly entry?: string;
}

export type Handler = (io: Io, root: string, args: string[]) => number | Promise<number>;

type Options = NonNullable<ParseArgsConfig["options"]>;

export interface CommandSpec {
  readonly summary: string;
  readonly values?: Readonly<Record<string, string>>;
  readonly options: Options;
  /**
   * The accepted forms. Each lists the options it takes in help order; a trailing `?` marks one
   * as optional, and an upper-case token such as `ID` is a positional argument. Every option
   * appears in at least one form.
   */
  readonly forms: readonly (readonly string[])[];
}

function flag(placeholders: Readonly<Record<string, string>>, spec: CommandSpec, token: string) {
  // An upper-case token such as `ID` names a positional argument and prints as written.
  if (/^[A-Z][A-Z_]*$/.test(token)) {
    return token;
  }
  const optional = token.endsWith("?");
  const name = optional ? token.slice(0, -1) : token;
  const option = spec.options[name];
  if (option === undefined) {
    throw new Error(`help names an unknown option --${name}`);
  }
  const value =
    option.type === "string" ? ` ${spec.values?.[name] ?? placeholders[name] ?? "VALUE"}` : "";
  const text = `--${name}${value}${option.multiple === true ? " ..." : ""}`;
  return optional ? `[${text}]` : text;
}

/** One `COMMAND ...` line per accepted form; `placeholders` names each string option's value. */
export function formSynopsis(
  placeholders: Readonly<Record<string, string>>,
  command: string,
  spec: CommandSpec,
): string[] {
  return spec.forms.map((form) =>
    [command, ...form.map((token) => flag(placeholders, spec, token))].join(" "),
  );
}

/** The usage text a command prints with a usage error: one `BINARY ...` line per form. */
export function usageText(binary: string, lines: readonly string[]): string {
  return lines
    .map((line, index) => `${index === 0 ? "usage:" : "      "} ${binary} ${line}`)
    .join("\n");
}
