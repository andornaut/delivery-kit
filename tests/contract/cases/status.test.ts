// Runner identity and the read-only status report.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";

import { execute, impl, type Resident, startRunner } from "../lib/adapter.ts";
import { contract, EXIT_INVALID, EXIT_REFUSED, suite, workspaces } from "../lib/cases.ts";
import { hold } from "../lib/locks.ts";
import { at } from "../lib/time.ts";
import { KIT_ROOT, type Workspace } from "../lib/workspace.ts";

interface Report {
  delivery: Record<string, unknown>;
  status: string;
  runner_lock_held: boolean;
  loop_lock_held: boolean;
  identity_status: string;
  identity: Record<string, unknown> | null;
  idle: boolean;
  idle_blockers: string[];
  outbox_parked: number | null;
  outbox_pending: number | null;
  queued_branches: number;
  load_limit: number | null;
  load_limit_source: string | null;
  control: {
    desired_state: string;
    desired_status: string;
    migration_required: boolean;
    observed: { state: string; sha: string | null; updatedAt: string } | null;
    observed_status: string;
    draining: boolean;
    mismatch: boolean | null;
    mismatch_reason: string | null;
  };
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
    deploy: { mode: "none", skipPattern: "" },
  };
  // No departure is due while these cases run: the next slot is 59 virtual minutes away.
  ws.setClock(at(1), 1);
}

async function report(ws: Workspace): Promise<Report> {
  const result = await execute(impl.status(ws));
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
      const checked = await execute(impl.check(ws));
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

  contract("a stale record with a free lock is not running and idle", async () => {
    const ws = workspace();
    quiet(ws);
    const runner = await started(ws);
    await runner.stop();
    ws.write("active-departure", "");
    const result = await report(ws);
    expect([result.status, result.runner_lock_held, result.identity_status]).toEqual([
      "not running",
      false,
      "stale",
    ]);
    expect(result.idle).toBe(true);
    expect(result).not.toHaveProperty("drained");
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

  contract(
    "a lock holder whose token does not match the identity record is unattested",
    async () => {
      const ws = workspace();
      quiet(ws);
      await (await started(ws)).stop();
      // A runner between taking runner.lock and writing its token, or one whose identity write
      // failed, holds the lock with no matching token. Truncating the lock reproduces that.
      const holder = await hold(ws.path("runner.lock"), "5>");
      try {
        const result = await report(ws);
        expect([result.status, result.identity_status]).toEqual(["running", "unattested"]);
        expect((await report(ws)).status).toBe("running");
      } finally {
        await holder.release();
      }
    },
  );

  contract("an active delivery and pending work are not idle", async () => {
    const ws = workspace();
    quiet(ws, true);
    ws.write("loop.lock", "");
    const loop = await hold(ws.path("loop.lock"));
    try {
      ws.write("active-departure", "1793556000\n");
      ws.write(
        "deploy-pending",
        JSON.stringify({ attempt: "test", schema: 2, sha: "a".repeat(40) }),
      );
      ws.write(`ci/${"b".repeat(40)}.status`, "running\n");
      ws.write("last-push.sha", "d".repeat(40) + "\n");
      ws.write(
        `requests/${createHash("sha256").update("one").digest("hex")}.json`,
        JSON.stringify({ head: "a".repeat(40), key: "one", state: "started" }),
      );
      const key = "two:release.b";
      ws.write(
        `requests/${createHash("sha256").update(key).digest("hex")}.json`,
        JSON.stringify({ head: "a".repeat(40), key, state: "pending" }),
      );
      const result = await report(ws);
      expect(result.loop_lock_held).toBe(true);
      expect(result.idle).toBe(false);
      const blockers = result.idle_blockers;
      expect(blockers.slice(0, 4)).toEqual([
        "active_delivery",
        "deploy_retry_pending",
        `ci_watch:${"b".repeat(40)}`,
        `ci_watch_unrecorded:${"d".repeat(40)}`,
      ]);
      expect(blockers.slice(4).sort()).toEqual([`request_pending:${key}`, "request_started:one"]);
    } finally {
      await loop.release();
    }
  });

  contract("an earlier event log and cursor are ignored and no message is pending", async () => {
    const ws = workspace();
    quiet(ws);
    ws.write("events.jsonl", '{"schema":1}\n{"schema"');
    ws.write("events.cursor", "{");
    const result = await report(ws);
    expect([result.idle, result.outbox_pending, result.outbox_parked]).toEqual([true, 0, 0]);
    expect(result).not.toHaveProperty("events");
    expect(result).not.toHaveProperty("reporter_blockers");
    expect(result).not.toHaveProperty("observer_adoption");
    expect(result).not.toHaveProperty("observer_adoption_reason");
    expect(result).not.toHaveProperty("coordinator_cli");
    expect(result).not.toHaveProperty("coordination_kit");
  });

  contract("a refused duplicate start leaves the holder's identity token intact", async () => {
    const ws = workspace();
    quiet(ws);
    const runner = await started(ws);
    try {
      const token = ws.read("runner.lock");
      const duplicate = await execute(impl.run(ws), { timeoutMs: 10_000 });
      expect(duplicate.code).toBe(EXIT_REFUSED);
      expect(ws.read("runner.lock")).toBe(token);
      expect((await report(ws)).identity_status).toBe("current");
    } finally {
      await runner.stop();
    }
  });
});
