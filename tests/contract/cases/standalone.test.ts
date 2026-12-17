// Apps addressed by Coordination Kit app ID: state in the checkout's .delivery-kit/bus, a shared
// repository configured and kept outside the checkout, a Delivery Kit 14 bus moved into
// .delivery-kit/bus, and usage errors for a missing APP and the removed path options.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect } from "vitest";

import { cli, execute, impl, startRunner } from "../lib/adapter.ts";
import { CASE_TIMEOUT_MS, contract, suite, workspaces } from "../lib/cases.ts";
import { admissionRef, commitWorkflow, serveDeployment } from "../lib/protected-delivery.ts";
import { at } from "../lib/time.ts";
import { type Workspace, writeJson } from "../lib/workspace.ts";

function configure(ws: Workspace, minutes: string[]): void {
  ws.config.git = { main: "main", remote: "origin", github: `fixture/${ws.game}` };
  ws.config.schedule = { minutes, timezone: "UTC" };
  ws.config.deploy = { mode: "none" };
  ws.config.reports = { scheduledTicks: true };
}

async function enable(ws: Workspace, reason: string): Promise<void> {
  const result = await cli(ws, ["resume", "--reason", reason]);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ reason, requester: null, state: "enabled" });
}

async function status(ws: Workspace): Promise<Record<string, unknown>> {
  const result = await cli(ws, ["status"]);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

function pushes(ws: Workspace) {
  return ws.calls("git").filter((call) => call.args.includes("push"));
}

/** Wait until every message is stored, so no send is in flight when the runner stops. */
async function drained(ws: Workspace, runner: { until(p: () => boolean): Promise<void> }) {
  await runner.until(
    () =>
      ws.list("outbox").every((name) => name === "parked") &&
      Object.keys(ws.coordinationKitStore()).length > 0,
  );
}

function expectDelivery(ws: Workspace, head: string, deployed: boolean): void {
  expect(
    pushes(ws).map((call) => call.args.filter((arg) => arg.startsWith(`${head}:refs/`))),
  ).toEqual([[`${head}:refs/heads/main`, ...(deployed ? [`${head}:${admissionRef(head)}`] : [])]]);
  const deployEvent = deployed ? "deploy_success" : "deploy_disabled";
  const outcomes = ws
    .events()
    .filter((event) =>
      ["gate_passed", "push", "ci_success", deployEvent].includes(String(event.type)),
    )
    .map((event) => [event.appId, event.sha, event.type]);
  const types = deployed
    ? ["gate_passed", "push", "ci_success", deployEvent]
    : ["gate_passed", "push", deployEvent, "ci_success"];
  expect(outcomes).toEqual(types.map((type) => [ws.game, head, type]));
}

suite("apps", () => {
  const workspace = workspaces();

  contract("an operator resumes delivery at the configured minute", async () => {
    const ws = workspace({ deliveryState: null, game: "catalog" });
    expect(ws.state).toBe(join(ws.repo, ".delivery-kit", "bus"));
    configure(ws, ["17"]);
    ws.config.deploy = { mode: "cloudflare" };
    const head = commitWorkflow(ws);
    serveDeployment(ws, head);
    const check = await execute(impl.check(ws));
    expect(check.code, check.stderr).toBe(0);
    expect(JSON.parse(check.stdout)).toEqual({
      appId: "catalog",
      config: join(ws.repo, "delivery-kit.json"),
      ok: true,
      problems: [],
      repo: ws.repo,
      schema: 1,
      state: ws.state,
    });
    const missing = await cli(ws, ["pause"]);
    expect(missing).toMatchObject({ code: 2, stdout: "" });
    expect(missing.stderr).toContain("pause requires --reason");
    await enable(ws, "publisher window");
    expect(await status(ws)).toMatchObject({
      appId: "catalog",
      config: join(ws.repo, "delivery-kit.json"),
      repo: ws.repo,
      state: ws.state,
    });

    ws.holdClock(at(16, 59));
    const runner = startRunner(ws);
    try {
      await runner.armed();
      expect(pushes(ws)).toEqual([]);
      ws.advanceClock(2);
      await runner.until(() => ws.events().some((event) => event.type === "deploy_success"));
      await runner.until(() =>
        ws.events().some((event) => event.type === "scheduled-delivery-status"),
      );
      await drained(ws, runner);
    } finally {
      await runner.stop();
    }
    expect(ws.events().filter((event) => event.type === "scheduled-delivery-status")).toMatchObject(
      [{ appId: ws.game, key: String(at(17)) }],
    );
    expectDelivery(ws, head, true);
  });

  contract(
    "a shared repository keeps its configuration and state outside the checkout",
    async () => {
      const ws = workspace({ external: true });
      configure(ws, ["00"]);
      ws.setClock(at(1), 1);
      expect(ws.configFile.startsWith(join(ws.dataHome, "delivery-kit", "projects"))).toBe(true);
      expect(ws.state).toBe(join(dirname(ws.configFile), "bus"));
      const check = await execute(impl.check(ws));
      expect(check.code, check.stderr).toBe(0);
      expect(JSON.parse(check.stdout)).toMatchObject({
        appId: ws.game,
        config: ws.configFile,
        repo: ws.repo,
        state: ws.state,
      });
      let stopped = false;
      try {
        const started = await cli(ws, ["start"]);
        expect(started.code, started.stderr).toBe(0);
        const deadline = Date.now() + 60_000;
        while (
          (Object.keys(ws.coordinationKitStore()).length === 0 || ws.list("outbox").length > 0) &&
          Date.now() < deadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const stop = await cli(ws, ["stop", "--timeout", "120"]);
        expect(stop.code, stop.stdout + stop.stderr).toBe(0);
        stopped = true;
      } finally {
        if (!stopped && ws.exists("runner.identity.json")) {
          try {
            process.kill(Number(ws.readJson("runner.identity.json").pid), "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
      expect(ws.exists("runner.json")).toBe(true);
      expect(await status(ws)).toMatchObject({ config: ws.configFile, state: ws.state });
      expect(existsSync(join(ws.repo, "delivery-kit.json"))).toBe(false);
      expect(existsSync(join(ws.repo, ".delivery-kit"))).toBe(false);
      expect(ws.git("status", "--porcelain", "--ignored", "--untracked-files=all")).toBe("");
    },
    CASE_TIMEOUT_MS,
  );

  contract("a Delivery Kit 14 bus moved into the checkout is used unchanged", async () => {
    const ws = workspace({ deliveryState: null, game: "catalog" });
    configure(ws, ["42"]);
    // A Delivery Kit 14 workspace kept this app's bus in var/apps/<id>/bus.
    const old = join(ws.coordinationRoot, "var", "apps", ws.game, "bus");
    rmSync(ws.state, { force: true, recursive: true });
    mkdirSync(join(old, "npm-cache"), { recursive: true });
    const updatedAt = "2026-11-09T20:00:00.000Z";
    const desired = { state: "enabled", reason: "dk14", requester: null, updatedAt, revision: 1 };
    writeJson(join(old, "delivery-control.json"), {
      schema: 1,
      revision: 1,
      desired,
      observed: null,
      activities: {},
    });
    const key = "manual-release:2026-12.17_a";
    const head = ws.git("rev-parse", "main");
    const receipt = `${createHash("sha256").update(key).digest("hex")}.json`;
    writeJson(join(old, "requests", receipt), { head, key, state: "pending" });
    const earlier = `${"e".repeat(64)}:${ws.game}`;
    writeJson(join(old, "outbox", `${earlier}.json`), { type: "push" });
    writeFileSync(join(old, "events.jsonl"), '{"type":"push"}\n');
    mkdirSync(dirname(ws.state), { recursive: true });
    renameSync(old, ws.state);
    const before = ws.read("events.jsonl");

    expect(await status(ws)).toMatchObject({ outbox_pending: 1, state: ws.state });
    ws.holdClock(at(17));
    const runner = startRunner(ws);
    try {
      await runner.until(
        () =>
          ws.readJson("requests", receipt).state === "finished" &&
          ws.events().some((event) => event.type === "ci_success"),
      );
      await runner.until(() => earlier in ws.coordinationKitStore());
      await drained(ws, runner);
    } finally {
      await runner.stop();
    }
    expect(ws.readJson("requests", receipt)).toMatchObject({ head, key, state: "finished" });
    expect(ws.events().filter((event) => event.type === "attempt")).toMatchObject([
      { appId: ws.game, key: `request-${key}` },
    ]);
    expectDelivery(ws, head, false);
    expect(ws.read("events.jsonl")).toBe(before);
    expect(ws.readJson("delivery-control.json").desired).toMatchObject({ reason: "dk14" });
  });

  contract("a missing APP and the removed path options are usage errors", async () => {
    const ws = workspace();
    configure(ws, ["00"]);
    const before = ws.list();
    for (const words of [["status"], ["check"], ["start"], ["status", ws.game, "--repo", "."]]) {
      const result = await execute(impl.bare(ws, words));
      expect(result, words.join(" ")).toMatchObject({ code: 2, stdout: "" });
    }
    for (const words of [
      ["status", "--state", "."],
      ["run", "--coordination-root", "."],
    ]) {
      expect(await cli(ws, words), words.join(" ")).toMatchObject({ code: 2, stdout: "" });
    }
    expect(ws.list()).toEqual(before);
    expect(ws.calls()).toEqual([]);
  });
});
