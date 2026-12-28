// Scheduled deliveries use real Git identity with controlled remote and GitHub behaviour; the
// gate commands run with the real sh. Every case drives `run` under the virtual clock.
import { existsSync, mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";

import {
  projectCommand,
  cli,
  execute,
  offer,
  type Resident,
  runCommand,
  startRunnerAt,
} from "../lib/adapter.ts";
import { contract, EXIT_INVALID, EXIT_REFUSED, suite, workspaces } from "../lib/cases.ts";
import { hold } from "../lib/locks.ts";
import {
  admissionRef,
  attachRemote,
  commitWorkflow,
  serveDeployment,
} from "../lib/protected-delivery.ts";
import { at, sleep } from "../lib/time.ts";
import { SHA, type Workspace } from "../lib/workspace.ts";

const GATE_ATTEMPTS = `gate-logs/gate-${SHA.slice(0, 12)}`;

/** Whether any gate ran: each gate attempt first opens its gate-logs directory. */
function gated(ws: Workspace): boolean {
  return ws.exists("gate-logs");
}

/** A delivery every virtual minute by default, from the named GitHub repository. */
function bus(ws: Workspace, options: { cron?: string; github?: string } = {}): void {
  ws.config.cron = options.cron ?? "* * * * *";
  ws.setGithub(options.github ?? "fixture/project");
}

function pushCalls(ws: Workspace) {
  return ws.calls("git").filter((call) => call.args.includes("push"));
}

function pushes(ws: Workspace): number {
  return pushCalls(ws).length;
}

/** The event types the deliveries logged. */
function kinds(ws: Workspace): string[] {
  return ws.events().map((event) => event.type);
}

async function deliverOnce(ws: Workspace, done: () => boolean, speed = 30): Promise<Resident> {
  const runner = await startRunnerAt(ws, at(59, 58), speed);
  try {
    await runner.until(done, 30_000);
    return runner;
  } catch (error) {
    await runner.stop();
    throw error;
  }
}

suite("delivery", () => {
  const workspace = workspaces();

  contract("a gated push skips deploy when all paths match skipPattern", async () => {
    const ws = workspace();
    bus(ws);
    ws.updateControl((c) => (c.git = { files: "README.md\nart/inventory.md" }));
    offer(ws, ["bus/docs"]);
    const runner = await deliverOnce(ws, () => kinds(ws).includes("deploy_skipped"));
    await runner.stop();
    expect(kinds(ws)).toEqual(expect.arrayContaining(["gate_passed", "push", "deploy_skipped"]));
    expect(pushCalls(ws)[0]?.args).toContain("--no-follow-tags");
    expect(pushCalls(ws)[0]?.args).not.toContain(`${SHA}:${admissionRef(SHA)}`);
    expect(ws.read("last-deploy-skipped.sha").trim()).toBe(SHA);
    expect(ws.list(GATE_ATTEMPTS)).toEqual([]);
  });

  contract("a passing gate admits the exact main SHA and observes GitHub deployment", async () => {
    const ws = workspace();
    bus(ws);
    attachRemote(ws);
    const sha = commitWorkflow(ws);
    const { jobsPath, receipt } = serveDeployment(ws, sha);
    const runner = await deliverOnce(ws, () => kinds(ws).includes("deploy_success"));
    await runner.stop();

    const marker = admissionRef(sha);
    expect(pushCalls(ws).map((call) => call.args.slice(call.args.indexOf("push")))).toEqual([
      [
        "push",
        "--porcelain",
        "--atomic",
        "--no-follow-tags",
        "origin",
        `${sha}:refs/heads/main`,
        `${sha}:${marker}`,
      ],
    ]);
    expect(ws.git("ls-remote", "origin", "refs/heads/main", marker).split("\n").sort()).toEqual([
      `${sha}\trefs/heads/main`,
      `${sha}\t${marker}`,
    ]);
    expect(ws.readJson("deploy", `${sha}.completed`)).toEqual({
      attempt: expect.any(String),
      remote: receipt,
      schema: 2,
      sha,
    });

    // Every gate command ran on the host, in order, before the push.
    const log = ws.read("runner.log");
    const steps = [
      "step 1 (echo check) passed",
      "step 2 (echo test) passed",
      `pushed ${sha.slice(0, 12)}`,
    ];
    const at = steps.map((line) => log.indexOf(line));
    expect(
      at.every((index) => index >= 0),
      log,
    ).toBe(true);
    expect([...at].sort((left, right) => left - right)).toEqual(at);
    const calls = ws.calls();
    const push = calls.findIndex((call) => call.tool === "git" && call.args.includes("push"));
    expect(
      calls.findIndex(
        (call) => call.tool === "gh" && call.args.includes(jobsPath + "?per_page=100"),
      ),
    ).toBeGreaterThan(push);
    expect(kinds(ws).indexOf("deploy_success")).toBeGreaterThan(kinds(ws).indexOf("ci_success"));
  });

  contract(
    "restart leaves prepared deployment pending without its exact admission ref",
    async () => {
      const ws = workspace();
      bus(ws, { cron: "0 * * * *" });
      attachRemote(ws);
      const sha = commitWorkflow(ws);
      const marker = admissionRef(sha);
      // Main reached the SHA independently, while the admission marker identifies different bytes.
      ws.git("push", "origin", `${sha}:refs/heads/main`);
      ws.git("push", "origin", `${SHA}:${marker}`);
      const prepared = { attempt: "fixture-prepared", schema: 2, sha };
      ws.write("deploy/prepared.json", JSON.stringify(prepared));
      ws.write(`ci/${sha}.status`, "success\n");
      serveDeployment(ws, sha);
      const runner = await startRunnerAt(ws, at(59, 58), 30);
      try {
        await runner.until(() =>
          runner.output().stdout.includes("no admission tag for exactly this commit"),
        );
      } finally {
        await runner.stop();
      }

      expect(ws.calls("git")).toContainEqual(
        expect.objectContaining({
          args: expect.arrayContaining(["ls-remote", "--refs", "origin", marker]),
        }),
      );
      expect(ws.readJson("deploy", "prepared.json")).toEqual(prepared);
      expect(ws.exists("deploy-pending")).toBe(false);
      expect(ws.exists("last-deploy.sha")).toBe(false);
      expect(kinds(ws)).not.toContain("deploy_success");
      expect(ws.calls("gh")).toEqual([]);
    },
  );

  contract("a restart observes a protected GitHub deployment ending in success", async () => {
    const ws = workspace();
    bus(ws, { cron: "0 * * * *" });
    const sha = commitWorkflow(ws);
    serveDeployment(ws, sha, "absent", 1);
    offer(ws, ["bus/feature"]);
    const runner = await deliverOnce(
      ws,
      () =>
        ws.exists("deploy-pending") &&
        kinds(ws).includes("ci_success") &&
        ws.calls("gh").some((call) => call.args.some((arg) => arg.includes("/actions/workflows/"))),
    );
    await runner.stop();

    expect(ws.readJson("deploy-pending")).toMatchObject({ schema: 2, sha });
    expect(ws.exists("last-deploy.sha")).toBe(false);
    const checked = ws.calls("gh").length;
    const { jobsPath, receipt } = serveDeployment(ws, sha, "success", 2);
    const restarted = await startRunnerAt(ws, at(59, 58, 1), 30);
    try {
      await restarted.until(() => kinds(ws).includes("deploy_success"));
    } finally {
      await restarted.stop();
    }

    const observations = ws.calls("gh").slice(checked);
    expect(observations.some((call) => call.args.includes(jobsPath + "?per_page=100"))).toBe(true);
    expect(ws.read("last-deploy.sha").trim()).toBe(sha);
    expect(ws.exists("deploy-pending")).toBe(false);
    expect(ws.readJson("deploy", `${sha}.completed`)).toMatchObject({
      remote: receipt,
      schema: 2,
      sha,
    });
    expect(pushes(ws)).toBe(1);
  });

  contract(
    "a staging fault after admission recovers the deployment intent on restart",
    async () => {
      const ws = workspace();
      bus(ws, { cron: "0 * * * *" });
      attachRemote(ws);
      const sha = commitWorkflow(ws);
      const { receipt } = serveDeployment(ws, sha);
      // Introduce the fault after the runner has checked for earlier pending deployments.
      ws.config.gate = [`mkdir '${ws.path("deploy-pending")}'`];
      const runner = await deliverOnce(
        ws,
        () => kinds(ws).includes("deploy_failure") && ws.read("active-delivery") === "",
      );
      await runner.stop();

      const marker = admissionRef(sha);
      expect(ws.git("ls-remote", "origin", marker)).toBe(`${sha}\t${marker}`);
      const prepared = ws.readJson("deploy", "prepared.json");
      expect(prepared).toEqual({ attempt: expect.any(String), schema: 2, sha });
      rmdirSync(ws.path("deploy-pending"));
      const restarted = await startRunnerAt(ws, at(59, 58, 1), 30);
      try {
        await restarted.until(() => kinds(ws).includes("deploy_success"));
      } finally {
        await restarted.stop();
      }
      expect(ws.exists("deploy", "prepared.json")).toBe(false);
      expect(ws.exists("deploy-pending")).toBe(false);
      expect(ws.readJson("deploy", `${sha}.completed`)).toEqual({ ...prepared, remote: receipt });
      expect(pushes(ws)).toBe(1);
    },
  );

  contract("a failed gate command never pushes or stages deployment", async () => {
    const ws = workspace();
    bus(ws);
    ws.config.gate = ["echo check", "echo failing >&2; exit 4", "echo never"];
    offer(ws, ["bus/test-input"]);
    const runner = await deliverOnce(ws, () => kinds(ws).includes("gate_failed"));
    await runner.stop();
    const blocked = ws.events().filter((event) => event.type === "gate_failed");
    const step = "step 2 (echo failing >&2; exit 4) exited 4";
    expect(ws.messageBodies()[0]).toContain(`the gate failed for main ${SHA}: ${step}`);
    expect(pushes(ws)).toBe(0);
    expect(ws.exists("deploy-pending")).toBe(false);
    expect(ws.read("gate-failed", SHA)).toContain(
      "gate\nstep 2 (echo failing >&2; exit 4) exited 4\n",
    );
    const [attempt] = ws.list(GATE_ATTEMPTS);
    const payload = ws.path(GATE_ATTEMPTS, attempt!);
    expect(blocked).toEqual([
      {
        commit: SHA.slice(0, 12),
        level: "error",
        text: `gate failed for ${SHA.slice(0, 12)}: ${step}; log ${payload}/2.log (gate_failed)`,
        type: "gate_failed",
      },
    ]);
    expect(readFileSync(`${payload}/1.log`, "utf8")).toBe("check\n");
    expect(readFileSync(`${payload}/2.log`, "utf8")).toBe("failing\n");
    expect(existsSync(`${payload}/3.log`)).toBe(false);
  });

  contract(
    "run accepts no delivery arguments and enforces singleton workspace and project runner locks",
    async () => {
      const ws = workspace();
      bus(ws);
      expect((await execute(projectCommand(ws, ["runner", "run", "--now"]))).code).toBe(2);
      ws.setClock(at(30), 1);
      ws.write("runner.lock", "");
      const runner = await hold(ws.path("runner.lock"));
      try {
        const result = await execute(runCommand(ws), { timeoutMs: 10_000 });
        expect(result.code).toBe(EXIT_INVALID);
        expect(result.stderr).toContain(
          `no delivery project is running: ${ws.project}: a runner is already active`,
        );
      } finally {
        await runner.release();
      }
      // The workspace runner's own lock refuses a second workspace runner before any project starts.
      mkdirSync(ws.rootState, { recursive: true });
      const root = await hold(join(ws.rootState, "runner.lock"));
      try {
        const result = await execute(runCommand(ws), { timeoutMs: 10_000 });
        expect(result.code).toBe(EXIT_REFUSED);
        expect(JSON.parse(result.stderr)).toEqual({
          error: "runner-active",
          reason: "a runner is already active",
          workspace: ws.coordinationRoot,
        });
      } finally {
        await root.release();
      }
      expect(gated(ws)).toBe(false);
    },
  );

  contract("the exact-commit CI watch fails on a failed run of any push workflow", async () => {
    const ws = workspace();
    bus(ws, { github: "fixture/project" });
    delete ws.config.deploy;
    ws.config.ci = { pollSeconds: 1, timeoutSeconds: 1 };
    const runs = [
      { id: 1, name: "Test", status: "completed", conclusion: "success" },
      { id: 2, name: "Unrelated workflow", status: "completed", conclusion: "failure" },
    ];
    ws.updateControl((c) => (c.gh = { checks: { [SHA]: runs } }));
    offer(ws, ["bus/feature"]);
    const runner = await deliverOnce(
      ws,
      () =>
        ws.exists("ci", `${SHA}.status`) &&
        ws.read("ci", `${SHA}.status`).trim() === "failure" &&
        kinds(ws).includes("ci_failure"),
    );
    await runner.stop();
    const paths = ws
      .calls("gh")
      .map((call) => call.args.find((arg) => arg.startsWith("repos/")) ?? "");
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.every((path) => path.startsWith("repos/fixture/project/actions/runs"))).toBe(true);
    expect(paths.some((path) => path.includes(`event=push&head_sha=${SHA}`))).toBe(true);
  });

  contract("delivery recheck records success once reruns of a failed CI pass", async () => {
    const ws = workspace();
    bus(ws, { github: "fixture/project" });
    delete ws.config.deploy;
    ws.config.ci = { pollSeconds: 1, timeoutSeconds: 1 };
    const failed = { id: 2, name: "Test", status: "completed", conclusion: "failure" };
    ws.updateControl((c) => (c.gh = { checks: { [SHA]: [failed] } }));
    offer(ws, ["bus/feature"]);
    const runner = await deliverOnce(ws, () => kinds(ws).includes("ci_failure"));
    try {
      ws.updateControl(
        (c) => (c.gh = { checks: { [SHA]: [{ ...failed, conclusion: "success" }] } }),
      );
      const recheck = await cli(ws, ["delivery", "recheck"]);
      expect(recheck.code, recheck.stderr).toBe(0);
      expect(JSON.parse(recheck.stdout)).toEqual({
        projectId: ws.project,
        schema: 1,
        sha: SHA,
        state: "success",
        workspace: ws.coordinationRoot,
      });
      expect(ws.read("ci", `${SHA}.status`).trim()).toBe("success");
      await runner.until(() => kinds(ws).includes("ci_success"));
      expect(await cli(ws, ["delivery", "recheck"])).toMatchObject({
        code: EXIT_REFUSED,
        stderr: expect.stringContaining('"error":"ci-not-failed"'),
      });
    } finally {
      await runner.stop();
    }
  });

  contract("a runner stopped during a CI watch frees its lock", async () => {
    const ws = workspace();
    bus(ws, { github: "fixture/project" });
    delete ws.config.deploy;
    ws.config.ci = { pollSeconds: 1, timeoutSeconds: 30 };
    ws.updateControl(
      (c) =>
        (c.gh = { default: [{ id: 1, name: "Test", status: "in_progress", conclusion: null }] }),
    );
    offer(ws, ["bus/feature"]);
    const runner = await deliverOnce(
      ws,
      () => ws.exists("ci", `${SHA}.status`) && ws.read("ci", `${SHA}.status`).trim() === "running",
    );
    // Let the delivery itself finish; only the in-runner watch remains.
    await runner.until(
      () =>
        runner.output().stdout.includes(`pushed ${SHA.slice(0, 12)}`) &&
        ws.read("active-delivery") === "",
    );
    await runner.terminateLeader();
    await sleep(300);
    try {
      const probe = await hold(ws.path("runner.lock"), "5>>");
      await probe.release();
      expect(ws.read("ci", `${SHA}.status`).trim()).toBe("running");
      // Without deploy, the push is the whole delivery: nothing is staged for deployment.
      expect(ws.read("last-deploy-skipped.sha").trim()).toBe(SHA);
      expect(kinds(ws)).not.toContain("deploy_skipped");
      expect(ws.exists("deploy-pending")).toBe(false);
    } finally {
      await runner.stop();
    }
  });

  contract(
    "push and deployment stamps are replaced by rename, never rewritten in place",
    async () => {
      const ws = workspace();
      bus(ws);
      const sha = commitWorkflow(ws);
      serveDeployment(ws, sha);
      const stamps = ["last-push", "last-push.sha", "last-deploy", "last-deploy.sha"];
      for (const name of stamps) ws.write(name, "old\n");
      const before = Object.fromEntries(stamps.map((name) => [name, ws.inode(name)]));
      offer(ws, ["bus/feature"]);
      const runner = await deliverOnce(ws, () => ws.read("last-deploy.sha").trim() === sha);
      await runner.stop();
      for (const name of stamps) expect(ws.inode(name), name).not.toBe(before[name]);
      expect(ws.list().filter((name) => name.endsWith(".tmp"))).toEqual([]);
    },
  );
});
