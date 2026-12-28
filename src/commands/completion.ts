// `completion bash` and `completion suggest`: what a person can type next. Commands, options and
// fixed values come from SPECS; a placeholder says which names its value takes. It only reads, and a
// failed lookup gives no suggestions. A Tab runs no code of the folder it is pressed in, so the names
// come from the Coordination Kit on PATH, asked in ways that run none either.
import { spawnSync } from "node:child_process";
import type { ParseArgsConfig } from "node:util";

import { EXIT_OK, type Handler, type Io } from "../lib/cli.ts";
import { childEnv, everyWorkspace, type ProjectListing } from "../lib/coordination.ts";
import { deliveryProjects } from "../lib/project.ts";
import { PROJECT_ID } from "../lib/project-config.ts";
import { MESSAGE_ADDRESS } from "../lib/values.ts";
import { BASH_SCRIPT, FILES } from "./completionScript.ts";
import { parseCommandArgs } from "./project.ts";
import {
  type Command,
  commandOf,
  COMMANDS,
  GLOBAL_OPTIONS,
  SPECS,
  WORKSPACE_OPTION,
} from "./spec.ts";

/** What Coordination Kit completes the word with, of the workspaces that use Delivery Kit. */
interface Names {
  /** The delivery projects. */
  readonly projects: () => readonly string[];
  /** The projects and PROJECT/ROLE addresses. */
  readonly addresses: () => readonly string[];
}
type Source = (names: Names) => readonly string[];

const nothing: Source = () => [];
const files: Source = () => [FILES];

/** What each placeholder of a value takes. */
const SOURCES: Readonly<Record<string, Source>> = {
  ADDRESS: ({ addresses }) => addresses(),
  DIR: files,
  DURATION: nothing,
  FILE: files,
  PROJECT: ({ projects }) => projects(),
  // The branches would need Git in the checkout.
  REV: nothing,
  TEXT: nothing,
  WORD: nothing,
};

const LOOKUP_TIMEOUT_MS = 5000;

/**
 * What Coordination Kit completes `word` with where it takes an address, in the typed `workspace` or in
 * every one. Both are as typed: Coordination Kit reads the quotes.
 */
function addressesFrom(io: Io, word: string, workspace: string | undefined): readonly string[] {
  const named = workspace === undefined ? [] : [`--${WORKSPACE_OPTION}`, workspace];
  const words = [...named, "session", "list", word];
  const { stdout } = spawnSync("coordination-kit", ["completion", "suggest", "--", ...words], {
    cwd: io.cwd,
    encoding: "utf8",
    env: childEnv(io.env),
    stdio: ["ignore", "pipe", "ignore"],
    timeout: LOOKUP_TIMEOUT_MS,
  });
  return (stdout ?? "").split("\n").filter((line) => MESSAGE_ADDRESS.test(line));
}

/** Of `names`, those whose project `select` picks from a workspace with delivery projects. */
function ofDelivery(
  io: Io,
  names: readonly string[],
  select: (listing: ProjectListing, delivery: readonly string[]) => readonly string[],
): readonly string[] {
  if (names.length === 0) {
    return names;
  }
  const selected = new Set(
    everyWorkspace(io.env, LOOKUP_TIMEOUT_MS).flatMap((listing) => {
      const delivery = deliveryProjects(listing).map(({ id }) => id);
      return delivery.length === 0 ? [] : select(listing, delivery);
    }),
  );
  return names.filter((name) => selected.has(name.split("/")[0]!));
}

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
  /** The values of each option given, by name. */
  readonly given: ReadonlyMap<string, readonly string[]>;
  /** The option whose value the next word is. */
  readonly pending: string | undefined;
  /** Whether `--` ended the options. */
  readonly ended: boolean;
  readonly rest: readonly string[];
}

/**
 * Take the options of `args` for which `takesValue` answers, true for one with a value; the others stay in
 * `rest`, as does `--`.
 */
function takeOptions(
  args: readonly string[],
  takesValue: (name: string) => boolean | undefined,
): Arguments {
  const given = new Map<string, string[]>();
  const rest: string[] = [];
  let pending: string | undefined;
  let ended = false;
  for (const arg of args) {
    const [, name = "", value] = /^--([a-z-]+)(?:=(.*))?$/su.exec(arg) ?? [];
    const takes = ended ? undefined : takesValue(name);
    if (pending !== undefined) {
      given.get(pending)!.push(arg);
      pending = undefined;
    } else if (takes === undefined) {
      ended ||= arg === "--";
      rest.push(arg);
    } else {
      given.set(name, [...(given.get(name) ?? []), ...(value === undefined ? [] : [value])]);
      pending = takes && value === undefined ? name : undefined;
    }
  }
  return { ended, given, pending, rest };
}

