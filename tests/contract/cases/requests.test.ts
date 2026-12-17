// User-authorized one-off deliveries with real scratch Git. A request
// delivers the local main HEAD it captured.

import { expect } from "vitest";

import { execute, impl } from "../lib/adapter.ts";
import { contract, suite, workspaces } from "../lib/cases.ts";

import type { Workspace } from "../lib/workspace.ts";

function setup(
  ws: Workspace,
  options: { mode?: "none" | "cloudflare"; remote?: string } = {},
): void {
  ws.config = {
    schema: 1,
    git: { main: "main", remote: options.remote ?? "", github: "" },
    schedule: { minutes: ["00"], timezone: "UTC" },
    gate: { image: "unused", install: "", steps: [{ name: "test", run: "true" }] },
    resources: { cpus: 4, loadLimit: 24, memoryMiB: 4096 },
    deploy: { mode: options.mode ?? "none", skipPattern: "" },
    reports: {},
  };
}

async function capture(ws: Workspace, key: string) {
  return execute(impl.deliver(ws, key));
}

/** Docker calls other than the resource reporter's `docker ps`. */
function containers(ws: Workspace) {
  return ws.calls("docker").filter((call) => call.args[0] !== "ps");
}

suite("requests", () => {
  const workspace = workspaces();

  contract(
    "delivery keys must be 1 to 256 safe characters and an invalid key delivers nothing",
    async () => {
      const ws = workspace({ realGit: true });
      // Validation needs no integration; a remote keeps the configuration valid for 1.0.
      setup(ws, { remote: "origin" });
      for (const key of ["../escape", "a b", "a".repeat(257), ""]) {
        const result = await capture(ws, key);
        expect(result.code, key).not.toBe(0);
      }
      expect(ws.list("requests").filter((name) => name.endsWith(".json"))).toEqual([]);
      expect(containers(ws)).toEqual([]);
    },
  );
});
