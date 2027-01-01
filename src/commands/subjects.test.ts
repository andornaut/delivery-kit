// Every command says what it is about: text and JSON name the workspace or project with results,
// without them and when refused. Also the commands outside a workspace.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { pinnedCliPath } from "../compatibility.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED } from "../lib/cli.ts";
import { writeLines } from "../lib/files.ts";
import { holdLock } from "../lib/lock.ts";
import { busPaths, ciStatusFile } from "../state/paths.ts";
import { invokeWith } from "../testing/cli.ts";
import { installFakeCoordinationKit, installKitOnPath, kitCalls } from "../testing/coordination.ts";
import { makeProject, mergeFastForward, PROJECT } from "../testing/project.ts";
import { type Command, COMMANDS, SPECS } from "./spec.ts";

const FOLDER = "games";

/** A workspace called `games` with one delivery project, and a kit on PATH that knows it. */
function games() {
  const test = makeProject();
  const workspace = join(test.base, FOLDER);
  mkdirSync(workspace);
  installFakeCoordinationKit(workspace, { [PROJECT]: test.repo });
  writeFileSync(join(test.base, "cli.js"), "");
  const env = installKitOnPath(join(test.base, "bin"), [workspace]);
  return { ...test, env, workspace };
}
type Games = ReturnType<typeof games>;

/**
 * What a person reads at the prompt, the file that a service manager reads, the foreground runner, and the
 * command about two folders, which its own test covers.
 */
const UNNAMED: ReadonlySet<Command> = new Set([
  "completion bash",
  "completion suggest",
  "runner run",
  "runner service",
  "workspace move",
]);
const WALKED = COMMANDS.filter((command) => !UNNAMED.has(command));

/** The arguments that make a command valid. */
const argumentsOf = (command: Command): string[] => [
  ...command.split(" "),
  ...(SPECS[command].project === "required" ? [PROJECT] : []),
  ...(command === "delivery pause" ? ["--reason", "hold"] : []),
];

/** Run in both formats from the project's checkout. */
async function both(test: Games, command: Command, prepare: () => void = () => undefined) {
  const run = (format: string) => {
    prepare();
    const io = { cwd: test.repo, entry: join(test.base, "cli.js"), env: test.env };
    return invokeWith(io, "--format", format, ...argumentsOf(command));
  };
  const text = await run("text");
  const json = await run("json");
  expect(json.code, command).toBe(text.code);
  return { code: text.code, json, text };
}

/** Expect the project of a command with one, else the workspace, in the first line. */
function expectNamed(command: Command, text: string): void {
  const [first] = text.split("\n");
  const lead = SPECS[command].project === "required" ? PROJECT : FOLDER;
  expect(first, command).toMatch(new RegExp(`(?<![\\w-])${lead}(?![\\w-])`, "u"));
}

