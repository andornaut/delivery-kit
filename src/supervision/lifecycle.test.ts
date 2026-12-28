import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { type Problem, ProblemsError } from "../lib/problems.ts";
import { deploymentReceipts, preparedFile } from "../state/deployment-receipts.ts";
import { busPaths } from "../state/paths.ts";
import { statusReport } from "../status/status.ts";
import {
  EXIT_WAIT_SECONDS,
  type Lifecycle,
  type RunnerStatus,
  START_WAIT_SECONDS,
  startRunner,
  stopRunner,
  type Target,
} from "./lifecycle.ts";
import type { RunnerService, ServiceState } from "./service.ts";

const PID = 4242;

const STOPPED: RunnerStatus = {
  receiptProblems: [],
  identity: null,
  identityStatus: "stale",
  idle: true,
  runnerLockHeld: false,
};

function runningStatus(fields: Partial<RunnerStatus> = {}): RunnerStatus {
  return {
    receiptProblems: [],
    identity: { pid: PID, token: "t" },
    identityStatus: "current",
    idle: true,
    runnerLockHeld: true,
    ...fields,
  };
}

interface Fake extends Lifecycle {
  current: RunnerStatus;
  readonly calls: string[];
  /** Seconds of fake time elapsed. */
  elapsed(): number;
}

/** A fake lifecycle: `status` decides each status reading from the calls so far. */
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
      return {
        abandon: () => Promise.resolve(),
        exited: () => options.exited ?? false,
        pid: () => options.spawnedPid ?? PID,
      };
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
  return { paths, service: null };
}

/** A fake service that records its calls in `calls`. */
function fakeService(
  calls: string[],
  state: ServiceState,
  on: { start?: (warn?: (text: string) => void) => void; stop?: () => void } = {},
): RunnerService {
  return {
    log: "the log",
    name: "delivery-kit.ck",
    start: (warn) => {
      calls.push("service start");
      on.start?.(warn);
      return () => state.activity !== "running";
    },
    state: () => ({ ...state }),
    stop: () => {
      calls.push("service stop");
      on.stop?.();
    },
  };
}

