// Runner start spawns the root runner from the running CLI, detached, with the absolute
// Coordination Kit root. Runner stop signals it once every app is idle and drained.
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import { cli } from "../lib/adapter.ts";
import { CASE_TIMEOUT_MS, contract, EXIT_REFUSED, suite, workspaces } from "../lib/cases.ts";
import { at } from "../lib/time.ts";
import { KIT_ROOT, type Workspace } from "../lib/workspace.ts";

function quiet(ws: Workspace): void {
  ws.config = {
    schema: 1,
    git: { main: "main", remote: "origin", github: "" },
    schedule: { minutes: ["00"] },
    gate: { image: "unused", install: "", steps: [] },
    resources: { cpus: 4, loadLimit: 24, memoryMiB: 4096 },
    deploy: { mode: "none", skipPattern: "" },
    reports: {},
  };
  // No departure is due while the case runs: the next slot is 59 virtual minutes away.
  ws.setClock(at(1), 1);
}

/** The root runner's record `name` in `<root>/.delivery-kit`. */
function rootRecord(ws: Workspace, name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(ws.rootState, name), "utf8")) as Record<string, unknown>;
}

/** Kill the runner the case started when an assertion failed before it was stopped. */
function reap(ws: Workspace): void {
  if (!existsSync(join(ws.rootState, "runner.identity.json"))) return;
  const pid = Number(rootRecord(ws, "runner.identity.json").pid);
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
    { bus: "no bus directory", deliveryState: null, desiredState: "unknown" },
  ] as const)(
    "start spawns one runner with $bus and stop stops it once idle and drained",
    async ({ deliveryState, desiredState }) => {
      const ws = workspace({ deliveryState });
      quiet(ws);
      if (deliveryState === null) {
        rmSync(ws.state, { recursive: true });
        expect(ws.exists()).toBe(false);
      }
      let stoppedCleanly = false;
      try {
        const started = await cli(ws, ["start"]);
        expect(started.code, started.stderr).toBe(0);
        const start = JSON.parse(started.stdout) as Record<string, unknown>;
        const pid = rootRecord(ws, "runner.identity.json").pid;
        expect(start).toEqual({
          method: "spawn",
          pid,
          schema: 1,
          started: true,
          status: { idle: true, running: true },
        });
        if (process.platform === "linux") {
          const argv = readFileSync(`/proc/${String(pid)}/cmdline`, "utf8").split("\0");
          expect(argv.slice(1)).toEqual([
            realpathSync(join(KIT_ROOT, "dist", "cli.js")),
            "run",
            "--root",
            ws.coordinationRoot,
            "",
          ]);
        }
        expect(rootRecord(ws, "runner.json").pid).toBe(pid);
        expect(existsSync(join(ws.rootState, "runner.out"))).toBe(true);

        const again = await cli(ws, ["start"]);
        expect([again.code, again.stdout]).toEqual([EXIT_REFUSED, ""]);
        expect(again.stderr).toContain("already running; nothing started");
        expect(rootRecord(ws, "runner.identity.json").pid).toBe(pid);

        // Let the runner.started messages drain before stopping.
        const drained = Date.now() + 60_000;
        const sent = () => Object.keys(ws.coordinationKitStore()).length === 1;
        while ((!sent() || ws.list("outbox").length > 0) && Date.now() < drained) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const stopped = await cli(ws, ["stop", "--timeout", "120"]);
        expect(stopped.code, stopped.stdout + stopped.stderr).toBe(0);
        expect(JSON.parse(stopped.stdout)).toEqual({
          locksFree: true,
          method: "signal",
          pid,
          schema: 1,
          stopped: true,
        });
        stoppedCleanly = true;
        // The app runner ran in the root runner's process with its own identity in its bus.
        expect(ws.readJson("runner.identity.json").pid).toBe(pid);
        // The runner logs and sends its events and writes no event log.
        expect(ws.events().map((event) => event.type)).toContain("runner.started");
        expect(Object.keys(ws.coordinationKitStore())).toHaveLength(1);
        expect(ws.exists("events.jsonl")).toBe(false);
        const report = JSON.parse((await cli(ws, ["status"])).stdout) as {
          apps: Record<string, unknown>[];
          runner: Record<string, unknown>;
        };
        const status = report.apps[0]!;
        expect([status.runner_lock_held, status.loop_lock_held]).toEqual([false, false]);
        expect(report.runner).toMatchObject({
          loop_lock_held: false,
          runner_lock_held: false,
          status: "not running",
        });
        // Neither command touches desired delivery control.
        expect((status.control as Record<string, unknown>).desired_state).toBe(desiredState);

        const idle = await cli(ws, ["stop"]);
        expect(idle.code).toBe(0);
        expect(JSON.parse(idle.stdout)).toMatchObject({ method: "none", pid: null, stopped: true });
      } finally {
        if (!stoppedCleanly) reap(ws);
      }
    },
    CASE_TIMEOUT_MS,
  );
});
