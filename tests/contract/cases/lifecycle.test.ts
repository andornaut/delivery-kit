// Runner start spawns the workspace runner from the running CLI, detached, with the absolute
// workspace. Runner stop signals it once every project is idle.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import { cli, projectCommand } from "../lib/adapter.ts";
import { CASE_TIMEOUT_MS, contract, EXIT_REFUSED, suite, workspaces } from "../lib/cases.ts";
import { at } from "../lib/time.ts";
import { KIT_ROOT, type Workspace } from "../lib/workspace.ts";

function quiet(ws: Workspace): void {
  ws.config = {
    schema: 1,
    cron: "0 * * * *",
    gate: ["true"],
  };
  // No delivery is due while the case runs: the next slot is 59 virtual minutes away.
  ws.setClock(at(1), 1);
}

/** The workspace runner's record `name` in `<workspace>/.delivery-kit`. */
function rootRecord(ws: Workspace, name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(ws.rootState, name), "utf8")) as Record<string, unknown>;
}

/** Kill the runner the case started when an assertion failed before it was stopped. */
function reap(ws: Workspace): void {
  if (!existsSync(join(ws.rootState, "runner.json"))) return;
  const pid = Number(rootRecord(ws, "runner.json").pid);
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

suite("runner lifecycle", () => {
  const workspace = workspaces();

  contract.each([
    { bus: "an existing bus directory", deliveryState: "enabled", desiredState: "enabled" },
    { bus: "no bus directory", deliveryState: null, desiredState: "enabled" },
  ] as const)(
    "start spawns one runner with $bus and stop stops it once idle",
    async ({ deliveryState, desiredState }) => {
      const ws = workspace({ deliveryState });
      quiet(ws);
      if (deliveryState === null) {
        rmSync(ws.state, { recursive: true });
        expect(ws.exists()).toBe(false);
      }
      let stoppedCleanly = false;
      try {
        const started = await cli(ws, ["runner", "start"]);
        expect(started.code, started.stderr).toBe(0);
        const start = JSON.parse(started.stdout) as Record<string, unknown>;
        const pid = rootRecord(ws, "runner.json").pid;
        expect(start).toEqual({
          method: "spawn",
          pid,
          schema: 1,
          started: true,
          status: { idle: true, running: true },
          workspace: ws.coordinationRoot,
        });
        if (process.platform === "linux") {
          const argv = readFileSync(`/proc/${String(pid)}/cmdline`, "utf8").split("\0");
          expect(argv.slice(1)).toEqual([
            realpathSync(join(KIT_ROOT, "dist", "cli.js")),
            "runner",
            "run",
            "--workspace",
            ws.coordinationRoot,
            "",
          ]);
        }
        expect(rootRecord(ws, "runner.json").pid).toBe(pid);
        expect(existsSync(join(ws.rootState, "runner.out"))).toBe(true);

        const again = await cli(ws, ["runner", "start"]);
        expect([again.code, again.stdout]).toEqual([EXIT_REFUSED, ""]);
        expect(JSON.parse(again.stderr)).toEqual({
          error: "runner-active",
          reason: "the runner is already running; nothing started",
          workspace: ws.coordinationRoot,
        });
        expect(rootRecord(ws, "runner.json").pid).toBe(pid);

        const stopped = await cli(ws, ["runner", "stop", "--timeout", "120s"]);
        expect(stopped.code, stopped.stdout + stopped.stderr).toBe(0);
        expect(JSON.parse(stopped.stdout)).toEqual({
          method: "signal",
          pid,
          problems: [],
          schema: 1,
          stopped: true,
          warnings: [],
          workspace: ws.coordinationRoot,
        });
        stoppedCleanly = true;
        // The project runner ran in the workspace runner's process with its own identity in its bus.
        expect(ws.readJson("runner.json").pid).toBe(pid);
        // A start is logged and sends nothing.
        expect(ws.logLines()[0]?.text).toMatch(/^started: next delivery /u);
        expect(ws.coordinationKitStore()).toEqual({});
        const report = JSON.parse((await cli(ws, ["status"])).stdout) as {
          projects: Record<string, unknown>[];
          runner: Record<string, unknown>;
        };
        const status = report.projects[0]!;
        expect(status.status).toBe("not running");
        expect(report.runner).toMatchObject({
          runnerLockHeld: false,
          status: "not running",
        });
        // Neither command touches desired delivery control; the runner enables a missing record.
        expect(status.control).toMatchObject({ desired: { state: desiredState } });

        const idle = await cli(ws, ["runner", "stop"]);
        expect(idle.code).toBe(0);
        expect(JSON.parse(idle.stdout)).toMatchObject({ method: "none", pid: null, stopped: true });
      } finally {
        if (!stoppedCleanly) reap(ws);
      }
    },
    CASE_TIMEOUT_MS,
  );

  contract(
    "a runner whose stderr is the journal stream logs there and writes no log file",
    async () => {
      const ws = workspace({ deliveryState: "enabled" });
      quiet(ws);
      const path = join(ws.root, "journal");
      const fd = openSync(path, "a");
      const { dev, ino } = fstatSync(fd);
      const { argv, cwd, env } = projectCommand(ws, ["runner", "run"]);
      const runner = spawn(argv[0]!, argv.slice(1), {
        cwd,
        env: { ...env, JOURNAL_STREAM: `${dev}:${ino}` },
        stdio: ["ignore", "ignore", fd],
      });
      closeSync(fd);
      const exited = once(runner, "exit");
      const second = join(ws.root, "second");
      try {
        await expect
          .poll(() => readFileSync(path, "utf8"), { timeout: 30_000 })
          .toContain(`\n<6>${ws.project}: started: next delivery `);
        const other = openSync(second, "a");
        const at = fstatSync(other);
        const refused = spawnSync(argv[0]!, argv.slice(1), {
          cwd,
          env: { ...env, JOURNAL_STREAM: `${at.dev}:${at.ino}` },
          stdio: ["ignore", "ignore", other],
        });
        closeSync(other);
        expect(refused.status).toBe(3);
      } finally {
        runner.kill("SIGTERM");
        await exited;
      }
      const lines = readFileSync(path, "utf8").trimEnd().split("\n");
      expect(lines[0]).toMatch(
        new RegExp(`^<6>started \\S+ for workspace: projects ${ws.project}$`, "u"),
      );
      expect(readFileSync(second, "utf8")).toBe(
        "<3>workspace: a runner is already active (runner-active)\n",
      );
      expect(lines.slice(-3)).toEqual([
        "<6>stopping: SIGTERM",
        `<6>${ws.project}: stopped`,
        "<6>stopped",
      ]);
      expect(existsSync(join(ws.rootState, "runner.log"))).toBe(false);
      expect(ws.exists("runner.log")).toBe(false);
    },
    CASE_TIMEOUT_MS,
  );
});
