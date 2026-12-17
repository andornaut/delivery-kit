// Apps of a Coordination Kit root: one root runner delivers each app at its configured minute with
// its bus in <root>/.delivery-kit/apps/<id>/bus, writes nothing into the app checkout, uses a
// Delivery Kit 14 bus moved there, and rejects APP on the runner commands and the removed path
// options.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect } from "vitest";

import { cli, execute, impl, startRunner } from "../lib/adapter.ts";
import { CASE_TIMEOUT_MS, contract, EXIT_INVALID, suite, workspaces } from "../lib/cases.ts";
import { nodeConfig } from "../lib/node-adapter.ts";
import { admissionRef, commitWorkflow, serveDeployment } from "../lib/protected-delivery.ts";
import { at } from "../lib/time.ts";
import { githubCheckout, type Workspace, writeJson } from "../lib/workspace.ts";

function configure(ws: Workspace, cron: string): void {
  ws.setGithub(`fixture/${ws.app}`);
  ws.config.schedule = { cron };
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
  return (JSON.parse(result.stdout) as { apps: Record<string, unknown>[] }).apps[0]!;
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
  expect(outcomes).toEqual(types.map((type) => [ws.app, head, type]));
}

suite("apps", () => {
  const workspace = workspaces();

  contract("an operator resumes delivery at the configured minute", async () => {
    const ws = workspace({ deliveryState: null, app: "catalog" });
    expect(ws.state).toBe(join(ws.coordinationRoot, ".delivery-kit", "apps", "catalog", "bus"));
    ws.listApps({ catalog: ws.repo }, { catalog: "Catalog Game" });
    configure(ws, "17 * * * *");
    ws.config.deploy = { mode: "cloudflare" };
    const head = commitWorkflow(ws);
    serveDeployment(ws, head);
    const check = await execute(impl.check(ws));
    expect(check.code, check.stderr).toBe(0);
    expect(JSON.parse(check.stdout)).toEqual({
      apps: [{ appId: "catalog", config: join(ws.repo, "delivery-kit.json"), problems: [] }],
      ok: true,
      problems: [],
      schema: 1,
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
      [{ appId: ws.app, key: String(at(17)) }],
    );
    expectDelivery(ws, head, true);
    // Event details carry the display name Coordination Kit reports.
    const push = ws.events().find((event) => event.type === "push");
    expect(String(push?.detail)).toMatch(/^Catalog Game bus: /u);
  });

  contract(
    "the root runner starts and stops without writing into the app checkout",
    async () => {
      const ws = workspace();
      configure(ws, "0 * * * *");
      ws.setClock(at(1), 1);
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
        const identity = join(ws.rootState, "runner.json");
        if (!stopped && existsSync(identity)) {
          try {
            process.kill(Number(JSON.parse(readFileSync(identity, "utf8")).pid), "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
      expect(ws.exists("runner.json")).toBe(true);
      expect(await status(ws)).toMatchObject({ state: ws.state });
      // Only the app's own delivery-kit.json, which its maintainers commit, is new in the checkout.
      expect(ws.git("status", "--porcelain", "--ignored", "--untracked-files=all")).toBe(
        "?? delivery-kit.json",
      );
    },
    CASE_TIMEOUT_MS,
  );

  contract(
    "one root runner hosts every delivery app and a broken app leaves the others running",
    async () => {
      const ws = workspace();
      configure(ws, "0 * * * *");
      writeJson(ws.configFile, nodeConfig(ws));
      // A second delivery app shares minute 00; a listed app without delivery-kit.json is ignored.
      const second = join(ws.root, "second");
      const plain = join(ws.root, "plain");
      mkdirSync(plain);
      githubCheckout(second, "fixture/second");
      writeJson(join(second, "delivery-kit.json"), { ...nodeConfig(ws), app: "second" });
      ws.listApps({ [ws.app]: ws.repo, plain, second });
      const shared =
        `schedule minute Sun 00:00 of the week is used by ${ws.app}, second` +
        " (168 shared minutes of the week)";
      const check = await execute(impl.bare(ws, ["check"]));
      expect(check.code).toBe(EXIT_INVALID);
      expect(JSON.parse(check.stdout)).toMatchObject({
        apps: [
          { appId: ws.app, problems: [] },
          { appId: "second", problems: [] },
        ],
        ok: false,
        problems: [shared],
      });

      writeJson(join(second, "delivery-kit.json"), { schema: 1 });
      const rootLog = join(ws.rootState, "runner.log");
      const runner = startRunner(ws);
      try {
        await runner.armed();
        expect(readFileSync(rootLog, "utf8")).toMatch(
          new RegExp(`delivery apps: ${ws.app}, second\n.*bus: second: not started: `, "su"),
        );
        const report = await execute(impl.bare(ws, ["status"]));
        expect(report.code, report.stderr).toBe(0);
        const { apps, runner: root } = JSON.parse(report.stdout) as {
          apps: Record<string, unknown>[];
          runner: Record<string, unknown>;
        };
        expect(root).toMatchObject({ runner_lock_held: true, state: ws.rootState });
        expect(apps).toMatchObject([
          { appId: ws.app, problems: [], runner_lock_held: true },
          { appId: "second", problems: [expect.stringContaining("delivery-kit.json is invalid")] },
        ]);
      } finally {
        await runner.stop();
      }
      expect(readFileSync(rootLog, "utf8")).toContain(`bus: ${ws.app}: stopped`);
    },
    CASE_TIMEOUT_MS,
  );

  contract(
    "a Delivery Kit 14 bus moved to <root>/.delivery-kit/apps/<id>/bus is used",
    async () => {
      const ws = workspace({ deliveryState: null, app: "catalog" });
      configure(ws, "42 * * * *");
      // A Delivery Kit 14 workspace kept this app's bus in var/apps/<id>/bus.
      const old = join(ws.coordinationRoot, "var", "apps", ws.app, "bus");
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
      const earlier = `${"e".repeat(64)}:${ws.app}`;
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
        { appId: ws.app, key: `request-${key}` },
      ]);
      expectDelivery(ws, head, false);
      expect(ws.read("events.jsonl")).toBe(before);
      expect(ws.readJson("delivery-control.json").desired).toMatchObject({ reason: "dk14" });
    },
  );

  contract("APP on the runner commands and the removed path options are usage errors", async () => {
    const ws = workspace();
    configure(ws, "0 * * * *");
    const before = ws.list();
    for (const words of [
      ["deliver"],
      ["start", ws.app],
      ["stop", ws.app],
      ["status", ws.app, "--repo", "."],
    ]) {
      const result = await execute(impl.bare(ws, words));
      expect(result, words.join(" ")).toMatchObject({ code: 2, stdout: "" });
    }
    for (const words of [
      ["status", "--state", "."],
      ["check", "--config", "."],
      ["run", "--coordination-root", "."],
    ]) {
      expect(await cli(ws, words), words.join(" ")).toMatchObject({ code: 2, stdout: "" });
    }
    expect(ws.list()).toEqual(before);
    expect(ws.calls()).toEqual([]);
  });
});
