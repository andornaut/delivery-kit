// User-authorized one-off deliveries with real scratch Git. A request
// delivers the local main HEAD it captured.

import { expect } from "vitest";

import { execute, impl } from "../lib/adapter.ts";
import { contract, suite, workspaces } from "../lib/cases.ts";

import type { Workspace } from "../lib/workspace.ts";

function setup(ws: Workspace, options: { mode?: "none" | "cloudflare" } = {}): void {
  ws.config = {
    schema: 1,
    schedule: { cron: "0 * * * *" },
    gate: ["true"],
    resources: { loadLimit: 24 },
    deploy: { mode: options.mode ?? "none", skipPattern: "" },
  };
}

async function capture(ws: Workspace, key: string) {
  return execute(impl.deliver(ws, key));
}

/** Whether any gate ran: each gate attempt first opens its gate-logs directory. */
function gated(ws: Workspace): boolean {
  return ws.exists("gate-logs");
}

suite("requests", () => {
  const workspace = workspaces();

  contract(
    "delivery keys must be 1 to 256 safe characters and an invalid key delivers nothing",
    async () => {
      const ws = workspace({ realGit: true });
      // Validation needs no integration.
      setup(ws);
      for (const key of ["../escape", "a b", "a".repeat(257), ""]) {
        const result = await capture(ws, key);
        expect(result.code, key).not.toBe(0);
      }
      expect(ws.list("requests").filter((name) => name.endsWith(".json"))).toEqual([]);
      expect(gated(ws)).toBe(false);
    },
  );
});
