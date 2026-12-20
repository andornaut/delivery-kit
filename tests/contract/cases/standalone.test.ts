// Apps of a Coordination Kit root: one root runner delivers each app at its configured minute with
// its bus in <root>/.delivery-kit/apps/<id>/bus, writes nothing into the app checkout, and rejects
// APP on the runner commands, an invalid delivery key and an unknown option.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import {
  appCommand,
  bareCommand,
  cli,
  deliveryConfig,
  execute,
  offer,
  startRunner,
} from "../lib/adapter.ts";
import { CASE_TIMEOUT_MS, contract, EXIT_INVALID, suite, workspaces } from "../lib/cases.ts";
import { admissionRef, commitWorkflow, serveDeployment } from "../lib/protected-delivery.ts";
import { at, sleep } from "../lib/time.ts";
import { githubCheckout, SHA, type Workspace, writeJson } from "../lib/workspace.ts";

function configure(ws: Workspace, cron: string): void {
  ws.setGithub(`fixture/${ws.app}`);
  ws.config.cron = cron;
  delete ws.config.deploy;
}

async function enable(ws: Workspace, reason: string): Promise<void> {
  const result = await cli(ws, ["delivery", "resume", "--reason", reason]);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ reason, state: "enabled" });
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
  const deployEvent = deployed ? "deploy_success" : "deploy_skipped";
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
    const check = await execute(appCommand(ws, ["check"]));
    expect(check.code, check.stderr).toBe(0);
    expect(JSON.parse(check.stdout)).toEqual({
      apps: [
        {
          appId: "catalog",
          config: join(ws.repo, "delivery-kit.json"),
          deliveryMode: "scheduled",
          initialEnabled: true,
          loadLimit: 24,
          loadLimitSource: "configured",
          problems: [],
          warnings: [],
        },
      ],
      ok: true,
      problems: [],
      schema: 1,
      warnings: [],
    });
    const missing = await cli(ws, ["delivery", "pause"]);
    expect(missing).toMatchObject({ code: 2, stdout: "" });
    expect(missing.stderr).toContain("delivery pause requires --reason");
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
      await drained(ws, runner);
    } finally {
      await runner.stop();
    }
    expectDelivery(ws, head, true);
    // Event details carry the display name Coordination Kit reports.
    const push = ws.events().find((event) => event.type === "push");
    expect(String(push?.detail)).toMatch(/^Catalog Game bus: /u);
  });

  contract(
    "an initially paused one-off app resumes without restarting and preserves the override",
    async () => {
      const ws = workspace({ deliveryState: null });
      configure(ws, "0 * * * *");
      delete ws.config.cron;
      ws.config.enabled = false;
      offer(ws, ["feature"]);
      ws.holdClock(at(59, 59));
      const runner = startRunner(ws);
      let desired: unknown;
      try {
        await runner.armed();
        expect(await status(ws)).toMatchObject({
          deliveryMode: "one-off",
          initialEnabled: false,
          control: { desired: { state: "paused" } },
          identity: { pid: runner.child.pid },
          runnerLockHeld: true,
        });
        const request = await cli(ws, ["delivery", "ship", "--key", "initial"]);
        expect(request.code, request.stderr).toBe(0);
        expect(JSON.parse(request.stdout)).toMatchObject({ state: "pending", key: "initial" });
        ws.advanceClock(61);
        await sleep(100);
        expect(pushes(ws)).toEqual([]);
        await enable(ws, "operator override");
        ws.advanceClock(10);
        await runner.until(() => ws.events().some((event) => event.type === "ci_success"));
        await drained(ws, runner);
        const observed = await status(ws);
        expect(observed).toMatchObject({
          deliveryMode: "one-off",
          initialEnabled: false,
          control: { desired: { state: "enabled", reason: "operator override" } },
          identity: { pid: runner.child.pid },
        });
        desired = (observed.control as { desired: unknown }).desired;
      } finally {
        await runner.stop();
      }
      expectDelivery(ws, SHA, false);
      const replacement = startRunner(ws);
      try {
        await replacement.armed();
        expect(await status(ws)).toMatchObject({
          control: { desired },
          identity: { pid: replacement.child.pid },
          initialEnabled: false,
        });
        ws.advanceClock(3601);
        await sleep(100);
        expect(pushes(ws)).toHaveLength(1);
        expect(ws.events().filter((event) => event.type === "attempt")).toHaveLength(1);
      } finally {
        await replacement.stop();
      }
    },
  );

  contract(
    "the root runner starts and stops without writing into the app checkout",
    async () => {
      const ws = workspace();
      configure(ws, "0 * * * *");
      ws.setClock(at(1), 1);
      let stopped = false;
      try {
        const started = await cli(ws, ["runner", "start"]);
        expect(started.code, started.stderr).toBe(0);
        const deadline = Date.now() + 60_000;
        while (
          (Object.keys(ws.coordinationKitStore()).length === 0 || ws.list("outbox").length > 0) &&
          Date.now() < deadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const stop = await cli(ws, ["runner", "stop", "--timeout", "2m"]);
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
      writeJson(ws.configFile, deliveryConfig(ws));
      // A second delivery app shares minute 00; a listed app without delivery-kit.json is ignored.
      const second = join(ws.root, "second");
      const plain = join(ws.root, "plain");
      mkdirSync(plain);
      githubCheckout(second, "fixture/second");
      writeJson(join(second, "delivery-kit.json"), deliveryConfig(ws));
      ws.listApps({ [ws.app]: ws.repo, plain, second });
      const shared =
        `schedule minute Sun 00:00 of the week is used by ${ws.app}, second` +
        " (168 shared minutes of the week)";
      const check = await execute(bareCommand(ws, ["check"]));
      expect(check.code).toBe(EXIT_INVALID);
      expect(JSON.parse(check.stdout)).toMatchObject({
        apps: [
          { appId: ws.app, problems: [] },
          { appId: "second", problems: [] },
        ],
        ok: false,
        problems: [{ code: "schedule-shared", message: shared }],
      });

      writeJson(join(second, "delivery-kit.json"), { schema: 1 });
      const rootLog = join(ws.rootState, "runner.log");
      const runner = startRunner(ws);
      try {
        await runner.armed();
        expect(readFileSync(rootLog, "utf8")).toMatch(
          new RegExp(`delivery apps: ${ws.app}, second\n.*bus: second: not started: `, "su"),
        );
        const report = await execute(bareCommand(ws, ["status"]));
        expect(report.code, report.stderr).toBe(0);
        const { apps, runner: root } = JSON.parse(report.stdout) as {
          apps: Record<string, unknown>[];
          runner: Record<string, unknown>;
        };
        expect(root).toMatchObject({ runnerLockHeld: true, state: ws.rootState });
        expect(apps).toMatchObject([
          { appId: ws.app, problems: [], runnerLockHeld: true },
          {
            appId: "second",
            problems: expect.arrayContaining([
              {
                code: "config-invalid",
                message: "/gate: is required",
                path: join(second, "delivery-kit.json"),
              },
            ]),
          },
        ]);
      } finally {
        await runner.stop();
      }
      expect(readFileSync(rootLog, "utf8")).toContain(`bus: ${ws.app}: stopped`);
    },
    CASE_TIMEOUT_MS,
  );

  contract(
    "APP on the runner commands, a removed command, an invalid key and an unknown option are usage errors",
    async () => {
      const ws = workspace();
      configure(ws, "0 * * * *");
      const before = ws.list();
      for (const words of [
        ["delivery", "ship"],
        ["delivery", "ship", ws.app, "--key", "a b"],
        ["delivery", "request", ws.app, "--key", "k"],
        ["runner", "start", ws.app],
        ["runner", "stop", ws.app],
        ["status", ws.app, "--bogus", "."],
      ]) {
        const result = await execute(bareCommand(ws, words));
        expect(result, words.join(" ")).toMatchObject({ code: 2, stdout: "" });
      }
      expect(await cli(ws, ["runner", "run", "--bogus", "."])).toMatchObject({
        code: 2,
        stdout: "",
      });
      expect(ws.list()).toEqual(before);
      expect(ws.calls()).toEqual([]);
    },
  );
});
