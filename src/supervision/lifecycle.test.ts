import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { deploymentReceipts, preparedFile } from "../state/deployment-receipts.ts";
import { busPaths } from "../state/paths.ts";
import { statusReport } from "../status/status.ts";
import {
  EXIT_WAIT_SECONDS,
  type Lifecycle,
  type RunnerStatus,
  START_WAIT_SECONDS,
  StartRefused,
  startRunner,
  stopRunner,
  type Target,
} from "./lifecycle.ts";

const PID = 4242;

const STOPPED: RunnerStatus = {
  deployment_receipt_blockers: [],
  identity: null,
  identity_status: "stale",
  idle: true,
  loop_lock_held: false,
  runner_lock_held: false,
};

function runningStatus(fields: Partial<RunnerStatus> = {}): RunnerStatus {
  return {
    deployment_receipt_blockers: [],
    identity: { pid: PID, token: "t" },
    identity_status: "current",
    idle: true,
    loop_lock_held: true,
    runner_lock_held: true,
    ...fields,
  };
}

interface Fake extends Lifecycle {
  current: RunnerStatus;
  readonly calls: string[];
  /** Seconds of fake time elapsed. */
  elapsed(): number;
}

/** A fake lifecycle: `script` decides each status reading from the calls so far. */
function fake(
  options: {
    readonly status?: (fake: Fake) => RunnerStatus;
    readonly files?: readonly string[];
    readonly spawnedPid?: number;
    readonly onKill?: (fake: Fake) => void;
    readonly exited?: boolean;
  } = {},
): Fake {
  let now = 1_800_000_000_000;
  const start = now;
  const files = new Set(options.files ?? []);
  const lifecycle: Fake = {
    calls: [],
    current: STOPPED,
    elapsed: () => (now - start) / 1000,
    fileExists: (path) => files.has(path),
    kill(pid, signal) {
      lifecycle.calls.push(`kill ${pid} ${signal}`);
      options.onKill?.(lifecycle);
    },
    now: () => now,
    sleep(milliseconds) {
      now += milliseconds;
      return Promise.resolve();
    },
    spawnRunner(spec) {
      lifecycle.calls.push(`spawn ${spec.node} ${spec.cliPath} ${spec.args.join(" ")} ${spec.cwd}`);
      return { exited: () => options.exited ?? false, pid: options.spawnedPid ?? PID };
    },
    status: () => (options.status === undefined ? lifecycle.current : options.status(lifecycle)),
  };
  return lifecycle;
}

function target(pid: number | null = PID): Target {
  const base = mkdtempSync(join(tmpdir(), "lifecycle-"));
  const paths = busPaths(base);
  if (pid !== null) {
    writeFileSync(paths.runnerJson, JSON.stringify({ pid, schema: 1 }));
  }
  return { paths };
}

describe("runner stop", () => {
  it("exits with method none when no runner runs", async () => {
    const lifecycle = fake();
    expect(await stopRunner(lifecycle, target())).toEqual({
      locksFree: true,
      method: "none",
      pid: null,
      schema: 1,
      stopped: true,
    });
    expect(lifecycle.calls).toEqual([]);
  });

  it("waits until idle, then signals the identity holder and waits for the locks", async () => {
    let polls = 0;
    const lifecycle = fake({
      onKill: (self) => {
        self.current = STOPPED;
      },
      status: (self) => {
        polls += 1;
        if (self.calls.length > 0) {
          return self.current;
        }
        // A departure and then a CI watch keep it busy for the first polls.
        if (polls <= 4) {
          return runningStatus({ idle: false });
        }
        return runningStatus();
      },
    });
    const result = await stopRunner(lifecycle, target());
    expect(result).toEqual({
      locksFree: true,
      method: "signal",
      pid: PID,
      schema: 1,
      stopped: true,
    });
    expect(lifecycle.calls).toEqual([`kill ${PID} SIGTERM`]);
    expect(polls).toBeGreaterThan(5);
  });

  it("leaves a runner that never becomes idle untouched at the timeout", async () => {
    const lifecycle = fake();
    lifecycle.current = runningStatus({ idle: false });
    expect(await stopRunner(lifecycle, target(), 60)).toEqual({
      locksFree: false,
      method: "none",
      pid: PID,
      schema: 1,
      stopped: false,
    });
    expect(lifecycle.calls).toEqual([]);
    expect(lifecycle.elapsed()).toBe(60);
  });

  it("refuses to signal a PID that no longer holds the runner identity", async () => {
    // runner.json names a PID the current identity does not: it may have been recycled.
    for (const status of [
      runningStatus({ identity: { pid: 9999, token: "t" } }),
      runningStatus({ identity_status: "unattested" }),
    ]) {
      const lifecycle = fake();
      lifecycle.current = status;
      // eslint-disable-next-line no-await-in-loop
      expect(await stopRunner(lifecycle, target())).toMatchObject({
        locksFree: false,
        method: "signal",
        pid: PID,
        stopped: false,
      });
      expect(lifecycle.calls).toEqual([]);
    }
    const missing = fake();
    missing.current = runningStatus();
    expect(await stopRunner(missing, target(null))).toMatchObject({ pid: null, stopped: false });
    expect(missing.calls).toEqual([]);
  });

  it("reports a runner that does not exit after the signal", async () => {
    const lifecycle = fake();
    lifecycle.current = runningStatus();
    expect(await stopRunner(lifecycle, target())).toMatchObject({
      locksFree: false,
      method: "signal",
      stopped: false,
    });
    expect(lifecycle.elapsed()).toBe(EXIT_WAIT_SECONDS);
  });
});

