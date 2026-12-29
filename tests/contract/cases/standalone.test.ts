// Projects of a workspace: one workspace runner delivers each project at its configured minute with
// its bus in <workspace>/.delivery-kit/projects/<id>/bus and writes nothing into the project checkout.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import {
  projectCommand,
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
  ws.setGithub(`fixture/${ws.project}`);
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
  return (JSON.parse(result.stdout) as { projects: Record<string, unknown>[] }).projects[0]!;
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
    .filter((event) => ["gate_passed", "push", "ci_success", deployEvent].includes(event.type))
    .map((event) => [event.commit, event.type]);
  const types = ["gate_passed", "push", "ci_success", deployEvent];
  // The log shortens the commit; the runner's record has all of it.
  expect(ws.read("last-push.sha").trim()).toBe(head);
  expect(outcomes).toEqual(types.map((type) => [head.slice(0, 12), type]));
}

suite("projects", () => {
  const workspace = workspaces();

  contract("an operator resumes delivery at the configured minute", async () => {
    const ws = workspace({ deliveryState: null, project: "catalog" });
    expect(ws.state).toBe(join(ws.coordinationRoot, ".delivery-kit", "projects", "catalog", "bus"));
    ws.listProjects({ catalog: ws.repo });
    configure(ws, "17 * * * *");
    ws.config.deploy = { mode: "cloudflare" };
    const head = commitWorkflow(ws);
    serveDeployment(ws, head);
    const check = await execute(projectCommand(ws, ["check"]));
    expect(check.code, check.stderr).toBe(0);
    expect(JSON.parse(check.stdout)).toEqual({
      projects: [
        {
          projectId: "catalog",
          config: join(ws.repo, "delivery-kit.json"),
          problems: [],
          warnings: [],
        },
      ],
      ok: true,
      problems: [],
      schema: 1,
      warnings: [],
      workspace: ws.coordinationRoot,
    });
    const missing = await cli(ws, ["delivery", "pause"]);
    expect(missing).toMatchObject({ code: 2, stdout: "" });
    expect(missing.stderr).toContain("--reason is required");
    await enable(ws, "publisher window");
    expect(await status(ws)).toMatchObject({
      projectId: "catalog",
      config: join(ws.repo, "delivery-kit.json"),
      repo: ws.repo,
      state: ws.state,
    });

    ws.holdClock(at(16, 59));
    const runner = startRunner(ws);
    try {
      await runner.armed();
      expect(pushes(ws)).toEqual([]);
      // A running clock also ends a sleep that begins after this change.
      ws.setClock(at(16, 59), 60);
      await runner.until(() => ws.events().some((event) => event.type === "deploy_success"));
      await drained(ws, runner);
    } finally {
      await runner.stop();
    }
    expectDelivery(ws, head, true);
  });

  contract("a running runner stops delivering a project that left the workspace", async () => {
    const ws = workspace();
    configure(ws, "17 * * * *");
    offer(ws, ["feature"]);
    ws.holdClock(at(16, 59));
    const runner = startRunner(ws);
    try {
      await runner.armed();
      ws.listProjects({});
      ws.setClock(at(16, 59), 60);
      await runner.until(() => ws.logLines().some(({ text }) => text.includes("no longer lists")));
      expect(pushes(ws)).toEqual([]);
      expect(ws.events()).toEqual([]);
    } finally {
      await runner.stop();
    }
  });

  contract(
    "an initially paused one-off project resumes without restarting and preserves the override",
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
          status: "running",
        });
        const request = await cli(ws, ["delivery", "ship"]);
        expect(request.code, request.stderr).toBe(0);
        expect(JSON.parse(request.stdout)).toEqual({
          state: "pending",
          head: expect.any(String),
          projectId: ws.project,
          schema: 1,
          workspace: ws.coordinationRoot,
        });
        ws.advanceClock(61);
        await sleep(100);
        expect(pushes(ws)).toEqual([]);
        await enable(ws, "operator override");
        ws.setClock(at(1, 10, 1), 60);
        await runner.until(() => ws.events().some((event) => event.type === "ci_success"));
        await drained(ws, runner);
        const observed = await status(ws);
        expect(observed).toMatchObject({
          deliveryMode: "one-off",
          initialEnabled: false,
          control: { desired: { state: "enabled", reason: "operator override" } },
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
          initialEnabled: false,
        });
        ws.advanceClock(3601);
        await sleep(100);
        expect(pushes(ws)).toHaveLength(1);
        expect(ws.events().filter((event) => event.type === "attempt_captured")).toHaveLength(1);
      } finally {
        await replacement.stop();
      }
    },
  );

  contract(
    "the workspace runner starts and stops without writing into the project checkout",
    async () => {
      const ws = workspace();
      configure(ws, "0 * * * *");
      ws.setClock(at(1), 1);
      let stopped = false;
      try {
        const started = await cli(ws, ["runner", "start"]);
        expect(started.code, started.stderr).toBe(0);
        // The project runner logs its start once its state is in place.
        const deadline = Date.now() + 60_000;
        while (
          !ws.logLines().some(({ text }) => text.startsWith("started: ")) &&
          Date.now() < deadline
        ) {
          await sleep(100);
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
      // Only the project's own delivery-kit.json, which its maintainers commit, is new in the checkout.
      expect(ws.git("status", "--porcelain", "--ignored", "--untracked-files=all")).toBe(
        "?? delivery-kit.json",
      );
    },
    CASE_TIMEOUT_MS,
  );

  contract(
    "one workspace runner hosts every delivery project and a broken project leaves the others running",
    async () => {
      const ws = workspace();
      configure(ws, "0 * * * *");
      writeJson(ws.configFile, deliveryConfig(ws));
      // A second delivery project shares minute 00; a listed project without delivery-kit.json is ignored.
      const second = join(ws.root, "second");
      const plain = join(ws.root, "plain");
      mkdirSync(plain);
      githubCheckout(second, "fixture/second");
      writeJson(join(second, "delivery-kit.json"), deliveryConfig(ws));
      ws.listProjects({ [ws.project]: ws.repo, plain, second });
      const shared =
        `schedule minute Sun 00:00 of the week is used by ${ws.project}, second` +
        " (168 shared minutes of the week)";
      const check = await execute(bareCommand(ws, ["check", "--format", "json"]));
      expect(check.code).toBe(EXIT_INVALID);
      expect(JSON.parse(check.stdout)).toMatchObject({
        projects: [
          { projectId: ws.project, problems: [] },
          { projectId: "second", problems: [] },
        ],
        ok: false,
        problems: [{ code: "schedule-shared", message: shared }],
      });

      writeJson(join(second, "delivery-kit.json"), { schema: 1 });
      const rootLog = join(ws.rootState, "runner.log");
      const runner = startRunner(ws);
      try {
        await runner.armed();
        // The first project can be armed before the workspace runner loads the second.
        const failed = new RegExp(
          ` info started \\S+ for workspace: projects ${ws.project}, second\n.* error second: not started: `,
          "su",
        );
        await runner.until(() => failed.test(readFileSync(rootLog, "utf8")));
        const report = await execute(bareCommand(ws, ["status", "--format", "json"]));
        expect(report.code, report.stderr).toBe(0);
        const { projects, runner: root } = JSON.parse(report.stdout) as {
          projects: Record<string, unknown>[];
          runner: Record<string, unknown>;
        };
        expect(root).toMatchObject({ runnerLockHeld: true, state: ws.rootState });
        expect(projects).toMatchObject([
          { projectId: ws.project, problems: [], status: "running" },
          {
            projectId: "second",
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
      expect(ws.logLines().at(-1)).toEqual({ level: "info", text: "stopped" });
      expect(readFileSync(rootLog, "utf8")).toMatch(
        / info stopping: SIGTERM\n\S+ info stopped\n$/u,
      );
    },
    CASE_TIMEOUT_MS,
  );
});
