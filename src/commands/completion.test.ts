import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { pinnedCli, USAGE } from "../cli.ts";
import { EXIT_OK, EXIT_USAGE } from "../lib/cli.ts";
import { invokeWith } from "../testing/cli.ts";
import { installFakeCoordinationKit } from "../testing/coordination.ts";
import { gitSync, makeProject, PROJECT } from "../testing/project.ts";
import { placeholdersOf, sourceOf } from "./completion.ts";
import { BASH_SCRIPT } from "./completionScript.ts";
import { COMMANDS, GLOBAL_OPTIONS, SPECS } from "./spec.ts";

const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), "dk-completion-")));

/** What completes the last of `words` in `cwd`; nothing may print on stderr. */
async function suggest(
  cwd: string,
  words: readonly string[],
  env: NodeJS.ProcessEnv = {},
): Promise<string[]> {
  const { code, err, out } = await invokeWith(
    { cwd, env },
    "completion",
    "suggest",
    "--",
    ...words,
  );
  expect({ code, err }).toEqual({ code: EXIT_OK, err: "" });
  return out.split("\n").slice(0, -1);
}

const GLOBALS = ["--root", "--format", "--help", "--version"];

describe("completion suggest", () => {
  it("decides what each placeholder takes, and finds every option in the arguments", () => {
    for (const command of COMMANDS) {
      const { options, positionals } = placeholdersOf(command);
      expect([...options.keys()].sort(), command).toEqual(
        Object.keys(SPECS[command].options).sort(),
      );
      for (const placeholder of [...options.values(), ...positionals]) {
        expect(sourceOf(placeholder), `${command}: ${placeholder}`).toBeDefined();
      }
    }
    expect(sourceOf("NO_SUCH")).toBeUndefined();
  });

  it("knows the global options that help prints", () => {
    const listed = USAGE.split("Global options")[1]!.matchAll(/^ {2}(?:-h, )?--([a-z]+)/gmu);
    expect([...listed].map(([, name]) => name).sort()).toEqual(Object.keys(GLOBAL_OPTIONS).sort());
  });

  it.each([
    [[""], ["check", "completion", "delivery", "runner", "status", "help"]],
    [[], ["check", "completion", "delivery", "runner", "status", "help"]],
    [
      ["runner", "st"],
      ["start", "stop"],
    ],
    [["completion", ""], ["bash"]],
    [
      ["help", "delivery", "re"],
      ["recheck", "resume"],
    ],
    [["nope", ""], []],
    [
      ["--format", ""],
      ["text", "json"],
    ],
    [["status", "--format=j"], ["--format=json"]],
    [["--root", ""], ["<FILE>"]],
    [["runner", "run", "--notify-file=a"], ["<FILE>"]],
    [["runner", "stop", "--timeout", ""], []],
    // A command without a positional argument shows its options at once, and none follow `--`.
    [["runner", "stop", ""], ["--timeout"]],
    [["runner", "stop", "--", "-"], []],
    // --notify repeats, and other options do not.
    [
      ["runner", "run", "--notify", "a", "--notify-file=b", "--"],
      ["--notify", ...GLOBALS],
    ],
    [
      ["runner", "stop", "--timeout", "1m", "--format", "json", "--"],
      ["--root", "--help", "--version"],
    ],
    [["delivery", "pause", "p", "extra", "--re"], []],
  ])("completes %j", async (words, expected) => {
    expect(await suggest(scratch(), words)).toEqual(expected);
  });

  it("completes the names of the root that the command uses", async () => {
    const { repo, root } = makeProject();
    const other = "plain";
    const roles = [`${PROJECT}/art`, `${PROJECT}/tech`, other];
    const projects = { [PROJECT]: repo, [other]: null };
    installFakeCoordinationKit(root, projects, { roles });
    gitSync(repo, "branch", "feature/one");
    gitSync(repo, "tag", "v1");

    // Only a project that has delivery is one, once.
    expect(await suggest(root, ["status", ""])).toEqual([PROJECT]);
    expect(await suggest(root, ["status", PROJECT, ""])).toEqual([]);
    expect(await suggest(root, ["delivery", "pause", PROJECT, ""])).toEqual(["--reason"]);
    expect(await suggest(root, ["delivery", "show", PROJECT, ""])).toEqual([
      "feature/one",
      "main",
      "v1",
    ]);
    expect(await suggest(root, ["delivery", "show", "nobody", ""])).toEqual([]);
    expect(await suggest(root, ["runner", "start", "--notify", ""])).toEqual([
      PROJECT,
      other,
      `${PROJECT}/art`,
      `${PROJECT}/tech`,
    ]);
    installFakeCoordinationKit(root, projects);
    expect(await suggest(root, ["runner", "start", "--notify=p"])).toEqual([`--notify=${other}`]);

    const elsewhere = scratch();
    expect(await suggest(elsewhere, ["status", ""])).toEqual([]);
    expect(await suggest(elsewhere, ["--root", root, "status", ""])).toEqual([PROJECT]);
    expect(await suggest(elsewhere, [`--root=${root}`, "check", ""])).toEqual([PROJECT]);
    const env = { COORDINATION_KIT_ROOT: root };
    expect(await suggest(elsewhere, ["status", ""], env)).toEqual([PROJECT]);
  });

  it("suggests nothing for a root that it cannot read", async () => {
    const { root } = makeProject();
    installFakeCoordinationKit(root, {}, { bare: true });
    expect(await suggest(root, ["status", ""])).toEqual([]);
    installFakeCoordinationKit(root, {}, { interface: 1 });
    expect(await suggest(root, ["status", ""])).toEqual([]);
  });

  it("runs the copy that the typed root pins, and the script of the copy that was called", () => {
    const root = scratch();
    const pinned = join(root, "node_modules/@andornaut/delivery-kit/dist/cli.js");
    mkdirSync(join(pinned, ".."), { recursive: true });
    writeFileSync(pinned, "");
    const entry = join(scratch(), "cli.js");
    writeFileSync(entry, "");
    const cli = (cwd: string, ...argv: string[]) => pinnedCli({ cwd, entry, env: {} }, argv);
    expect(cli("/", "completion", "suggest", "--", "--root", root, "")).toBe(pinned);
    expect(cli("/", "completion", "suggest", "--", "--root", root)).toBeUndefined();
    expect(cli(root, "completion", "suggest", "--", "")).toBe(pinned);
    expect(cli(root, "completion", "bash")).toBeUndefined();
  });

  it.each([
    ["suggest", "--bogus"],
    ["suggest", "word"],
    ["bash", "--bogus"],
    ["bash", "extra"],
  ])("refuses completion %s %s", async (verb, extra) => {
    expect(await invokeWith({}, "completion", verb, extra)).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining(`Hint: run delivery-kit completion ${verb} --help`),
      out: "",
    });
  });
});