const takeGlobals = (words: readonly string[]): Arguments =>
  takeOptions(words, (name) =>
    Object.hasOwn(GLOBAL_OPTIONS, name) ? GLOBAL_OPTIONS[name] !== null : undefined,
  );

/** What bash makes of a finished word, without expanding anything in it. */
const unquoted = (word: string): string =>
  word.replace(
    /'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/gsu,
    (_, single?: string, double?: string, escaped?: string) =>
      single ?? double?.replace(/\\(["$\\`])/gu, "$1") ?? escaped!,
  );

/** The command words that can follow `words`, without the command that only the script runs. */
function nextWords(words: readonly string[]): string[] {
  const next = COMMANDS.filter((command) => command !== "completion suggest")
    .map((command) => command.split(" "))
    .filter((path) => words.every((word, index) => word === path[index]))
    .flatMap((path) => path[words.length] ?? []);
  return [...new Set(next)];
}

/** What can follow the words `asTyped`, of which the last is the word to complete. */
function suggestions(io: Io, asTyped: readonly string[]): string[] {
  const word = asTyped.at(-1) ?? "";
  const finished = asTyped.slice(0, -1);
  const globals = takeGlobals(finished.map(unquoted));
  const found = commandOf(globals.rest);
  const { options, positionals } =
    found === undefined
      ? { options: new Map<string, string>(), positionals: [] }
      : placeholdersOf(found.command);
  const { ended, given, pending, rest } = takeOptions(found?.rest ?? globals.rest, (name) =>
    options.has(name) ? true : undefined,
  );
  const typed = rest.filter((arg) => arg !== "--");
  const workspace = takeGlobals(finished).given.get(WORKSPACE_OPTION)?.at(-1);

  const matching = (values: readonly string[], prefix = ""): string[] =>
    values
      .map((value) => (value === FILES ? value : `${prefix}${value}`))
      .filter((value) => value === FILES || value.startsWith(word));
  const values = (placeholder: string | null | undefined, prefix = ""): string[] => {
    const found = () => addressesFrom(io, word.slice(prefix.length), workspace);
    const names: Names = {
      addresses: () =>
        ofDelivery(io, found(), ({ projects }) => projects.map(({ project }) => project)),
      projects: () =>
        ofDelivery(
          io,
          found().filter((name) => PROJECT_ID.test(name)),
          (_, delivery) => delivery,
        ),
    };
    return matching(sourceOf(placeholder ?? "")?.(names) ?? [], prefix);
  };

  const many = found !== undefined && SPECS[found.command].project === "many";
  const specs: NonNullable<ParseArgsConfig["options"]> =
    found === undefined ? {} : SPECS[found.command].options;
  const repeats = (name: string): boolean => specs[name]?.multiple === true;
  const room = many || typed.length <= positionals.length;
  /** The values of an option, or nothing for one that takes none or does not fit here. */
  const optionValues = (name: string, prefix?: string): string[] => {
    const isGlobal = Object.hasOwn(GLOBAL_OPTIONS, name);
    const { length } = (isGlobal ? globals : { given }).given.get(name) ?? [];
    const fits = isGlobal ? length === 0 : room && (length === 0 || repeats(name));
    return fits ? values(isGlobal ? GLOBAL_OPTIONS[name] : options.get(name), prefix) : [];
  };

  const awaited = globals.pending ?? pending;
  if (awaited !== undefined) {
    return optionValues(awaited);
  }
  const [prefix, name] = /^--([a-z-]+)=/u.exec(word) ?? [];
  if (!ended && name !== undefined) {
    return optionValues(name, prefix);
  }

  const unused = room
    ? [...options.keys()].filter((name) => !given.has(name) || repeats(name))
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
  const names = values(positionals[many ? 0 : typed.length]).filter(
    (name) => !typed.includes(name),
  );
  return names.length === 0 && word === "" && !ended
    ? unused.map((option) => `--${option}`)
    : names;
}

export const completionBash: Handler = (io, _search, args) => {
  parseCommandArgs("completion bash", args);
  io.out(BASH_SCRIPT);
  return EXIT_OK;
};

/** `completion suggest -- WORD...`. A failed lookup gives no suggestions and no message. */
export const completionSuggest: Handler = (io, _search, args) => {
  const end = args.indexOf("--");
  parseCommandArgs("completion suggest", end < 0 ? args : args.slice(0, end));
  try {
    const words = end < 0 ? [] : args.slice(end + 1);
    io.out(
      suggestions(io, words)
        .map((line) => `${line}\n`)
        .join(""),
    );
  } catch {
    // Nothing prints at the prompt.
  }
  return EXIT_OK;
};