describe("the subject of an output", () => {
  it.each(WALKED.filter((command) => command !== "runner start"))(
    "is in the result of %s",
    async (command) => {
      const test = games();
      const paths = busPaths(join(test.workspace, ".delivery-kit", "projects", PROJECT, "bus"));
      const sha = mergeFastForward(test, "feature");
      if (command === "delivery recheck") {
        mkdirSync(paths.ciDir, { recursive: true });
        writeLines(paths.lastPushSha, sha);
        writeLines(ciStatusFile(paths, sha), "failure");
      }
      const { code, json, text } = await both(test, command);
      expect(code).toBe(command === "delivery recheck" ? EXIT_INVALID : EXIT_OK);
      expectNamed(command, text.out);
      const report = JSON.parse(json.out);
      const schema = ["check", "runner stop", "status"].includes(command) ? 2 : 1;
      expect(report).toMatchObject({ schema, workspace: test.workspace });
      if (SPECS[command].project === "required") {
        expect(report.projectId).toBe(PROJECT);
      }
      if (["delivery ship", "delivery show", "delivery recheck"].includes(command)) {
        expect(text.out).toContain(sha);
      }
    },
  );

  it.each(["status", "check"] as const)("is in %s without a delivery project", async (command) => {
    const test = games();
    rmSync(join(test.repo, "delivery-kit.json"));
    const { json, text } = await both(test, command);
    expectNamed(command, text.out);
    expect(JSON.parse(json.out)).toMatchObject({ projects: [], workspace: test.workspace });
  });

  it.each(WALKED)("is in the refusal of %s", async (command) => {
    const test = games();
    rmSync(join(test.workspace, "coordination-kit.json"));
    // Coordination Kit refuses before it says which workspace it found.
    const named = { ...test, env: { ...test.env, COORDINATION_KIT_WORKSPACE: test.workspace } };
    const { code, json, text } = await both(named, command);
    expect(code).toBe(EXIT_REFUSED);
    expectNamed(command, text.err);
    expect(JSON.parse(json.err)).toEqual({
      error: "config-missing",
      reason: "no config",
      workspace: test.workspace,
      ...(SPECS[command].project === "required" ? { project: PROJECT } : {}),
    });
  });

  it.each([
    "delivery pause",
    "delivery recheck",
    "delivery resume",
    "delivery ship",
    "runner start",
  ] as const)("is in the refusal of %s by a runner that holds the lock", async (command) => {
    const test = games();
    const paths = busPaths(join(test.workspace, ".delivery-kit"));
    mkdirSync(paths.dir, { recursive: true });
    const holder = holdLock(paths.runnerLock);
    writeFileSync(paths.runnerJson, JSON.stringify({ pid: 42, protocol: 9, token: "t" }));
    // A start succeeds with a runner whose identity is current.
    writeFileSync(paths.runnerLock, command === "runner start" ? "other\n" : "t\n");
    try {
      const { code, json, text } = await both(test, command);
      expect(code).toBe(EXIT_REFUSED);
      expectNamed(command, text.err);
      expect(JSON.parse(json.err).workspace).toBe(test.workspace);
    } finally {
      holder.release();
    }
  });

  it.each(WALKED.filter((command) => SPECS[command].project !== "none"))(
    "is in the refusal of %s for a project that no workspace has",
    async (command) => {
      const test = games();
      const args = [...command.split(" "), "nobody"];
      const pause = command === "delivery pause" ? ["--reason", "hold"] : [];
      const io = { cwd: test.repo, env: test.env };
      expect(await invokeWith(io, ...args, ...pause)).toEqual({
        code: EXIT_REFUSED,
        err: "delivery-kit: no workspace has nobody (project-unknown)\n",
        out: "",
      });
      const { err } = await invokeWith(io, ...args, ...pause, "--format=json");
      expect(JSON.parse(err)).toEqual({
        error: "project-unknown",
        project: "nobody",
        reason: "no workspace has nobody",
      });
    },
  );
});