describe("runner stop", () => {
  it("exits with method none when no runner runs", async () => {
    const lifecycle = fake();
    expect(await stopRunner(lifecycle, target())).toEqual({
      failure: null,
      method: "none",
      pid: null,
      problems: [],
      schema: 1,
      stopped: true,
      warnings: [],
    });
    expect(lifecycle.calls).toEqual([]);
  });

  it("waits until idle, then signals the identity holder and waits for the lock", async () => {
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
        // A delivery and then a CI watch keep it busy for the first polls.
        if (polls <= 4) {
          return runningStatus({ idle: false });
        }
        return runningStatus();
      },
    });
    const result = await stopRunner(lifecycle, target());
    expect(result).toEqual({
      failure: null,
      method: "signal",
      pid: PID,
      problems: [],
      schema: 1,
      stopped: true,
      warnings: [],
    });
    expect(lifecycle.calls).toEqual([`kill ${PID} SIGTERM`]);
    expect(polls).toBeGreaterThan(5);
  });

  it("leaves a runner that never becomes idle untouched at the timeout", async () => {
    const lifecycle = fake();
    lifecycle.current = runningStatus({ idle: false });
    expect(await stopRunner(lifecycle, target(), 60)).toEqual({
      failure: "not-idle",
      method: "none",
      pid: PID,
      problems: [],
      schema: 1,
      stopped: false,
      warnings: [],
    });
    expect(lifecycle.calls).toEqual([]);
    expect(lifecycle.elapsed()).toBe(60);
  });

  it("refuses to signal a PID that no longer holds the runner identity", async () => {
    // runner.json names a PID the current identity does not: it may have been recycled.
    for (const status of [
      runningStatus({ identity: { pid: 9999, token: "t" } }),
      runningStatus({ identityStatus: "unattested" }),
    ]) {
      const lifecycle = fake();
      lifecycle.current = status;
      // eslint-disable-next-line no-await-in-loop
      expect(await stopRunner(lifecycle, target())).toMatchObject({
        failure: "identity",
        method: "none",
        pid: PID,
        stopped: false,
      });
      expect(lifecycle.calls).toEqual([]);
    }
    const missing = fake();
    missing.current = runningStatus();
    expect(await stopRunner(missing, target(null))).toMatchObject({
      failure: "identity",
      method: "none",
      pid: null,
      stopped: false,
    });
    expect(missing.calls).toEqual([]);
  });

  it("stops the service that runs the runner, and one that waits beside a detached runner", async () => {
    for (const [mainPid, calls] of [
      [PID, ["service stop"]],
      [null, ["service stop", `kill ${PID} SIGTERM`]],
    ] as const) {
      const lifecycle = fake({ onKill: (self) => (self.current = STOPPED) });
      lifecycle.current = runningStatus();
      const state: { -readonly [K in keyof ServiceState]: ServiceState[K] } = {
        activity: mainPid === null ? "waiting" : "running",
        pid: mainPid,
      };
      const service = fakeService(lifecycle.calls, state, {
        stop: () => {
          lifecycle.current = STOPPED;
          state.activity = "stopped";
        },
      });
      // eslint-disable-next-line no-await-in-loop
      expect(await stopRunner(lifecycle, { ...target(), service })).toMatchObject({
        failure: null,
        method: "signal",
        pid: PID,
        stopped: true,
      });
      expect(lifecycle.calls).toEqual(calls);
    }
  });

  it("stops a service that waits to restart, and leaves a stopped one alone", async () => {
    const lifecycle = fake();
    const state: { activity: ServiceState["activity"]; pid: null } = {
      activity: "waiting",
      pid: null,
    };
    const service = fakeService(lifecycle.calls, state, {
      stop: () => (state.activity = "stopped"),
    });
    const stopped = { failure: null, method: "none", pid: null, stopped: true };
    expect(await stopRunner(lifecycle, { ...target(), service })).toMatchObject(stopped);
    expect(lifecycle.calls).toEqual(["service stop"]);
    expect(await stopRunner(lifecycle, { ...target(), service })).toMatchObject(stopped);
    expect(lifecycle.calls).toEqual(["service stop"]);
    const stuck = fakeService([], { activity: "waiting", pid: null });
    expect(await stopRunner(lifecycle, { ...target(), service: stuck })).toMatchObject({
      failure: "service",
      stopped: false,
    });
  });

  it("reports a runner that does not exit after the signal", async () => {
    const lifecycle = fake();
    lifecycle.current = runningStatus();
    expect(await stopRunner(lifecycle, target())).toMatchObject({
      failure: "lock",
      method: "signal",
      stopped: false,
    });
    expect(lifecycle.elapsed()).toBe(EXIT_WAIT_SECONDS);
  });
});

