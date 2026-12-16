// Runner start spawns the installed CLI detached. Runner stop signals the fixture runner.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import { join } from "node:path";

import { expect } from "vitest";

import { cli, execute, impl } from "../lib/adapter.ts";
import { CASE_TIMEOUT_MS, contract, EXIT_INVALID, suite, workspaces } from "../lib/cases.ts";
import { at } from "../lib/time.ts";
import { type Workspace, writeJson } from "../lib/workspace.ts";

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

  contract(
    "starts and drains in a standalone workspace with no coordination installation",
    async () => {
      const ws = workspace({ deliveryState: null });
      quiet(ws);
      const settings = join(ws.repo, "delivery-workspace.json");
      const bus = join(ws.repo, ".delivery-kit", "apps", ws.game, "bus");
      writeJson(settings, {
        schema: 1,
        timezone: "UTC",
        apps: { [ws.game]: { name: "Fixture", path: "." } },
      });
      const run = (words: string[], selectApp = true) => {
        const command = impl.command(ws, words);
        return execute({
          ...command,
          argv: selectApp ? command.argv : command.argv.slice(0, -2),
          cwd: ws.repo,
          env: { ...command.env, DELIVERY_KIT_ROOT: ws.repo },
        });
      };
      expect(existsSync(join(ws.repo, "node_modules", "@andornaut", "coordination-kit"))).toBe(
        false,
      );
      expect((await run(["check-config"])).stdout).toContain("standalone delivery");

      const start = await run(["runner", "start"]);
      let pid: number | undefined;
      try {
        expect(start.code, start.stderr).toBe(0);
        pid = (JSON.parse(start.stdout) as { pid: number }).pid;
        const status = await run(["status"]);
        expect(status.code, status.stderr).toBe(0);
        const inferred = await run(["status"], false);
        expect(inferred.code, inferred.stderr).toBe(0);
        expect(JSON.parse(inferred.stdout)).toMatchObject({ appId: ws.game, identity: { pid } });
        expect(JSON.parse(status.stdout)).toMatchObject({
          appId: ws.game,
          drained: true,
          events: { drained: false },
          identity: { pid },
        });
        const event = JSON.parse(readFileSync(join(bus, "events.jsonl"), "utf8").split("\n")[0]!);
        expect(event).toMatchObject({ appId: ws.game, type: "runner.started" });
        const stop = await run(["runner", "stop"]);
        expect(stop.code, stop.stderr).toBe(0);
        expect(JSON.parse(stop.stdout)).toMatchObject({ locksFree: true, method: "signal", pid });
        pid = undefined;
      } finally {
        if (pid !== undefined) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // The runner already exited.
          }
        }
      }
      writeJson(join(ws.repo, "coordination-kit.json"), {});
      const conflicting = await run(["runner", "start"]);
      expect(conflicting.code).toBe(EXIT_INVALID);
      expect(conflicting.stderr).toContain("cannot select standalone delivery alongside");
    },
    CASE_TIMEOUT_MS,
  );

  contract(
    "uses the adapter at the canonical bus and refuses operator and path mismatches",
    async () => {
      const ws = workspace({ layout: "migrated-apps" });
      quiet(ws);
      ws.scriptCoordinator({ selector: "--app", version: "18.0.0" });
      const adapter = join(ws.coordinator, "fixture-adapter.mjs");
      const app = ws.game;
      const projection = {
        apps: {
          [app]: { busDir: ws.state, configFile: ws.configFile, name: "Fixture", repo: ws.repo },
        },
        schema: 1,
        timezone: "America/Toronto",
        wakeMinutes: [20, 50],
      };
      writeJson(join(ws.coordinator, "delivery-adapter.json"), {
        path: "fixture-adapter.mjs",
        schema: 1,
      });
      writeFileSync(
        adapter,
        `import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
const [flag, root, verb] = args;
const app = ${JSON.stringify(app)};
if (flag !== "--root") process.exit(2);
const body = ${JSON.stringify(projection)};
if (verb === "workspace") {
  if (process.env.ADAPTER_TEST === "wrong-path") body.apps[app].busDir += "-other";
  console.log(JSON.stringify(body));
} else if (verb === "authorize") {
  if (!["allowed", "wrong-app"].includes(process.env.ADAPTER_TEST)) process.exit(1);
  console.log(JSON.stringify({ appId: process.env.ADAPTER_TEST === "wrong-app" ? "other" : app, role: "fixture-tech", schema: 1 }));
} else if (verb === "check-config") {
  console.log(JSON.stringify({ appId: app, problems: [], schema: 1 }));
} else {
  const path = root + "/node_modules/@andornaut/coordination-kit/dist/cli.js";
  const result = spawnSync(process.execPath, [path, ...args], { stdio: "inherit" });
  process.exit(result.status ?? 1);
}
`,
      );
      const run = (words: string[], mode: string) => {
        const command = impl.command(ws, words);
        return execute({ ...command, env: { ...command.env, ADAPTER_TEST: mode } });
      };
      const checked = await run(["check-config"], "allowed");
      expect(checked.code, checked.stderr).toBe(0);
      expect(checked.stdout).toContain("coordinated delivery adapter");
      for (const [mode, message] of [
        ["denied", "authorize failed"],
        ["wrong-app", "authorization did not identify an operator"],
        ["wrong-path", "adapter paths or identity differ"],
      ] as const) {
        const refused = await run(["runner", "start"], mode);
        expect(refused.code, refused.stderr).toBe(EXIT_INVALID);
        expect(refused.stderr).toContain(message);
        expect(ws.exists("runner.identity.json")).toBe(false);
      }
      const started = await run(["runner", "start"], "allowed");
      try {
        expect(started.code, started.stderr).toBe(0);
        expect(JSON.parse(started.stdout)).toMatchObject({ appId: app, method: "spawn" });
        expect(ws.readJson("runner.identity.json")).toMatchObject({ state_dir: ws.state });
        const stopped = await run(["runner", "stop"], "allowed");
        expect(stopped.code, stopped.stderr).toBe(0);
        expect(JSON.parse(stopped.stdout)).toMatchObject({
          appId: app,
          locksFree: true,
          method: "signal",
        });
      } finally {
        if ((await run(["status"], "allowed")).stdout.includes('"runner_lock_held": true')) {
          reap(ws);
        }
      }
    },
    CASE_TIMEOUT_MS,
  );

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
        expect(start).toEqual({
          appId: ws.game,
          method: "spawn",
          pid,
          schema: 1,
          status: { coordinator_cli: expect.anything(), idle: true, running: true },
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