/**
 * The COMPREPLY for `words`, split as bash splits `line`, of a kit that prints `output` and exits
 * with `code`, and the arguments that it got.
 */
function complete(
  line: string,
  words: readonly string[],
  output: string,
  { code = 0, cwd = scratch(), point = line.length } = {},
): { readonly args: string[]; readonly reply: string[] } {
  const folder = scratch();
  const kit = join(folder, "delivery-kit");
  writeFileSync(join(folder, "completion"), BASH_SCRIPT);
  writeFileSync(join(folder, "output"), output);
  writeFileSync(
    kit,
    `#!/bin/sh\nprintf '%s\\n' "$@" >"${folder}/args"\ncat "${folder}/output"\n` +
      `echo broken >&2\nexit ${code}\n`,
  );
  chmodSync(kit, 0o755);
  const shell = `set -u
    source "$1/completion"
    kit=$1/delivery-kit COMP_LINE=$2 COMP_POINT=$3
    shift 3
    COMP_WORDS=("$@") COMP_CWORD=$(($# - 1))
    _delivery_kit "$kit" "" ""
    [ "\${#COMPREPLY[@]}" = 0 ] || printf '[%s]\\n' "\${COMPREPLY[@]}"
compgen -A variable | grep -Ex 'words|word|rest|typed|head|line|output|i'
    true`;
  const reply = execFileSync(
    "bash",
    ["--norc", "-c", `{ ${shell}\n} 2>&1`, "bash", folder, line, String(point), ...words],
    { cwd, encoding: "utf8" },
  );
  const args = readFileSync(join(folder, "args"), "utf8").split("\n").slice(0, -1);
  expect(args.slice(0, 3)).toEqual(["completion", "suggest", "--"]);
  return { args: args.slice(3), reply: reply.split("\n").slice(0, -1) };
}