function startTarget(t = target(), problems: readonly string[] = []) {
  return {
    ...t,
    check: () => problems,
    spawn: {
      args: ["run", "--root", "/workspace"],
      cliPath: "/game/node_modules/@andornaut/delivery-kit/dist/cli.js",
      cwd: "/workspace",
      env: {},
      node: "/usr/bin/node",
    },
  };
}

describe("deployment receipt drain", () => {
  const sha = "a".repeat(40);
  const sealed = JSON.stringify({ attempt: "gate", digest: "b".repeat(64), schema: 1, sha });
  const ci = JSON.stringify({ attempt: "gate", schema: 2, sha });

  it("recognises missing receipts and the supported pending and prepared formats", () => {
    const { paths } = target();
    expect(deploymentReceipts(paths)).toEqual({ blockers: [], pending: false });
    mkdirSync(paths.deployDir);
    writeFileSync(preparedFile(paths), sealed);
    expect(deploymentReceipts(paths)).toEqual({ blockers: [], pending: false });
    for (const pending of [sealed, ci, `${sha}\n/gated/worktree\n`]) {
      writeFileSync(preparedFile(paths), ci);
      writeFileSync(paths.deployPending, pending);
      expect(deploymentReceipts(paths)).toEqual({ blockers: [], pending: true });
    }
  });

  it.each([
    ["pending", "invalid", ""],
    ["pending", "invalid", `${sha}\n/gated/worktree\nunexpected\n`],
    ["pending", "unreadable", null],
    ["prepared", "invalid", `${sha}\n/gated/worktree\n`],
    ["prepared", "invalid", '{"schema":2'],
    ["prepared", "unreadable", null],
  ] as const)(
    "refuses stop and replacement for a %s receipt that is %s (%j)",
    async (kind, state, text) => {
      const t = startTarget();
      mkdirSync(t.paths.deployDir);
      const file = kind === "prepared" ? preparedFile(t.paths) : t.paths.deployPending;
      if (text === null) {
        mkdirSync(file);
      } else {
        writeFileSync(file, text);
      }
      const blocker = expect.stringContaining(`deploy_${kind}_${state}: ${file}`);
      const report = statusReport(t.paths);
      expect(report).toMatchObject({
        deployment_receipt_blockers: [blocker],
        idle: false,
        idle_blockers: [blocker],
      });
      const lifecycle = fake({
        status: (self) => ({
          ...self.current,
          deployment_receipt_blockers: deploymentReceipts(t.paths).blockers,
        }),
      });
      lifecycle.current = runningStatus();
      expect(await stopRunner(lifecycle, t)).toMatchObject({
        deployment_receipt_blockers: [blocker],
        locksFree: false,
        method: "none",
        stopped: false,
      });
      lifecycle.current = STOPPED;
      expect(await stopRunner(lifecycle, t)).toMatchObject({
        deployment_receipt_blockers: [blocker],
        locksFree: true,
        stopped: false,
      });
      await expect(startRunner(lifecycle, t)).rejects.toThrow(`deploy_${kind}_${state}: ${file}`);
      expect(lifecycle.calls).toEqual([]);
      expect(lifecycle.elapsed()).toBe(0);
      if (text !== null) {
        expect(readFileSync(file, "utf8")).toBe(text);
      }
    },
  );

  it("reports both receipt problems, including a dangling link", () => {
    const { paths } = target();
    mkdirSync(paths.deployDir);
    symlinkSync("missing", paths.deployPending);
    writeFileSync(preparedFile(paths), '{"schema":3}');
    expect(deploymentReceipts(paths)).toEqual({
      blockers: [
        expect.stringContaining(`deploy_prepared_invalid: ${preparedFile(paths)}`),
        expect.stringContaining(`deploy_pending_unreadable: ${paths.deployPending}`),
      ],
      pending: false,
    });
  });
});