function startTarget(t = target(), problems: readonly Problem[] = []) {
  return {
    ...t,
    check: () => problems,
    notify: ["ops", "b/lead"],
    spawn: {
      args: ["runner", "run", "--workspace", "/workspace"],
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

  it("recognises missing receipts and the hosted pending and prepared format", () => {
    const { paths } = target();
    expect(deploymentReceipts(paths)).toEqual({ blockers: [], pending: false, problems: [] });
    mkdirSync(paths.deployDir);
    writeFileSync(preparedFile(paths), ci);
    expect(deploymentReceipts(paths)).toEqual({ blockers: [], pending: false, problems: [] });
    writeFileSync(paths.deployPending, ci);
    expect(deploymentReceipts(paths)).toEqual({ blockers: [], pending: true, problems: [] });
  });

  it.each([
    ["pending", "invalid", ""],
    ["pending", "invalid", `${sha}\n/gated/worktree\n`],
    ["pending", "invalid", sealed],
    ["pending", "unreadable", null],
    ["prepared", "invalid", sealed],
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
      const problem = { code: `deploy-receipt-${state}`, message: expect.any(String), path: file };
      const report = statusReport(t.paths);
      expect(report).toMatchObject({
        idle: false,
        idleBlockers: [blocker],
      });
      const lifecycle = fake({
        status: (self) => ({
          ...self.current,
          receiptProblems: deploymentReceipts(t.paths).problems,
        }),
      });
      lifecycle.current = runningStatus();
      expect(await stopRunner(lifecycle, t)).toMatchObject({
        failure: "receipts",
        method: "none",
        problems: [problem],
        stopped: false,
        warnings: [],
      });
      lifecycle.current = STOPPED;
      expect(await stopRunner(lifecycle, t)).toMatchObject({
        problems: [problem],
        stopped: false,
      });
      await expect(startRunner(lifecycle, t)).rejects.toThrow(`${file}: the ${kind} deployment`);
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
    expect(deploymentReceipts(paths)).toMatchObject({
      blockers: [
        expect.stringContaining(`deploy_prepared_invalid: ${preparedFile(paths)}`),
        expect.stringContaining(`deploy_pending_unreadable: ${paths.deployPending}`),
      ],
      pending: false,
      problems: [
        { code: "deploy-receipt-invalid", path: preparedFile(paths) },
        { code: "deploy-receipt-unreadable", path: paths.deployPending },
      ],
    });
  });
});

describe("runner start", () => {
  it("refuses while the runner lock is held and starts nothing", async () => {
    for (const status of [runningStatus(), { ...STOPPED, runnerLockHeld: true }]) {
      const t = startTarget();
      const lifecycle = fake({ files: [t.spawn.cliPath] });
      lifecycle.current = status;
      // eslint-disable-next-line no-await-in-loop
      await expect(startRunner(lifecycle, t)).rejects.toMatchObject({ code: "runner-active" });
      expect(lifecycle.calls).toEqual([]);
    }
  });

  it("refuses with the workspace check's problems and starts nothing", async () => {
    const shared = { code: "schedule-shared", message: "minute Mon 09:00 is shared" };
    const t = startTarget(target(), [shared]);
    const lifecycle = fake({ files: [t.spawn.cliPath] });
    const refused = await startRunner(lifecycle, t).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ProblemsError);
    expect(refused).toMatchObject({ problems: [shared] });
    expect(lifecycle.calls).toEqual([]);
    // A running runner is still refused as running.
    lifecycle.current = runningStatus();
    await expect(startRunner(lifecycle, t)).rejects.toMatchObject({
      code: "runner-active",
    });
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
      `spawn /usr/bin/node ${t.spawn.cliPath} runner run --workspace /workspace /workspace`,
    ]);
  });

  it("starts the installed service instead, with the same result, and records the recipients", async () => {
    const t = startTarget(target());
    const lifecycle = fake({ files: [t.spawn.cliPath] });
    const service = fakeService(
      lifecycle.calls,
      { activity: "running", pid: PID },
      { start: () => (lifecycle.current = runningStatus()) },
    );
    expect(await startRunner(lifecycle, { ...t, service })).toMatchObject({
      method: "spawn",
      pid: PID,
      started: true,
    });
    expect(lifecycle.calls).toEqual(["service start"]);
    expect(readFileSync(t.paths.runnerNotify, "utf8")).toBe("ops\nb/lead\n");
    lifecycle.current = STOPPED;
    await startRunner(lifecycle, { ...t, notify: [], service });
    expect(readFileSync(t.paths.runnerNotify, "utf8")).toBe("");
  });

  it("stops the service when its runner exits during startup", async () => {
    const t = startTarget();
    const lifecycle = fake({ files: [t.spawn.cliPath] });
    const service = fakeService(lifecycle.calls, { activity: "waiting", pid: null });
    await expect(startRunner(lifecycle, { ...t, service })).rejects.toThrow("see the log");
    expect(lifecycle.calls).toEqual(["service start", "service stop"]);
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
      `did not come up within ${START_WAIT_SECONDS} s and was left running`,
    );
    expect(lifecycle.elapsed()).toBe(START_WAIT_SECONDS);
  });

  it("is refused as active when another start got the lock first", async () => {
    const t = startTarget();
    const lifecycle = fake({
      exited: true,
      files: [t.spawn.cliPath],
      spawnedPid: 1111,
      status: (self) => (self.calls.length === 0 ? STOPPED : runningStatus()),
    });
    await expect(startRunner(lifecycle, t)).rejects.toMatchObject({ code: "runner-active" });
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