describe("outside a workspace", () => {
  /** `games`, a workspace without delivery, and a folder outside both. */
  function outside() {
    const test = games();
    const plain = join(test.base, "plain");
    mkdirSync(plain);
    installFakeCoordinationKit(plain, { other: null });
    const bin = join(test.base, "bin-two");
    return { ...test, bin, env: installKitOnPath(bin, [test.workspace, plain]), plain };
  }

  it.each(["check", "runner start", "runner stop", "runner service"] as const)(
    "%s refuses and lists the workspaces",
    async (command) => {
      const { base, env, plain, workspace } = outside();
      // On Linux, the service file is the same for every workspace.
      const io = { cwd: base, env, platform: "darwin" } as const;
      const reason =
        "the working directory is in no workspace; name one with --workspace: " +
        `${workspace}, ${plain}`;
      expect(await invokeWith(io, ...command.split(" "))).toEqual({
        code: EXIT_REFUSED,
        err: `delivery-kit: ${reason} (workspace-required)\n`,
        out: "",
      });
      const { err } = await invokeWith(io, ...command.split(" "), "--format=json");
      expect(JSON.parse(err)).toEqual({
        error: "workspace-required",
        reason,
        workspaces: [workspace, plain],
      });
    },
  );

  it("runner run searches for none", async () => {
    const { bin, env, repo } = outside();
    expect(await invokeWith({ cwd: repo, env }, "runner", "run")).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining("(kit-missing)"),
    });
    expect(kitCalls(bin)).toEqual([]);
  });

  it("a command with a project uses the workspace that has it", async () => {
    const { base, env, workspace } = outside();
    const { code, out } = await invokeWith({ cwd: base, env }, "check", PROJECT);
    expect({ code, out }).toEqual({ code: EXIT_OK, out: `No problems in ${PROJECT} of games\n` });
    const status = await invokeWith({ cwd: base, env }, "status", PROJECT, "--format=json");
    expect(JSON.parse(status.out)).toMatchObject({
      projects: [{ projectId: PROJECT }],
      workspace,
    });
  });

  it("status shows every workspace with delivery projects", async () => {
    const { base, bin, env, repo, workspace } = outside();
    const io = { cwd: base, env };
    const one = await invokeWith({ cwd: workspace, env }, "status", "--format=json");
    const json = await invokeWith(io, "status", "--format=json");
    expect(json).toMatchObject({ code: EXIT_OK, err: "" });
    expect(JSON.parse(json.out)).toEqual({ schema: 2, workspaces: [JSON.parse(one.out)] });
    expect(kitCalls(bin)).toEqual(["--version --format json", "session list --format json"]);
    const text = await invokeWith(io, "status");
    expect(text.out).toBe((await invokeWith({ cwd: workspace, env }, "status")).out);
    rmSync(join(repo, "delivery-kit.json"));
    expect((await invokeWith(io, "status")).out).toBe("No workspace has delivery projects\n");
    expect(JSON.parse((await invokeWith(io, "status", "--format=json")).out)).toEqual({
      schema: 2,
      workspaces: [],
    });
  });

  it("status shows a workspace that Coordination Kit cannot read beside the others", async () => {
    const { base, env, plain, workspace } = outside();
    rmSync(join(plain, "coordination-kit.json"));
    const io = { cwd: base, env };
    const json = await invokeWith(io, "status", "--format=json");
    expect(json).toMatchObject({ code: EXIT_INVALID, err: "" });
    expect(JSON.parse(json.out).workspaces).toMatchObject([
      { projects: [{ projectId: PROJECT }], workspace },
      { error: "config-missing", reason: "no config", schema: 2, workspace: plain },
    ]);
    expect((await invokeWith(io, "status")).out).toContain(
      "\n\nStatus of plain\n  error: no config (config-missing)\n",
    );
    expect(await invokeWith(io, "check")).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining(`${workspace}, ${plain} (workspace-required)`),
    });
  });

  it("status takes the report of the Delivery Kit that each workspace pins", async () => {
    const { base, env, plain, repo, workspace } = outside();
    installFakeCoordinationKit(plain, { [PROJECT]: repo });
    const pin = (folder: string, script: string) => {
      const cli = pinnedCliPath(folder);
      mkdirSync(dirname(cli), { recursive: true });
      writeFileSync(join(dirname(cli), "package.json"), '{"type":"module"}');
      writeFileSync(cli, script);
    };
    const report = {
      projects: [],
      runner: { identityStatus: "current", idle: true, running: true },
      schema: 2,
    };
    pin(workspace, `console.log(JSON.stringify(${JSON.stringify(report)}));`);
    pin(plain, 'console.error(\'{"error":"kit-unsupported","reason":"old"}\'); process.exit(3);');
    const entry = join(base, "cli.js");
    const io = { cwd: base, entry, env };
    const json = await invokeWith(io, "status", "--format=json");
    expect(json).toMatchObject({ code: EXIT_INVALID, err: "" });
    expect(JSON.parse(json.out).workspaces).toEqual([
      { ...report, workspace },
      { error: "kit-unsupported", reason: "old", schema: 2, workspace: plain },
    ]);
    expect((await invokeWith(io, "status")).out).toBe(
      "Status of games\nrunner: running, idle\nno delivery projects\n\n" +
        "Status of plain\n  error: old (kit-unsupported)\n",
    );
    pin(plain, 'console.log(\'{"schema":1,"projects":[],"runner":{}}\');');
    const other = await invokeWith(io, "status", "--format=json");
    expect(other).toMatchObject({ code: EXIT_INVALID, err: "" });
    expect(JSON.parse(other.out).workspaces).toEqual([
      { ...report, workspace },
      {
        error: "status-unsupported",
        reason: expect.stringContaining("run status in that workspace or upgrade"),
        schema: 2,
        workspace: plain,
      },
    ]);
  });
});