describe("runner start", () => {
  it("refuses while either lock is held and starts nothing", async () => {
    for (const status of [
      runningStatus(),
      { ...STOPPED, runner_lock_held: true },
      { ...STOPPED, loop_lock_held: true },
    ]) {
      const t = startTarget();
      const lifecycle = fake({ files: [t.spawn.cliPath] });
      lifecycle.current = status;
      // eslint-disable-next-line no-await-in-loop
      await expect(startRunner(lifecycle, t)).rejects.toThrow(StartRefused);
      expect(lifecycle.calls).toEqual([]);
    }
  });

  it("refuses with the root check's problems and starts nothing", async () => {
    const t = startTarget(target(), ["schedule minute Mon 09:00 of the week is used by a, b"]);
    const lifecycle = fake({ files: [t.spawn.cliPath] });
    const refused = await startRunner(lifecycle, t).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(StartRefused);
    expect(refused).toMatchObject({
      problems: ["schedule minute Mon 09:00 of the week is used by a, b"],
      running: false,
    });
    expect(lifecycle.calls).toEqual([]);
    // A running runner is still refused as running.
    lifecycle.current = runningStatus();
    await expect(startRunner(lifecycle, t)).rejects.toMatchObject({ running: true });
  });

  it("spawns the installed CLI detached and reports the runner's PID", async () => {
    const t = startTarget(target(null));
    const lifecycle = fake({
      files: [t.spawn.cliPath],
      spawnedPid: PID,
      status: (self) => {
        if (self.calls.length === 0 || self.elapsed() < 3) {
          return STOPPED;
        }
        writeFileSync(t.paths.runnerJson, JSON.stringify({ pid: PID, schema: 1 }));
        return runningStatus({ idle: true });
      },
    });
    expect(await startRunner(lifecycle, t)).toEqual({
      method: "spawn",
      pid: PID,
      schema: 1,
      started: true,
      status: { idle: true, running: true },
    });
    expect(lifecycle.calls).toEqual([
      `spawn /usr/bin/node ${t.spawn.cliPath} run --root /workspace /workspace`,
    ]);
  });

  it("does not accept a stale runner.json from an earlier runner", async () => {
    // runner.json still names the previous PID; the spawned runner never records its own.
    const t = startTarget(target(1111));
    const lifecycle = fake({
      files: [t.spawn.cliPath],
      spawnedPid: PID,
      status: (self) =>
        self.calls.length === 0 ? STOPPED : runningStatus({ identity: { pid: 1111, token: "t" } }),
    });
    await expect(startRunner(lifecycle, t)).rejects.toThrow(
      `did not come up within ${START_WAIT_SECONDS} s`,
    );
    expect(lifecycle.elapsed()).toBe(START_WAIT_SECONDS);
  });

  it("fails promptly when the spawned runner exits, and without an installed CLI", async () => {
    const t = startTarget();
    const exited = fake({ exited: true, files: [t.spawn.cliPath] });
    await expect(startRunner(exited, t)).rejects.toThrow("exited during startup");
    expect(exited.elapsed()).toBe(0);
    const missing = fake();
    await expect(startRunner(missing, startTarget())).rejects.toThrow("is missing");
    expect(missing.calls).toEqual([]);
  });
});
