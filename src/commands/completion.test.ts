import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { pinnedCli, searchOf } from "../cli.ts";
import { EXIT_OK, EXIT_USAGE } from "../lib/cli.ts";
import { invokeWith } from "../testing/cli.ts";
import { installFakeCoordinationKit, installKitOnPath, kitCalls } from "../testing/coordination.ts";
import { makeProject, PROJECT } from "../testing/project.ts";
import { placeholdersOf, sourceOf } from "./completion.ts";
import { BASH_SCRIPT } from "./completionScript.ts";
import { USAGE } from "./help.ts";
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

const GLOBALS = ["--workspace", "--format", "--help", "--version"];

describe("completion suggest", () => {
  it("decides what each placeholder takes, and finds every option in the arguments", () => {
    for (const command of COMMANDS) {
      const { options, positionals } = placeholdersOf(command);
      expect([...options.keys()].sort(), command).toEqual(
        Object.keys(SPECS[command].options).sort(),
      );
      for (const placeholder of [...options.values(), ...positionals].filter((one) => one !== "")) {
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
    [[""], ["check", "completion", "delivery", "runner", "status", "workspace", "help"]],
    [[], ["check", "completion", "delivery", "runner", "status", "workspace", "help"]],
    [
      ["runner", "st"],
      ["start", "stop"],
    ],
    [["completion", ""], ["bash"]],
    [
      ["help", "delivery", "re"],
      ["recheck", "resume"],
    ],
    [["workspace", "move", ""], ["<FILE>"]],
    [["workspace", "move", "/a", ""], ["--dry-run"]],
    [["workspace", "move", "--dry-run", ""], ["<FILE>"]],
    [["workspace", "move", "--dry-run", "/a", ""], []],
    [["nope", ""], []],
    [
      ["--format", ""],
      ["text", "json"],
    ],
    [["status", "--format=j"], ["--format=json"]],
    [["--workspace", ""], ["<FILE>"]],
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
      ["--workspace", "--help", "--version"],
    ],
    [["delivery", "pause", "p", "extra", "--re"], []],
    // An option that does not fit gets no values.
    [["--format", "json", "status", "--format=t"], []],
    [["--format=json", "status", "--format", ""], []],
    [["runner", "run", "--notify-file", "a", "--notify-file", ""], []],
    [["runner", "stop", "extra", "--timeout", ""], []],
    [["runner", "start", "--notify-file", ""], []],
  ])("completes %j", async (words, expected) => {
    expect(await suggest(scratch(), words)).toEqual(expected);
  });

  /** A workspace with a delivery project and a plain one, and one without delivery, that a kit on PATH knows. */
  function known() {
    const { base, repo, workspace } = makeProject();
    const roles = [`${PROJECT}/art`, `${PROJECT}/tech`, "plain"];
    installFakeCoordinationKit(workspace, { [PROJECT]: repo, plain: null }, { roles });
    const other = join(base, "my other");
    mkdirSync(other);
    installFakeCoordinationKit(other, { another: null });
    const bin = join(base, "bin");
    return { bin, env: installKitOnPath(bin, [workspace, other]), other, repo, workspace };
  }

  it("completes delivery projects and the addresses of their workspaces with one call", async () => {
    const { bin, env, repo, workspace } = known();
    expect(await suggest(repo, ["status", ""], env)).toEqual([PROJECT]);
    expect(kitCalls(bin)).toEqual(["session list --format json"]);
    // Neither a project without delivery nor a workspace without any.
    expect(await suggest(repo, ["status", "p"], env)).toEqual([]);
    expect(await suggest(repo, ["runner", "start", "--notify", "an"], env)).toEqual([]);
    const named = { ...env, COORDINATION_KIT_WORKSPACE: workspace };
    expect(await suggest(repo, ["status", ""], named)).toEqual([PROJECT]);
    expect(await suggest(repo, ["delivery", "pause", PROJECT, ""], env)).toEqual(["--reason"]);
    expect(await suggest(repo, ["delivery", "show", PROJECT, ""], env)).toEqual([]);
    const addresses = [`${PROJECT}/art`, `${PROJECT}/tech`];
    expect(await suggest(repo, ["runner", "start", "--notify", "ar"], env)).toEqual([
      PROJECT,
      ...addresses,
    ]);
    expect(await suggest(repo, ["runner", "start", "--notify=p"], env)).toEqual(["--notify=plain"]);
    const calls = kitCalls(bin).length;
    expect(await suggest(repo, ["runner", "st"], env)).toEqual(["start", "stop"]);
    expect(kitCalls(bin)).toHaveLength(calls);
    // The kit in the folder is never run.
    expect(await suggest(workspace, ["status", ""])).toEqual([]);
    const own = join(workspace, "node_modules/@andornaut/coordination-kit/dist");
    expect(kitCalls(own)).toEqual([]);
  });

  it("completes the names of the workspace that is typed or that the variable names", async () => {
    const { env, other, repo, workspace } = known();
    expect(await suggest(repo, ["--workspace", workspace, "status", ""], env)).toEqual([PROJECT]);
    expect(await suggest(repo, [`--workspace=${other}`, "status", ""], env)).toEqual([]);
    installFakeCoordinationKit(other, { [PROJECT]: null, second: repo });
    expect(await suggest(repo, ["status", ""], env)).toEqual([PROJECT, "second"]);
    // As bash reads the word: quotes, a tilde outside them, and from the working directory.
    const home = { ...env, HOME: join(other, "..") };
    for (const word of [`"${other}"`, "~/my\\ other", "../my\\ other"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await suggest(workspace, ["--workspace", word, "status", ""], home), word).toEqual([
        "second",
      ]);
    }
    const variable = { ...env, COORDINATION_KIT_WORKSPACE: other };
    expect(await suggest(repo, ["status", ""], variable)).toEqual(["second"]);
    expect(await suggest(repo, ["--workspace", workspace, "status", ""], variable)).toEqual([
      PROJECT,
    ]);
  });

  it("reads the finished words as bash does", async () => {
    const { env, repo } = known();
    expect(await suggest(repo, ["'status'", `"${PROJECT}"`, ""], env)).toEqual([]);
    expect(await suggest(repo, ["'status'", '"another"', ""], env)).toEqual([PROJECT]);
    expect(await suggest(repo, ["runner", "st\\op", "--timeout", "1m", "--t"], env)).toEqual([]);
  });

  it("suggests a workspace that it can read beside one that it cannot", async () => {
    const { env, other, repo } = known();
    rmSync(join(other, "coordination-kit.json"));
    expect(await suggest(repo, ["status", ""], env)).toEqual([PROJECT]);
  });

  it("suggests nothing when the kit on PATH prints no names", async () => {
    const bin = scratch();
    const kit = join(bin, "coordination-kit");
    for (const script of ["echo '<FILE>'; echo --harness", "echo broken >&2; exit 2", "exit 0"]) {
      writeFileSync(kit, `#!/bin/sh\n${script}\n`);
      chmodSync(kit, 0o755);
      // eslint-disable-next-line no-await-in-loop
      expect(await suggest(bin, ["status", ""], { PATH: bin }), script).toEqual([]);
    }
  });

  it("never runs the copy that a workspace pins, and neither does workspace move", () => {
    const workspace = scratch();
    const pinned = join(workspace, "node_modules/@andornaut/delivery-kit/dist/cli.js");
    mkdirSync(join(pinned, ".."), { recursive: true });
    writeFileSync(pinned, "");
    const entry = join(scratch(), "cli.js");
    writeFileSync(entry, "");
    const cli = (...argv: string[]) =>
      pinnedCli(entry, argv, searchOf({ cwd: workspace, env: {} }, argv))?.cli;
    expect(cli("status")).toBe(pinned);
    expect(cli("completion", "suggest", "--", "")).toBeUndefined();
    expect(cli("completion", "suggest", "--", "--workspace", workspace, "")).toBeUndefined();
    expect(cli("completion", "bash")).toBeUndefined();
    expect(cli("workspace", "move", "/srv/next")).toBeUndefined();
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
 * with `code`, and the arguments that it got. `before` runs first in the shell.
 */
function complete(
  line: string,
  words: readonly string[],
  output: string,
  { before = "", code = 0, cwd = scratch(), point = line.length } = {},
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
    ${before}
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
    // The bash of macOS has no compopt.
    const before = "type compopt >/dev/null 2>&1 || compopt() { :; }";
    const file = (line: string, words: string[]) =>
      complete(line, words, "<FILE>\n", { before, cwd }).reply.sort();
    const both = ["[note one.md]", "[notes]"];
    expect(file("delivery-kit x no", ["delivery-kit", "x", "no"])).toEqual(both);
    expect(file("delivery-kit x --f=no", ["delivery-kit", "x", "--f", "=", "no"])).toEqual(both);
    expect(file('delivery-kit x "note o', ["delivery-kit", "x", '"note o'])).toEqual([
      "[note one.md]",
    ]);
    expect(file("delivery-kit x zz", ["delivery-kit", "x", "zz"])).toEqual([]);
    // A break inside the path stays on the line.
    mkdirSync(join(cwd, "a=b:c"));
    writeFileSync(join(cwd, "a=b:c", "report"), "");
    const broken = ["delivery-kit", "x", "a", "=", "b", ":", "c/r"];
    expect(file("delivery-kit x a=b:c/r", broken)).toEqual(["[c/report]"]);
    const quoted = ["delivery-kit", "x", "--f", "=", '"a=b:c/r'];
    expect(file('delivery-kit x --f="a=b:c/r', quoted)).toEqual(["[a=b:c/report]"]);
    // As in bash 3.2, which has no compopt.
    const old = (line: string, words: string[]) =>
      complete(line, words, "<FILE>\n", {
        before: "enable -n compopt 2>/dev/null",
        cwd,
      }).reply.sort();
    expect(old("delivery-kit x no", ["delivery-kit", "x", "no"])).toEqual([
      "[note\\ one.md ]",
      "[notes/]",
    ]);
    expect(old('delivery-kit x "note o', ["delivery-kit", "x", '"note o'])).toEqual([
      '["note one.md"]',
    ]);
    for (const name of ["risk$(id)", "risk`id`", 'risk"', "risk'", "risk\\n", "risk!1"]) {
      writeFileSync(join(cwd, name), "");
    }
    expect(old('delivery-kit x "ri', ["delivery-kit", "x", '"ri'])).toEqual([]);
    expect(old("delivery-kit x 'ri", ["delivery-kit", "x", "'ri"])).toEqual([]);
    expect(old("delivery-kit x risk$", ["delivery-kit", "x", "risk$"])).toEqual([
      "[risk\\$\\(id\\) ]",
    ]);
  });

  it.each([
    ["fails", "work\n", 1],
    ["prints nothing", "", 0],
  ])("suggests nothing and prints nothing when the kit %s", (_name, output, code) => {
    expect(complete("delivery-kit w", ["delivery-kit", "w"], output, { code }).reply).toEqual([]);
  });
});
