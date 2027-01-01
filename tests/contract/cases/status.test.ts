// Runner identity and the read-only status report.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";

import { projectCommand, execute, type Resident, startRunner } from "../lib/adapter.ts";
import { contract, suite, workspaces } from "../lib/cases.ts";
import { at } from "../lib/time.ts";
import { KIT_ROOT, type Workspace } from "../lib/workspace.ts";

interface Report {
  running: boolean;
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

async function started(ws: Workspace): Promise<Resident> {
  const runner = startRunner(ws);
  await runner.until(() => ws.exists("runner.json") && ws.read("runner.lock").trim() !== "");
  return runner;
}

suite("status", () => {
  const workspace = workspaces();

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
      expect(result.projects[0]!.running).toBe(true);
      expect(result.runner).toMatchObject({
        identityStatus: "current",
        pid: runner.child.pid,
        running: true,
        version: kitVersion(),
      });
      expect(JSON.stringify(result)).not.toContain(identity.token);
      expect(ws.read("runner.lock").trim()).toBe(identity.token);
    } finally {
      await runner.stop();
    }
  });
});
