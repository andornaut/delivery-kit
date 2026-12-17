// Delivery control and the runner's startup preconditions.

import { expect } from "vitest";

import { cli, execute, impl } from "../lib/adapter.ts";
import { contract, EXIT_INVALID, suite, workspaces } from "../lib/cases.ts";
import type { Workspace } from "../lib/workspace.ts";

function minimal(ws: Workspace): void {
  ws.config = {
    schema: 1,
    git: { main: "main", remote: "origin", github: "" },
    schedule: { minutes: ["00"] },
    gate: { image: "unused", install: "", steps: [] },
    resources: { cpus: 4, loadLimit: 24, memoryMiB: 4096 },
    deploy: { mode: "none", skipPattern: "" },
    reports: {},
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
    expect(ws.exists("runner.identity.json")).toBe(false);
    expect(ws.calls()).toEqual([]);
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
      expect(ws.calls()).toEqual([]);
    },
  );

  contract("missing memoryMiB rejects runner startup before any container activity", async () => {
    const ws = workspace();
    minimal(ws);
    delete ws.config.resources!.memoryMiB;
    const before = ws.list();
    const result = await execute(impl.run(ws));
    expect(result.code, result.stderr).toBe(EXIT_INVALID);
    expect(result.stderr).toContain("/resources/memoryMiB: is required");
    expect(ws.list()).toEqual(before);
    expect(ws.calls()).toEqual([]);
  });

  contract("the built CLI accepts a game configuration without reports", async () => {
    const ws = workspace();
    minimal(ws);
    delete ws.config.reports;
    const result = await execute(impl.check(ws));
    expect(result.code, result.stderr).toBe(0);
    expect(ws.calls()).toEqual([]);
  });

  contract("check names the removal of schedule.timezone", async () => {
    const ws = workspace();
    minimal(ws);
    ws.config.schedule = { minutes: ["00"], timezone: "America/Toronto" };
    const result = await execute(impl.check(ws));
    expect(result.code).toBe(EXIT_INVALID);
    expect(result.stderr).toContain(
      "/schedule/timezone: removed in Delivery Kit 15; scheduled minutes use the system time zone",
    );
    expect(ws.calls()).toEqual([]);
  });

  contract("check names schedule.minutes for the renamed schedule.departures key", async () => {
    const ws = workspace();
    minimal(ws);
    ws.config.schedule = { departures: ["00"] };
    const result = await execute(impl.check(ws));
    const renamed = "/schedule/departures: renamed to schedule.minutes in Delivery Kit 15";
    expect(result.code).toBe(EXIT_INVALID);
    expect(result.stderr).toContain(renamed);
    expect(JSON.parse(result.stdout)).toMatchObject({
      apps: [{ appId: ws.game, problems: [expect.stringContaining(renamed)] }],
      ok: false,
      problems: [],
      schema: 1,
    });
    expect(ws.calls()).toEqual([]);
  });
});
