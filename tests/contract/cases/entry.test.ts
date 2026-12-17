// Delivery control and the runner's startup preconditions.

import { expect } from "vitest";

import { cli, execute, impl } from "../lib/adapter.ts";
import { contract, EXIT_INVALID, suite, workspaces } from "../lib/cases.ts";
import type { Workspace } from "../lib/workspace.ts";

function minimal(ws: Workspace): void {
  ws.config = {
    schema: 1,
    schedule: { cron: "0 * * * *" },
    gate: ["true"],
    resources: { loadLimit: 24 },
    deploy: { mode: "none", skipPattern: "" },
  };
}

suite("entry", () => {
  const workspace = workspaces();

  contract("pause explicitly adopts a missing record without starting a runner", async () => {
    const ws = workspace({ deliveryState: null });
    minimal(ws);
    const result = await cli(ws, ["pause", "--reason", "operator pause"]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      state: "paused",
      requester: null,
      reason: "operator pause",
      revision: 1,
    });
    expect(ws.readJson("delivery-control.json")).toMatchObject({
      schema: 1,
      desired: { state: "paused" },
      observed: null,
      activities: {},
    });
    expect(ws.exists("runner.lock")).toBe(false);
    expect(ws.exists("runner.json")).toBe(false);
    expect(ws.effects()).toEqual([]);
  });

  contract(
    "pause requires a reason, the removed control forms fail, and corrupt state is preserved",
    async () => {
      const ws = workspace({ deliveryState: null });
      minimal(ws);
      const removed = [
        ["pause"],
        ["pause", "--reason", " "],
        ["pause", "--reason", "hold", "--requester", "game-coordinator"],
        ["control", "--state", "enabled", "--reason", "enable", "--requester", "game-coordinator"],
      ];
      for (const words of removed) {
        expect(await cli(ws, words), words.join(" ")).toMatchObject({ code: 2, stdout: "" });
      }
      expect(ws.exists("delivery-control.json")).toBe(false);
      const corrupt = '{"desired":{"state":"paused"}}\n';
      ws.write("delivery-control.json", corrupt);
      const refused = await cli(ws, ["resume"]);
      expect(refused.code).toBe(1);
      expect(refused.stdout).toBe("");
      expect(ws.read("delivery-control.json")).toBe(corrupt);
      expect(ws.effects()).toEqual([]);
    },
  );

  contract("a Delivery Kit 16 gate object rejects runner startup before any gate", async () => {
    const ws = workspace();
    minimal(ws);
    ws.config.gate = {
      image: "node:24",
      install: "npm ci",
      steps: [{ name: "test", run: "true" }],
    };
    ws.config.resources = { cpus: 4, loadLimit: 24, memoryMiB: 4096 };
    const before = ws.list();
    const result = await execute(impl.run(ws));
    expect(result.code, result.stderr).toBe(EXIT_INVALID);
    expect(result.stderr).toContain(
      '/gate: replaced by an array of commands in Delivery Kit 17, such as ["make lint", ' +
        '"make test"]; image, install and step names are gone',
    );
    expect(result.stderr).toContain(
      "/resources/memoryMiB: removed in Delivery Kit 17 with the gate container",
    );
    expect(ws.list()).toEqual(before);
    expect(ws.effects()).toEqual([]);
  });

  contract("check names status for the removed reports key", async () => {
    const ws = workspace();
    minimal(ws);
    ws.config.reports = { scheduledTicks: true };
    const result = await execute(impl.check(ws));
    expect(result.code).toBe(EXIT_INVALID);
    expect(result.stderr).toContain(
      "/reports: removed in Delivery Kit 17 with scheduled ticks; read delivery state with status",
    );
    expect(ws.effects()).toEqual([]);
  });

  contract("check names the removal of schedule.timezone", async () => {
    const ws = workspace();
    minimal(ws);
    ws.config.schedule = { cron: "0 * * * *", timezone: "America/Toronto" };
    const result = await execute(impl.check(ws));
    expect(result.code).toBe(EXIT_INVALID);
    expect(result.stderr).toContain(
      "/schedule/timezone: removed in Delivery Kit 15; scheduled minutes use the system time zone",
    );
    expect(ws.effects()).toEqual([]);
  });

  contract("check names schedule.cron for the removed schedule.minutes key", async () => {
    const ws = workspace();
    minimal(ws);
    ws.config.schedule = { minutes: ["00"] };
    const result = await execute(impl.check(ws));
    const renamed =
      '/schedule/minutes: replaced by schedule.cron in Delivery Kit 17; ["00"] becomes "0 * * * *"';
    expect(result.code).toBe(EXIT_INVALID);
    expect(result.stderr).toContain(renamed);
    expect(JSON.parse(result.stdout)).toMatchObject({
      apps: [{ appId: ws.app, problems: [expect.stringContaining(renamed)] }],
      ok: false,
      problems: [],
      schema: 1,
    });
    expect(ws.effects()).toEqual([]);
  });
});
