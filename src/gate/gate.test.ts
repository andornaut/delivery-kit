import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { ExecResult, ExecSpec } from "../lib/exec.ts";
import {
  commitFile,
  fakeExec,
  gitSync,
  hostGate,
  makeProject,
  mergeWithCommit,
  testContext,
} from "../testing/project.ts";
import { changedFiles, runGate, treeFingerprint } from "./gate.ts";

/** A verification that keeps every passing gate. */
const noVerification = (): Promise<undefined> => Promise.resolve(undefined);

/** A project whose detached worktree of HEAD gates with `gate`, its sh calls recorded. */
function setup(gate: string[], step?: (spec: ExecSpec) => ExecResult | undefined) {
  const test = makeProject();
  const exec = fakeExec(hostGate(step));
  const context = testContext(test, { exec });
  const sha = gitSync(test.repo, "rev-parse", "HEAD");
  const work = join(test.base, `gate-${sha}`);
  gitSync(test.repo, "worktree", "add", "-q", "--detach", work, sha);
  const logs = mkdtempSync(join(tmpdir(), "logs-"));
  const config = { ...context.config, gate };
  return { context: { ...context, config }, exec, input: { logs, sha, work }, logs, test, work };
}

const steps = (exec: { calls: ExecSpec[] }) =>
  exec.calls.filter((call) => call.command === "sh").map((call) => call.args);

