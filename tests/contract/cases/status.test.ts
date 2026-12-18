// Runner identity and the read-only status report.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";

import { appCommand, execute, type Resident, startRunner } from "../lib/adapter.ts";
import { contract, EXIT_INVALID, suite, workspaces } from "../lib/cases.ts";
import { at } from "../lib/time.ts";
import { KIT_ROOT, type Workspace } from "../lib/workspace.ts";

interface Report {
  delivery: Record<string, unknown>;
  status: string;
  identity_status: string;
  identity: Record<string, unknown> | null;
  load_limit: number | null;
  load_limit_source: string | null;
  control: Record<string, unknown>;
}

function kitVersion(): string {
  return (JSON.parse(readFileSync(join(KIT_ROOT, "package.json"), "utf8")) as { version: string })
    .version;
}

function quiet(ws: Workspace, ci = false): void {
  if (ci) ws.setGithub("owner/game");
  ws.config = {
    schema: 1,
    cron: "0 * * * *",
    gate: ["true"],
    loadLimit: 24,
  };
  // No departure is due while these cases run: the next slot is 59 virtual minutes away.
  ws.setClock(at(1), 1);
}

async function report(ws: Workspace): Promise<Report> {
  const result = await execute(appCommand(ws, ["status"]));
  expect(result.code, result.stderr).toBe(0);
  return (JSON.parse(result.stdout) as { apps: Report[] }).apps[0]!;
}

async function started(ws: Workspace): Promise<Resident> {
  const runner = startRunner(ws);
  await runner.until(() => ws.exists("runner.json") && ws.read("runner.lock").trim() !== "");
  return runner;
}

suite("status", () => {
  const workspace = workspaces();

  contract(
    "paused control with no observation is explicit intent without fabricated phase",
    async () => {
      const ws = workspace({ deliveryState: "paused" });
      quiet(ws);
      const result = await report(ws);
      expect(result.delivery).toEqual({
        ci: null,
        deployment: null,
        last_deployed_sha: null,
        push_sha: null,
      });
      expect(result.control).toMatchObject({
        desired_state: "paused",
        migration_required: false,
        observed: null,
        observed_status: "missing",
        draining: false,
        mismatch: null,
        mismatch_reason: "observation_missing",
      });
    },
  );

  contract("check and status report the effective load limit and its source", async () => {
    const ws = workspace();
    quiet(ws);
    ws.hostCpus = 6;
    const limits = async () => {
      const checked = await execute(appCommand(ws, ["check"]));
      const app = (JSON.parse(checked.stdout) as { apps: Record<string, unknown>[] }).apps[0]!;
      const reported = await report(ws);
      return {
        check: [checked.code, app.loadLimit, app.loadLimitSource],
        status: [reported.load_limit, reported.load_limit_source],
      };
    };
    delete ws.config.loadLimit;
    expect(await limits()).toEqual({ check: [0, 12, "default"], status: [12, "default"] });
    ws.config.loadLimit = 48;
    expect(await limits()).toEqual({ check: [0, 48, "configured"], status: [48, "configured"] });
    ws.config.loadLimit = 0;
    expect(await limits()).toEqual({ check: [EXIT_INVALID, null, null], status: [null, null] });
    expect(ws.effects()).toEqual([]);
  });

  contract("a held lock with the matching token is running with its record", async () => {
    const ws = workspace();
    quiet(ws);
    const runner = await started(ws);
    try {
      const identity = ws.readJson("runner.json");
      expect(identity.pid).toBe(runner.child.pid);
      expect(identity.version).toBe(kitVersion());
      expect(identity.state_dir).toBe(ws.state);
      expect(identity.started_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      const result = await report(ws);
      expect([result.status, result.identity_status]).toEqual(["running", "current"]);
      expect(result.identity).toEqual({ pid: runner.child.pid });
      expect(JSON.stringify(result)).not.toContain(identity.token);
      expect(ws.read("runner.lock").trim()).toBe(identity.token);
    } finally {
      await runner.stop();
    }
  });
});
