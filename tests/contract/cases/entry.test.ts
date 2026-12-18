// Delivery control and the runner's startup preconditions.

import { expect } from "vitest";

import { appCommand, cli, execute, runCommand } from "../lib/adapter.ts";
import { contract, EXIT_INVALID, suite, workspaces } from "../lib/cases.ts";
import type { Workspace } from "../lib/workspace.ts";

function minimal(ws: Workspace): void {
  ws.config = {
    schema: 1,
    cron: "0 * * * *",
    gate: ["true"],
    loadLimit: 24,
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
    const result = await execute(runCommand(ws));
    expect(result.code, result.stderr).toBe(EXIT_INVALID);
    expect(result.stderr).toContain(
      '/gate: replaced by an array of commands in Delivery Kit 17, such as ["make lint", ' +
        '"make test"]; image, install and step names are gone',
    );
    expect(result.stderr).toContain(
      "/resources: replaced by top-level loadLimit in Delivery Kit 17; cpus and memoryMiB are " +
        "removed with the gate container",
    );
    expect(ws.list()).toEqual(before);
    expect(ws.effects()).toEqual([]);
  });

  contract("check refuses an app key and deploy mode none with pointers", async () => {
    const ws = workspace();
    minimal(ws);
    ws.config.app = ws.app;
    ws.config.deploy = { mode: "none" };
    const result = await execute(appCommand(ws, ["check"]));
    expect(result.code).toBe(EXIT_INVALID);
    for (const problem of [
      "/app: refused; Delivery Kit takes the app from Coordination Kit role list by the directory " +
        "holding this file",
      '/deploy/mode: "none" is refused; remove deploy for no deployment',
    ]) {
      expect(result.stderr).toContain(problem);
    }
    expect(ws.effects()).toEqual([]);
  });

  contract("check names status for the removed reports key", async () => {
    const ws = workspace();
    minimal(ws);
    ws.config.reports = { scheduledTicks: true };
    const result = await execute(appCommand(ws, ["check"]));
    expect(result.code).toBe(EXIT_INVALID);
    expect(result.stderr).toContain(
      "/reports: removed in Delivery Kit 17 with scheduled ticks; read delivery state with status",
    );
    expect(ws.effects()).toEqual([]);
  });

  contract("check points the removed schedule and resources to cron and loadLimit", async () => {
    const ws = workspace();
    minimal(ws);
    delete ws.config.cron;
    ws.config.schedule = { minutes: ["00"] };
    ws.config.resources = { loadLimit: 24 };
    const result = await execute(appCommand(ws, ["check"]));
    const problems = [
      "/resources: replaced by top-level loadLimit in Delivery Kit 17",
      '/schedule: replaced by top-level cron in Delivery Kit 17; ["00"] becomes "0 * * * *"',
      "/cron: is required",
    ];
    expect(result.code).toBe(EXIT_INVALID);
    for (const problem of problems) {
      expect(result.stderr).toContain(problem);
    }
    expect(JSON.parse(result.stdout)).toMatchObject({
      apps: [{ appId: ws.app, problems: [expect.stringContaining(problems.join("\n  "))] }],
      ok: false,
      problems: [],
      schema: 1,
    });
    expect(ws.effects()).toEqual([]);
  });
});
