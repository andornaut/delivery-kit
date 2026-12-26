// Runner identity and the read-only status report.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";

import { projectCommand, execute, type Resident, startRunner } from "../lib/adapter.ts";
import { contract, EXIT_INVALID, suite, workspaces } from "../lib/cases.ts";
import { at } from "../lib/time.ts";
import { KIT_ROOT, type Workspace } from "../lib/workspace.ts";

interface Report {
  status: string;
  loadLimit: number | null;
  loadLimitSource: string | null;
}

function kitVersion(): string {
  return (JSON.parse(readFileSync(join(KIT_ROOT, "package.json"), "utf8")) as { version: string })
    .version;
}

function quiet(ws: Workspace): void {
  ws.config = {
    schema: 1,
    cron: "0 * * * *",
    gate: ["true"],
    loadLimit: 24,
  };
  // No delivery is due while these cases run: the next slot is 59 virtual minutes away.
  ws.setClock(at(1), 1);
}

interface RootReport {
  projects: Report[];
  runner: Record<string, unknown>;
}

async function rootReport(ws: Workspace): Promise<RootReport> {
  const result = await execute(projectCommand(ws, ["status"]));
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as RootReport;
}

async function report(ws: Workspace): Promise<Report> {
  return (await rootReport(ws)).projects[0]!;
}

async function started(ws: Workspace): Promise<Resident> {
  const runner = startRunner(ws);
  await runner.until(() => ws.exists("runner.json") && ws.read("runner.lock").trim() !== "");
  return runner;
}

suite("status", () => {
  const workspace = workspaces();

  contract("status reports the effective load limit and its source", async () => {
    const ws = workspace();
    quiet(ws);
    ws.hostCpus = 6;
    const limits = async () => {
      const checked = await execute(projectCommand(ws, ["check"]));
      const reported = await report(ws);
      return { check: checked.code, status: [reported.loadLimit, reported.loadLimitSource] };
    };
    delete ws.config.loadLimit;
    expect(await limits()).toEqual({ check: 0, status: [12, "default"] });
    ws.config.loadLimit = 48;
    expect(await limits()).toEqual({ check: 0, status: [48, "configured"] });
    ws.config.loadLimit = 0;
    expect(await limits()).toEqual({ check: EXIT_INVALID, status: [null, null] });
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
      const result = await rootReport(ws);
      expect(result.projects[0]!.status).toBe("running");
      expect(result.runner).toMatchObject({
        identity: { pid: runner.child.pid },
        identityStatus: "current",
        status: "running",
      });
      expect(JSON.stringify(result)).not.toContain(identity.token);
      expect(ws.read("runner.lock").trim()).toBe(identity.token);
    } finally {
      await runner.stop();
    }
  });
});