describe("the script of completion bash", () => {
  it("prints anywhere and names no command", async () => {
    const { code, err, out } = await invokeWith({}, "completion", "bash");
    expect({ code, err, out }).toEqual({ code: EXIT_OK, err: "", out: BASH_SCRIPT });
    for (const topic of new Set(COMMANDS.map((command) => command.split(" ")[0]!))) {
      if (topic !== "completion") {
        expect(BASH_SCRIPT).not.toMatch(new RegExp(`(?<![-\\w])${topic}(?![-\\w])`, "u"));
      }
    }
  });

  it("ends a finished suggestion with a space, and passes an empty word", () => {
    expect(
      complete("delivery-kit role add ", ["delivery-kit", "role", "add", ""], "a/\nb\n"),
    ).toEqual({ args: ["role", "add", ""], reply: ["[a/]", "[b ]"] });
  });

  // bash splits a word at `:` and `=`, except the bash 3.2 of macOS, and replaces what follows them.
  it.each([
    ["work show p:c", ["work", "show", "p", ":", "c"], ["work", "show", "p:c"], "p:ck-1", "ck-1 "],
    ["work show p:c", ["work", "show", "p:c"], ["work", "show", "p:c"], "p:ck-1", "ck-1 "],
    ["work show p:", ["work", "show", "p", ":"], ["work", "show", "p:"], "p:ck-1", "ck-1 "],
    ["work show p:", ["work", "show", "p", ":", ""], ["work", "show", "p:"], "p:ck-1", "ck-1 "],
    ["x --state=o", ["x", "--state", "=", "o"], ["x", "--state=o"], "--state=open", "open "],
    ["x --state=", ["x", "--state", "=", ""], ["x", "--state="], "--state=open", "open "],
    ["x --to=p:c", ["x", "--to", "=", "p", ":", "c"], ["x", "--to=p:c"], "--to=p:ck-1", "ck-1 "],
    ["x p:a c", ["x", "p", ":", "a", "c"], ["x", "p:a", "c"], "cd", "cd "],
  ])("joins the words of %j split as %j", (line, words, args, output, reply) => {
    const typed = `delivery-kit ${line}`;
    expect(complete(typed, ["delivery-kit", ...words], `${output}\n`)).toEqual({
      args,
      reply: [`[${reply}]`],
    });
  });

  it("completes the part of a word before the cursor", () => {
    const line = "delivery-kit work";
    expect(complete(line, ["delivery-kit", "work"], "work\n", { point: line.length - 2 })).toEqual({
      args: ["wo"],
      reply: ["[work ]"],
    });
  });

  it("completes file names where the kit asks for them", () => {
    const cwd = scratch();
    mkdirSync(join(cwd, "notes"));
    writeFileSync(join(cwd, "note one.md"), "");
    const file = (line: string, words: string[]) =>
      complete(line, words, "<FILE>\n", { cwd }).reply.sort();
    const both = ["[note one.md]", "[notes]"];
    expect(file("delivery-kit x no", ["delivery-kit", "x", "no"])).toEqual(both);
    expect(file("delivery-kit x --f=no", ["delivery-kit", "x", "--f", "=", "no"])).toEqual(both);
    expect(file('delivery-kit x "note o', ["delivery-kit", "x", '"note o'])).toEqual([
      "[note one.md]",
    ]);
    expect(file("delivery-kit x zz", ["delivery-kit", "x", "zz"])).toEqual([]);
  });

  it.each([
    ["fails", "work\n", 1],
    ["prints nothing", "", 0],
  ])("suggests nothing and prints nothing when the kit %s", (_name, output, code) => {
    expect(complete("delivery-kit w", ["delivery-kit", "w"], output, { code }).reply).toEqual([]);
  });
});