describe("runGate", () => {
  it("runs each command in order with sh -c in the exact-commit worktree, one log per step", async () => {
    const { context, exec, input, logs, work } = setup([
      "test -f README.md && pwd",
      'git rev-parse HEAD && echo "$0"',
    ]);
    const { signal } = new AbortController();
    expect(await runGate({ ...context, signal }, noVerification, input)).toEqual({
      ok: true,
      output: [
        "step 1 (test -f README.md && pwd) passed",
        'step 2 (git rev-parse HEAD && echo "$0") passed',
      ].join("\n"),
    });
    expect(steps(exec)).toEqual([
      ["-c", "test -f README.md && pwd"],
      ["-c", 'git rev-parse HEAD && echo "$0"'],
    ]);
    const bounds = {
      cwd: work,
      killGraceMs: 30_000,
      processGroup: true,
      signal,
      timeoutMs: 14_400_000,
    };
    expect(exec.calls).toEqual([expect.objectContaining(bounds), expect.objectContaining(bounds)]);
    expect(readFileSync(join(logs, "1.log"), "utf8")).toBe(`${work}\n`);
    expect(readFileSync(join(logs, "2.log"), "utf8")).toBe(`${input.sha}\nsh\n`);
  });

  it("gates a merge commit as it is", async () => {
    const test = makeProject();
    const head = mergeWithCommit(test, "feature");
    const work = join(test.base, "gate-merge");
    gitSync(test.repo, "worktree", "add", "-q", "--detach", work, head);
    const exec = fakeExec(hostGate());
    const context = testContext(test, { exec });
    const logs = mkdtempSync(join(tmpdir(), "logs-"));
    const captured: string[] = [];
    const outcome = await runGate(
      { ...context, config: { ...context.config, gate: ["git rev-list --count HEAD"] } },
      noVerification,
      { logs, onCaptured: (sha) => captured.push(sha), sha: head, work },
    );
    expect(outcome).toMatchObject({ ok: true });
    expect(captured).toEqual([head]);
    expect(readFileSync(join(logs, "1.log"), "utf8")).toBe("4\n");
  });

  it("stops at the first failure and names its step and command", async () => {
    const { context, exec, input, logs } = setup([
      "echo linted",
      "echo failing >&2; exit 3",
      "echo never",
    ]);
    expect(await runGate(context, noVerification, input)).toEqual({
      failure: "step",
      log: join(logs, "2.log"),
      ok: false,
      reason: "step 2 (echo failing >&2; exit 3) exited 3",
    });
    expect(steps(exec)).toHaveLength(2);
    expect(readFileSync(join(logs, "2.log"), "utf8")).toBe("failing\n");
    expect(existsSync(join(logs, "3.log"))).toBe(false);
  });

  it("truncates a long command in the failure to 120 characters", async () => {
    const command = `exit 1 # ${"x".repeat(200)}`;
    const { context, input } = setup([command]);
    const outcome = await runGate(context, noVerification, input);
    const label = `${command.slice(0, 117)}...`;
    expect(label).toHaveLength(120);
    expect(outcome).toMatchObject({ reason: `step 1 (${label}) exited 1` });
  });

  it("fails a step that times out and records no exit status", async () => {
    const { context, input } = setup(["make test"], () => ({
      signal: "SIGKILL",
      status: null,
      stderr: "\nsh timed out after 14400000 ms",
      stdout: "",
      timedOut: true,
    }));
    expect(await runGate(context, noVerification, input)).toMatchObject({
      failure: "step",
      reason: "step 1 (make test) timed out after 4 hours",
    });
  });

  it("reports a step killed by another SIGKILL, such as out of memory, as the signal", async () => {
    const { context, input } = setup(["make test"], () => ({
      signal: "SIGKILL",
      status: null,
      stderr: "",
      stdout: "",
    }));
    expect(await runGate(context, noVerification, input)).toMatchObject({
      failure: "step",
      reason: "step 1 (make test) ended by SIGKILL",
    });
  });

  it("reports a command that could not start as infrastructure", async () => {
    const { context, input } = setup(["make test"], () => ({
      signal: null,
      status: null,
      stderr: "spawn sh ENOENT",
      stdout: "",
    }));
    expect(await runGate(context, noVerification, input)).toEqual({
      failure: "infrastructure",
      ok: false,
      reason: "gate step 1 (make test) could not start: spawn sh ENOENT",
    });
  });

  it("rethrows a shutdown that stops a step", async () => {
    const { context, input } = setup(["make test"], () => ({
      signal: "SIGTERM",
      status: null,
      stderr: "",
      stdout: "",
    }));
    await expect(runGate(context, noVerification, input)).rejects.toThrow(
      "gate step 1 (make test) was interrupted",
    );
  });

  it("refuses a forbidden tracked path before any command runs", async () => {
    const test = makeProject();
    const head = commitFile(test.repo, ".env", "SECRET=x\n");
    const work = join(test.base, "gate-env");
    gitSync(test.repo, "worktree", "add", "-q", "--detach", work, head);
    const exec = fakeExec(hostGate());
    const context = testContext(test, { exec });
    const outcome = await runGate(context, noVerification, {
      logs: mkdtempSync(join(tmpdir(), "logs-")),
      sha: head,
      work,
    });
    expect(outcome).toEqual({
      failure: "refused",
      ok: false,
      reason: "forbidden tracked path: .env",
    });
    expect(steps(exec)).toEqual([]);
  });

  it.each([
    {
      change: (work: string) => {
        mkdirSync(join(work, "node_modules"));
        writeFileSync(join(work, "node_modules", "cache.txt"), "stale\n");
      },
      name: "an untracked or ignored entry",
      reason: 'gate source contains a path outside the approved tracked inventory: "node_modules"',
    },
    {
      change: (work: string) => rmSync(join(work, "README.md")),
      name: "a tracked path missing from the worktree",
      reason:
        'gate source does not contain the complete approved tracked inventory: "README.md" missing',
    },
    {
      change: (work: string) => commitFile(work, "later.txt", "later\n"),
      name: "a worktree whose HEAD is not the gated commit",
      reason: "gate source HEAD is not the gated commit",
    },
  ])("refuses $name before any command runs", async ({ change, reason }) => {
    const { context, exec, input, work } = setup(["echo never"]);
    change(work);
    expect(await runGate(context, noVerification, input)).toEqual({
      failure: "infrastructure",
      ok: false,
      reason,
    });
    expect(steps(exec)).toEqual([]);
  });

  /**
   * A project whose HEAD tracks a symbolic link `link`, a gitlink `submodule` with its `.gitmodules`,
   * and a `.claude/skills` skill that `.codex/skills` links to, in a worktree.
   */
  function linkedWorktree() {
    const test = makeProject();
    symlinkSync("README.md", join(test.repo, "link"));
    writeFileSync(
      join(test.repo, ".gitmodules"),
      '[submodule "submodule"]\n\tpath = submodule\n\turl = ../submodule\n',
    );
    mkdirSync(join(test.repo, ".claude/skills/deploy"), { recursive: true });
    writeFileSync(join(test.repo, ".claude/skills/deploy/SKILL.md"), "# Deploy\n");
    mkdirSync(join(test.repo, ".codex/skills"), { recursive: true });
    symlinkSync("../../.claude/skills/deploy", join(test.repo, ".codex/skills/deploy"));
    const base = gitSync(test.repo, "rev-parse", "HEAD");
    gitSync(test.repo, "add", "link", ".gitmodules", ".claude", ".codex");
    gitSync(test.repo, "update-index", "--add", "--cacheinfo", `160000,${base},submodule`);
    gitSync(test.repo, "commit", "-q", "-m", "links");
    const sha = gitSync(test.repo, "rev-parse", "HEAD");
    const work = join(test.base, "gate-links");
    gitSync(test.repo, "worktree", "add", "-q", "--detach", work, sha);
    const exec = fakeExec(hostGate());
    const logs = mkdtempSync(join(tmpdir(), "logs-"));
    return { context: testContext(test, { exec }), exec, input: { logs, sha, work }, work };
  }

  it("admits tracked symbolic links, gitlinks, .gitmodules and skill trees as they are", async () => {
    const { context, exec, input } = linkedWorktree();
    const command = "test -L link && test -d submodule && test -L .codex/skills/deploy";
    const gate = [command];
    expect(
      await runGate({ ...context, config: { ...context.config, gate } }, noVerification, input),
    ).toEqual({ ok: true, output: `step 1 (${command}) passed` });
    expect(steps(exec)).toEqual([["-c", command]]);
  });

  it("names a tracked symbolic link that the worktree replaced", async () => {
    const { context, exec, input, work } = linkedWorktree();
    rmSync(join(work, "link"));
    writeFileSync(join(work, "link"), "not a link\n");
    expect(await runGate(context, noVerification, input)).toEqual({
      failure: "infrastructure",
      ok: false,
      reason: 'gate source contains an unsupported filesystem entry: "link"',
    });
    expect(steps(exec)).toEqual([]);
  });

  it("discards a passing gate that fails verification", async () => {
    const { context, input } = setup(["true"]);
    expect(await runGate(context, () => Promise.resolve("tree changed"), input)).toEqual({
      failure: "infrastructure",
      ok: false,
      reason: "tree changed",
    });
  });
});

it("sees a further change of a file that was already modified", async () => {
  const { context, work } = setup([]);
  writeFileSync(join(work, "README.md"), "modified\n");
  const before = await treeFingerprint(context.exec, work);
  expect(changedFiles(before, await treeFingerprint(context.exec, work))).toBeUndefined();
  writeFileSync(join(work, "README.md"), "modified again\n");
  expect(changedFiles(before, await treeFingerprint(context.exec, work))).toBe("README.md");
});

it("names at most five files that a gate changed", () => {
  const files = (names: string, digest = "1") =>
    new Map([...names].map((name) => [name, digest] as const));
  expect(changedFiles(files("ab"), files("ab"))).toBeUndefined();
  expect(changedFiles(files("ab"), new Map([...files("a"), ...files("b", "2")]))).toBe("b");
  expect(changedFiles(files("a"), files("b"))).toBe("a, b");
  expect(changedFiles(new Map(), files("gfedcba"))).toBe("a, b, c, d, e and 2 more");
});
