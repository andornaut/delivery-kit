// Runner start spawns the installed CLI detached. Runner stop signals the fixture runner.
import { readFileSync, rmSync } from "node:fs";

import { expect } from "vitest";

import { cli } from "../lib/adapter.ts";
import { CASE_TIMEOUT_MS, contract, EXIT_INVALID, suite, workspaces } from "../lib/cases.ts";
import { at } from "../lib/time.ts";
import type { Workspace } from "../lib/workspace.ts";

function quiet(ws: Workspace): void {
  ws.config = {
    schema: 1,
    git: { main: "main", remote: "origin", github: "" },
    schedule: { departures: ["00"], timezone: "UTC" },
    gate: { image: "unused", install: "", steps: [] },
    resources: { cpus: 4, loadLimit: 24, memoryMiB: 4096 },
    deploy: { mode: "none", skipPattern: "" },
    reports: {},
  };
  // No departure is due while the case runs: the next slot is 59 virtual minutes away.
  ws.setClock(at(1), 1);
}

/** Kill the runner the case started when an assertion failed before it was stopped. */
function reap(ws: Workspace): void {
  if (!ws.exists("runner.identity.json")) return;
  const pid = Number(ws.readJson("runner.identity.json").pid);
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
    "runner start spawns one runner with $bus and runner stop stops it once idle and drained",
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
        const pid = ws.readJson("runner.identity.json").pid;
        expect(start).toMatchObject({
          appId: ws.game,
          method: "spawn",
          pid,
          schema: 1,
          status: { idle: true, running: true },
        });
        if (process.platform === "linux") {
          const argv = readFileSync(`/proc/${String(pid)}/cmdline`, "utf8").split("\0");
          expect(argv.slice(-4)).toEqual(["run", "--app", ws.game, ""]);
        }
        expect(ws.readJson("runner.json").pid).toBe(pid);
        expect(ws.exists("runner.out")).toBe(true);

        const again = await cli(ws, ["runner", "start"]);
        expect([again.code, again.stdout]).toEqual([EXIT_INVALID, ""]);
        expect(again.stderr).toContain("already running; nothing started");
        expect(ws.readJson("runner.identity.json").pid).toBe(pid);

        const stopped = await cli(ws, ["runner", "stop", "--timeout", "120"]);
        expect(stopped.code, stopped.stdout + stopped.stderr).toBe(0);
        expect(JSON.parse(stopped.stdout)).toEqual({
          appId: ws.game,
          locksFree: true,
          method: "signal",
          pid,
          schema: 1,
          stopped: true,
        });
        stoppedCleanly = true;
        // Without Coordination Kit the runner logs its events and writes no event log.
        expect(ws.events().map((event) => event.type)).toContain("runner.started");
        expect(ws.exists("events.jsonl")).toBe(false);
        const status = JSON.parse((await cli(ws, ["status"])).stdout) as Record<string, unknown>;
        expect([status.runner_lock_held, status.loop_lock_held]).toEqual([false, false]);
        // Neither command touches desired delivery control.
        expect((status.control as Record<string, unknown>).desired_state).toBe(desiredState);

        const idle = await cli(ws, ["runner", "stop"]);
        expect(idle.code).toBe(0);
        expect(JSON.parse(idle.stdout)).toMatchObject({ method: "none", pid: null, stopped: true });
      } finally {
        if (!stoppedCleanly) reap(ws);
      }
    },
    CASE_TIMEOUT_MS,
  );
});
