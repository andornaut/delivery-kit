// `completion bash` and `completion suggest`: what a person can type next. Commands, options and
// fixed values come from SPECS; a placeholder says which names of the root its value takes. It only
// reads, and a failed lookup gives no suggestions.
import { homedir } from "node:os";
import type { ParseArgsConfig } from "node:util";

import { gitSync } from "../lib/checkout.ts";
import { EXIT_OK, type Handler, type Io } from "../lib/cli.ts";
import { listProjects, openCoordinationKit, type ProjectListing } from "../lib/coordination.ts";
import { deliveryProjects, namedProject } from "../lib/project.ts";
import { BASH_SCRIPT, FILES } from "./completionScript.ts";
import { parseCommandArgs, REVISION } from "./project.ts";
import { type Command, commandOf, COMMANDS, GLOBAL_OPTIONS, ROOT_OPTION, SPECS } from "./spec.ts";

/** What a value is looked up by. */
interface Lookup {
  /** The projects of the root that the command would use. */
  readonly listing: () => ProjectListing;
  /** The positional arguments before the value. */
  readonly typed: readonly string[];
}

type Source = (lookup: Lookup) => readonly string[];

const nothing: Source = () => [];
const files: Source = () => [FILES];

/** What each placeholder of a value takes. */
const SOURCES: Readonly<Record<string, Source>> = {
  ADDRESS: ({ listing }) => {
    const { projects, roles } = listing();
    return [...new Set([...projects.map(({ project }) => project), ...roles])];
  },
  DIR: files,
  DURATION: nothing,
  FILE: files,
  PROJECT: ({ listing, typed }) =>
    deliveryProjects(listing())
      .map(({ id }) => id)
      .filter((id) => !typed.includes(id)),
  /** The local branches and tags of the project before it. */
  REV: ({ listing, typed: [project = ""] }) =>
    gitSync(namedProject(listing(), project).repo, [
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads",
      "refs/tags",
    ])
      .out.split("\n")
      .filter((name) => REVISION.test(name)),
  TEXT: nothing,
  WORD: nothing,
};

/** What `placeholder` takes, or undefined when nothing decides it. One such as `text|json` lists its values. */
export function sourceOf(placeholder: string): Source | undefined {
  return placeholder.includes("|") ? () => placeholder.split("|") : SOURCES[placeholder];
}

/** The placeholders of a command's option values, by option, and of its positional arguments. */
export function placeholdersOf(command: Command): {
  readonly options: ReadonlyMap<string, string>;
  readonly positionals: readonly string[];
} {
  const options = new Map<string, string>();
  const positionals: string[] = [];
  for (const [, option, value = ""] of SPECS[command].arguments.matchAll(
    /(?:--([a-z-]+) )?([A-Z]+)/gu,
  )) {
    if (option === undefined) {
      positionals.push(value);
    } else {
      options.set(option, value);
    }
  }
  return { options, positionals };
}

interface Arguments {
  /** The names of the options given, each with its last value. */
  readonly given: ReadonlyMap<string, string | undefined>;
  /** The option whose value the next word is. */
  readonly pending: string | undefined;
  readonly rest: readonly string[];
}

/**
 * Take the options of `args` for which `takesValue` answers, true for one with a value; the others stay in
 * `rest`, as does `--`, which ends the options.
 */
function takeOptions(
  args: readonly string[],
  takesValue: (name: string) => boolean | undefined,
): Arguments {
  const given = new Map<string, string | undefined>();
  const rest: string[] = [];
  let pending: string | undefined;
  for (const arg of args) {
    const [, name = "", value] = /^--([a-z-]+)(?:=(.*))?$/su.exec(arg) ?? [];
    const takes = rest.includes("--") ? undefined : takesValue(name);
    if (pending !== undefined) {
      given.set(pending, arg);
      pending = undefined;
    } else if (takes === undefined) {
      rest.push(arg);
    } else {
      given.set(name, value);
      pending = takes && value === undefined ? name : undefined;
    }
  }
  return { given, pending, rest };
}

const takeGlobals = (words: readonly string[]): Arguments =>
  takeOptions(words, (name) =>
    Object.hasOwn(GLOBAL_OPTIONS, name) ? GLOBAL_OPTIONS[name] !== null : undefined,
  );

