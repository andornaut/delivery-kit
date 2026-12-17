// Delivery control and the runner's startup preconditions.

import { expect } from "vitest";

import { cli, execute, impl } from "../lib/adapter.ts";
import { contract, EXIT_INVALID, suite, workspaces } from "../lib/cases.ts";
import type { Workspace } from "../lib/workspace.ts";

function minimal(ws: Workspace): void {
  ws.config = {
    schema: 1,
    git: { main: "main", remote: "origin", github: "" },
    schedule: { departures: ["00"] },
    gate: { image: "unused", install: "", steps: [] },
    resources: { cpus: 4, loadLimit: 24, memoryMiB: 4096 },
    deploy: { mode: "none", skipPattern: "" },
    reports: {},
  };
}

suite("entry", () => {
  const workspace = workspaces();

  contract("control explicitly adopts a missing record without starting a runner", async () => {
    const ws = workspace({ deliveryState: null });
    minimal(ws);
    const result = await cli(ws, [
      "control",
      "--state",
      "paused",
      "--reason",
      "operator pause",
      "--requester",
      "game-coordinator",
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      state: "paused",
      requester: "game-coordinator",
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
    "control requires a state and reason, requires explicit requester attribution, and preserves corrupt state",
    async () => {
      const ws = workspace({ deliveryState: null });
      minimal(ws);
      const valid = [
        "control",
        "--state",
        "enabled",
        "--reason",
        "operator enable",
        "--requester",
        "game-coordinator",
      ];
      for (const flag of ["--state", "--reason", "--requester"]) {
        const words = [...valid];
        words.splice(words.indexOf(flag), 2);
        expect((await cli(ws, words)).code).not.toBe(0);
      }
      expect(ws.exists("delivery-control.json")).toBe(false);
      const corrupt = '{"desired":{"state":"paused"}}\n';
      ws.write("delivery-control.json", corrupt);
      const refused = await cli(ws, valid);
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
    const result = await execute(impl.checkConfig(ws));
    expect(result.code, result.stderr).toBe(0);
    expect(ws.calls()).toEqual([]);
  });


});
