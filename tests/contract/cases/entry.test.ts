// The runner's startup preconditions.

import { expect } from "vitest";

import { execute, runCommand } from "../lib/adapter.ts";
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
});