/** The root option among the words that the arguments of `completion suggest` complete. */
export function typedRoot(args: readonly string[]): string | undefined {
  const [noun, verb, end, ...words] = args;
  return noun === "completion" && verb === "suggest" && end === "--"
    ? takeGlobals(words.slice(0, -1))
        .given.get(ROOT_OPTION)
        ?.replace(/^~(?=\/|$)/u, homedir)
    : undefined;
}

/** The command words that can follow `words`, without the command that only the script runs. */
function nextWords(words: readonly string[]): string[] {
  const next = COMMANDS.filter((command) => command !== "completion suggest")
    .map((command) => command.split(" "))
    .filter((path) => words.every((word, index) => word === path[index]))
    .flatMap((path) => path[words.length] ?? []);
  return [...new Set(next)];
}

/** What can follow `words`, of which the last is the word to complete. */
function suggestions(io: Io, root: string, words: readonly string[]): string[] {
  const word = words.at(-1) ?? "";
  const globals = takeGlobals(words.slice(0, -1));
  const found = commandOf(globals.rest);
  const { options, positionals } =
    found === undefined
      ? { options: new Map<string, string>(), positionals: [] }
      : placeholdersOf(found.command);
  const { given, pending, rest } = takeOptions(found?.rest ?? globals.rest, (name) =>
    options.has(name) ? true : undefined,
  );
  const ended = rest.includes("--");
  const typed = rest.filter((arg) => arg !== "--");

  const matching = (values: readonly string[], prefix = ""): string[] =>
    values
      .map((value) => (value === FILES ? value : `${prefix}${value}`))
      .filter((value) => value === FILES || value.startsWith(word));
  const values = (placeholder: string | null | undefined, prefix?: string): string[] =>
    matching(
      sourceOf(placeholder ?? "")?.({
        listing: () => listProjects(io.env, openCoordinationKit(io.env, root)),
        typed,
      }) ?? [],
      prefix,
    );
  const optionValues = (name: string, prefix?: string): string[] =>
    values(options.get(name) ?? GLOBAL_OPTIONS[name], prefix);

  const awaited = globals.pending ?? pending;
  if (awaited !== undefined) {
    return optionValues(awaited);
  }
  const [prefix, name] = /^--([a-z-]+)=/u.exec(word) ?? [];
  if (!ended && name !== undefined) {
    return optionValues(name, prefix);
  }

  const many = found !== undefined && SPECS[found.command].project === "many";
  const specs: NonNullable<ParseArgsConfig["options"]> =
    found === undefined ? {} : SPECS[found.command].options;
  const unused =
    many || typed.length <= positionals.length
      ? [...options.keys()].filter(
          (option) => !given.has(option) || specs[option]?.multiple === true,
        )
      : [];
  if (!ended && word.startsWith("-")) {
    const unusedGlobals = Object.keys(GLOBAL_OPTIONS).filter(
      (option) => !globals.given.has(option),
    );
    return matching([...unused, ...unusedGlobals].map((option) => `--${option}`));
  }
  if (found === undefined) {
    const [first, ...topic] = globals.rest;
    return matching(
      first === "help"
        ? nextWords(topic)
        : [...nextWords(globals.rest), ...(first === undefined ? ["help"] : [])],
    );
  }
  const names = values(positionals[many ? 0 : typed.length]);
  return names.length === 0 && word === "" && !ended
    ? unused.map((option) => `--${option}`)
    : names;
}

export const completionBash: Handler = (io, _root, args) => {
  parseCommandArgs("completion bash", args);
  io.out(BASH_SCRIPT);
  return EXIT_OK;
};

/** `completion suggest -- WORD...`. A failed lookup gives no suggestions and no message. */
export const completionSuggest: Handler = (io, root, args) => {
  const end = args.indexOf("--");
  parseCommandArgs("completion suggest", end < 0 ? args : args.slice(0, end));
  try {
    const words = end < 0 ? [] : args.slice(end + 1);
    io.out(
      suggestions(io, root, words)
        .map((line) => `${line}\n`)
        .join(""),
    );
  } catch {
    // Nothing prints at the prompt.
  }
  return EXIT_OK;
};
