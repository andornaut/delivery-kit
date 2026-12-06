// Scheduled departures use real Git identity with controlled remote, Docker, GitHub and Wrangler
// behaviour. Every case drives `run` under the virtual clock.
import { mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { expect } from "vitest";

import { execute, impl, type Resident, startRunner, startRunnerAt } from "../lib/adapter.ts";
import { CASE_TIMEOUT_MS, contract, EXIT_REFUSED, suite, workspaces } from "../lib/cases.ts";
import { hold } from "../lib/locks.ts";
import { at, LOAD_WAIT_SECONDS, sleep } from "../lib/time.ts";
import { type Call, SHA, type Workspace } from "../lib/workspace.ts";

const RECIPIENT = "00000000-0000-4000-8000-000000000001";
const EVERY_MINUTE = Array.from({ length: 60 }, (_, m) => String(m).padStart(2, "0"));
const WRANGLER_CONFIG =
  '{"name":"fixture","compatibility_date":"2025-01-01","assets":{"directory":"./dist"}}\n';
const WRANGLER_PACKAGE = {
  bin: { wrangler: "bin/wrangler.js" },
  name: "wrangler",
  type: "module",
  version: "4.0.0",
};
const GATE_ATTEMPTS = `gate-logs/gate-${SHA.slice(0, 12)}`;

/** The gate outputs 1.0 copies out of its container with docker cp. */
function copiedOut(ws: Workspace): string[] {
  return ws
    .calls("docker")
    .filter((call) => call.args[0] === "cp" && (call.args.at(-2) ?? "").includes(":"))
    .map((call) => call.args.at(-2) ?? "")
    .map((source) => source.slice(source.indexOf(":") + 1));
}

/** Keep reports local and default to a departure every virtual minute. */
function bus(
  ws: Workspace,
  options: { departures?: string[]; github?: string; reports?: boolean } = {},
): void {
  ws.config.schedule = {
    departures: options.departures ?? EVERY_MINUTE,
    timezone: "America/Toronto",
  };
  ws.config.git = { main: "main", remote: "origin", github: options.github ?? "" };
  if (options.reports ?? true) {
    ws.writeRegistry({
      schema: 1,
      revision: 1,
      harness: "codex",
      roles: { "game-coordinator": { conversations: { codex: RECIPIENT } } },
    });
    ws.config.reports = { project: "Fixture", recipient: "game-coordinator" };
  }
}

function pushCalls(ws: Workspace) {
  return ws.calls("git").filter((call) => call.args.includes("push"));
}

function pushes(ws: Workspace): number {
  return pushCalls(ws).length;
}

function deployRecord(ws: Workspace, ...path: string[]) {
  const record = ws.readJson<{ attempt: unknown; digest: string; schema: number; sha: string }>(
    ...path,
  );
  expect(record).toEqual({
    attempt: expect.anything(),
    digest: expect.stringMatching(/^[0-9a-f]{64}$/u),
    schema: 1,
    sha: SHA,
  });
  return record;
}

function expectUpload(ws: Workspace, call: Call): void {
  expect(dirname(call.cwd)).toBe(ws.path("deploy"));
  expect(basename(call.cwd)).toMatch(/^upload-/u);
  expect(call).toMatchObject({
    config: WRANGLER_CONFIG,
    dist: { "index.html": SHA.slice(0, 8) },
    gitMetadata: false,
    manifest: WRANGLER_PACKAGE,
  });
  expect(call.args).toEqual(
    expect.arrayContaining(["--config", "wrangler.jsonc", "--tag", "--message", "--no-bundle"]),
  );
}

/**
 * Gate container steps: one install and one full gate per gated tree, run as `docker exec` steps
 * in one created container.
 */
function containers(ws: Workspace) {
  return ws.calls("docker").filter((call) => {
    if (call.args[0] === "run") return true;
    if (call.args[0] !== "exec") return false;
    if (call.args.some((arg) => arg.startsWith("EXPECTED_TREE="))) return false;
    const script = call.args.at(-1) ?? "";
    return script.startsWith("set -e") || script.includes("cd /tmp/work && ");
  });
}

function deploys(ws: Workspace) {
  return ws.calls("wrangler");
}

/** The event types a departure appended; runner.started belongs to every start. */
function kinds(ws: Workspace): string[] {
  return ws
    .events()
    .map((event) => String(event.type))
    .filter((type) => type !== "runner.started");
}

async function departOnce(ws: Workspace, done: () => boolean, speed = 30): Promise<Resident> {
  const runner = await startRunnerAt(ws, at(59, 58), speed);
  try {
    await runner.until(done, 30_000);
    return runner;
  } catch (error) {
    await runner.stop();
    throw error;
  }
}

suite("departure", () => {
  const workspace = workspaces();

  contract("a gated push skips deploy when all paths match skipPattern", async () => {
    const ws = workspace();
    bus(ws);
    ws.updateControl((c) => (c.git = { files: "README.md\nart/inventory.md" }));
    impl.offer(ws, ["bus/docs"]);
    const runner = await departOnce(ws, () => kinds(ws).includes("deploy_skipped"));
    await runner.stop();
    expect(kinds(ws)).toEqual(expect.arrayContaining(["gate_passed", "push", "deploy_skipped"]));
    expect(deploys(ws)).toEqual([]);
    expect(ws.read("last-deploy-skipped.sha").trim()).toBe(SHA);
    const attempts = ws.list(GATE_ATTEMPTS);
    expect(attempts).toEqual([expect.stringMatching(/^attempt\..+\.json$/u)]);
    expect(ws.readJson(`${GATE_ATTEMPTS}/${attempts[0]!}`)).toMatchObject({
      association: { slot: expect.any(Number) },
      nextBoundary: "closed",
      owner: { appId: ws.game, kind: "runner" },
      payload: null,
      sha: SHA,
      status: "passed",
    });
  });

  contract(
    "a range under docs/ pushes without a gate container, watches CI and never deploys",
    async () => {
      const ws = workspace();
      bus(ws);
      ws.updateControl(
        (c) => (c.git = { files: "docs/reference/runner.md\ndocs/guides/upgrading.md" }),
      );
      impl.offer(ws, ["bus/docs"]);
      const runner = await departOnce(ws, () => kinds(ws).includes("ci_success"));
      await runner.stop();
      expect(pushes(ws)).toBe(1);
      expect(containers(ws)).toEqual([]);
      expect(deploys(ws)).toEqual([]);
      expect(ws.exists("deploy-pending")).toBe(false);
      expect(ws.read("last-deploy-skipped.sha").trim()).toBe(SHA);
      // The inputs of coordination-kit's COMPLETE projection: gate skipped, push, CI, deployment.
      const outcome = (type: string) => {
        const event = ws.events().find((row) => row.type === type);
        return [event?.kind, event?.status, event?.sha];
      };
      expect(outcome("gate_skipped")).toEqual(["gate", "skipped", SHA]);
      expect(outcome("push")).toEqual(["push", "ok", SHA]);
      expect(outcome("deploy_skipped")).toEqual(["deploy", "skipped", SHA]);
      expect(outcome("ci_success")).toEqual(["ci", "ok", SHA]);
      expect(kinds(ws)).not.toContain("gate_passed");
      expect(kinds(ws)).not.toContain("complete");
    },
  );

  contract("a failed upload retains the sealed payload and retries after restart", async () => {
    const ws = workspace();
    bus(ws, { departures: ["00"] });
    ws.updateControl((c) => {
      c.git = { files: "README.md\npublic/art/images/example.png" };
      c.wrangler = { fail: true };
    });
    impl.offer(ws, ["bus/feature"]);
    const runner = await departOnce(
      ws,
      () => ws.exists("deploy-pending") && kinds(ws).includes("deploy_failure"),
    );
    await runner.stop();
    const pending = deployRecord(ws, "deploy-pending");
    const payload = ["deploy", "payloads", pending.digest];
    expect(ws.read(...payload, "dist", "index.html")).toBe(SHA.slice(0, 8));
    expect(ws.read(...payload, "wrangler.jsonc")).toBe(WRANGLER_CONFIG);
    expect(ws.readJson(...payload, "node_modules", "wrangler", "package.json")).toEqual(
      WRANGLER_PACKAGE,
    );
    expect(deploys(ws)).toHaveLength(1);
    expectUpload(ws, deploys(ws)[0]!);
    expect(containers(ws)).toHaveLength(2);
    expect(pushes(ws)).toBe(1);

    ws.updateControl((c) => (c.wrangler = {}));
    const restarted = await startRunnerAt(ws, at(59, 58, 1), 30);
    try {
      await restarted.until(
        () => !ws.exists("deploy-pending") && kinds(ws).includes("deploy_success"),
      );
    } finally {
      await restarted.stop();
    }
    expect(ws.read("last-deploy.sha").trim()).toBe(SHA);
    expect(ws.exists("deploy", `${SHA}.completed`)).toBe(true);
    expect(deploys(ws)).toHaveLength(2);
    expectUpload(ws, deploys(ws)[1]!);
    expect(containers(ws)).toHaveLength(2);
    expect(pushes(ws)).toBe(1);
  });

  contract("a passing gate seals its deploy payload before the exact push", async () => {
    const ws = workspace();
    bus(ws);
    ws.env.DK_FAKE_DEPLOY_BUS = ws.state;
    impl.offer(ws, ["bus/feature"]);
    const runner = await departOnce(ws, () => kinds(ws).includes("deploy_success"));
    await runner.stop();
    expect(deploys(ws)).toHaveLength(1);
    expectUpload(ws, deploys(ws)[0]!);
    expect(pushCalls(ws)).toEqual([
      expect.objectContaining({
        args: expect.arrayContaining([`${SHA}:refs/heads/main`]),
        payloadReady: true,
        prepared: {
          attempt: expect.anything(),
          digest: expect.stringMatching(/^[0-9a-f]{64}$/u),
          schema: 1,
          sha: SHA,
        },
      }),
    ]);
    expect(copiedOut(ws)).toEqual([
      "/tmp/gate-logs/.",
      "/tmp/work/dist/.",
      "/tmp/work/node_modules/.",
    ]);
    const calls = ws.calls();
    const identity = calls.findIndex(
      (call) =>
        call.tool === "docker" &&
        call.args.includes(`EXPECTED_COMMIT=${SHA}`) &&
        call.args.includes(`EXPECTED_TREE=${ws.git("rev-parse", `${SHA}^{tree}`)}`),
    );
    expect(identity).toBeGreaterThan(-1);
    const identityCall = calls[identity]!;
    const container = identityCall.args[identityCall.args.indexOf("sh") - 1]!;
    const state = JSON.parse(
      readFileSync(`${ws.fakeDir}/containers/${container}.json`, "utf8"),
    ) as { verified: boolean };
    expect(state.verified).toBe(true);
    const gate = calls.findIndex(
      (call) => call.tool === "docker" && (call.args.at(-1) ?? "").startsWith("set -e"),
    );
    const copy = calls.findIndex(
      (call) =>
        call.tool === "docker" && (call.args.at(-2) ?? "").endsWith(":/tmp/work/node_modules/."),
    );
    const push = calls.findIndex((call) => call.tool === "git" && call.args.includes("push"));
    const deploy = calls.findIndex((call) => call.tool === "wrangler");
    expect(gate).toBeGreaterThan(identity);
    expect(copy).toBeGreaterThan(gate);
    expect(push).toBeGreaterThan(copy);
    expect(deploy).toBeGreaterThan(push);
  });

  contract("missing gated Wrangler blocks the push with an infrastructure diagnostic", async () => {
    const ws = workspace();
    bus(ws);
    const remote = ws.remoteHead;
    ws.updateControl((c) => (c.docker = { noWrangler: true }));
    impl.offer(ws, ["bus/feature"]);
    const runner = await departOnce(ws, () =>
      ws.events().some((event) => event.status === "blocked"),
    );
    const result = await runner.stop();
    expect(pushes(ws)).toBe(0);
    expect(ws.remoteHead).toBe(remote);
    expect(ws.exists("deploy-pending")).toBe(false);
    expect(ws.exists("deploy", "prepared.json")).toBe(false);
    expect(deploys(ws)).toEqual([]);
    expect(result.stdout).toMatch(/wrangler/iu);
    expect(result.stdout).toMatch(/missing|not found|enoent|must provide/iu);
  });

  contract(
    "a staging fault after push retains the prepared payload for the next departure",
    async () => {
      const ws = workspace();
      bus(ws, { departures: ["00"] });
      ws.env.DK_FAKE_DEPLOY_BUS = ws.state;
      // A directory at the pending record path makes promotion fail after the push.
      mkdirSync(ws.path("deploy-pending"));
      impl.offer(ws, ["bus/feature"]);
      const runner = await departOnce(
        ws,
        () => kinds(ws).includes("deploy_failure") && ws.read("active-departure") === "",
      );
      await runner.stop();
      expect(pushes(ws)).toBe(1);
      expect(ws.remoteHead).toBe(SHA);
      const failure = ws.events().find((event) => event.type === "deploy_failure");
      expect(String(failure?.detail)).toContain(`Deployment of pushed ${SHA} could not be staged`);
      const prepared = deployRecord(ws, "deploy", "prepared.json");
      expect(pushCalls(ws)[0]).toMatchObject({ payloadReady: true, prepared });
      expect(ws.read("deploy", "payloads", prepared.digest, "dist", "index.html")).toBe(
        SHA.slice(0, 8),
      );
      expect(deploys(ws)).toEqual([]);
      expect(containers(ws)).toHaveLength(2);

      rmdirSync(ws.path("deploy-pending"));
      const callsBeforeRestart = ws.calls().length;
      const restarted = await startRunnerAt(ws, at(59, 58, 1), 30);
      try {
        await restarted.until(() => kinds(ws).includes("deploy_success"));
      } finally {
        await restarted.stop();
      }
      expect(ws.exists("deploy", "prepared.json")).toBe(false);
      expect(ws.exists("deploy-pending")).toBe(false);
      expect(ws.read("last-deploy.sha").trim()).toBe(SHA);
      expect(deploys(ws)).toHaveLength(1);
      expectUpload(ws, deploys(ws)[0]!);
      const calls = ws.calls().slice(callsBeforeRestart);
      const remoteRead = calls.findIndex(
        (call) => call.tool === "git" && call.args.includes("ls-remote"),
      );
      expect(remoteRead).toBeGreaterThanOrEqual(0);
      expect(calls.findIndex((call) => call.tool === "wrangler")).toBeGreaterThan(remoteRead);
      expect(containers(ws)).toHaveLength(2);
      expect(pushes(ws)).toBe(1);
    },
  );

  contract(
    "a failed gate or install never pushes or stages deployment",
    async () => {
      for (const failure of ["gateFail", "installFail"] as const) {
        const ws = workspace();
        bus(ws);
        ws.updateControl((c) => (c.docker = { [failure]: true }));
        impl.offer(ws, ["bus/test-input"]);
        const blocked = failure === "gateFail" ? "blocked-full-gate" : "blocked-install";
        const runner = await departOnce(ws, () => kinds(ws).includes(blocked));
        await runner.stop();
        expect(ws.events().filter((event) => event.type === blocked)).toEqual([
          expect.objectContaining({ kind: "gate", status: "failed" }),
        ]);
        expect(pushes(ws), failure).toBe(0);
        expect(ws.exists("deploy-pending"), failure).toBe(false);
        expect(deploys(ws), failure).toEqual([]);
        // Only the gate logs are copied out of a failed gate.
        const outputs = copiedOut(ws).filter((source) => source !== "/tmp/gate-logs/.");
        expect(outputs, failure).toEqual([]);
        const files = ws.list(GATE_ATTEMPTS);
        const receipt = files.find((file) => file.endsWith(".json"))!;
        expect(files).toContain(receipt.slice(0, -5));
        const payload = ws.path(GATE_ATTEMPTS, receipt.slice(0, -5));
        expect(ws.readJson(`${GATE_ATTEMPTS}/${receipt}`)).toMatchObject({
          nextBoundary: "operator confirms diagnostic use ended",
          payload,
          sha: SHA,
          status: "step-failed",
        });
        expect(readFileSync(`${payload}/commit.sha`, "utf8").trim()).toBe(SHA);
      }
    },
    CASE_TIMEOUT_MS,
  );

  contract(
    "run accepts no departure arguments and enforces singleton runner and loop locks",
    async () => {
      const ws = workspace();
      bus(ws);
      expect((await execute(impl.command(ws, ["run", "--now"]))).code).toBe(2);
      ws.setClock(at(30), 1);
      ws.write("loop.lock", "");
      const loop = await hold(ws.path("loop.lock"));
      try {
        const result = await execute(impl.run(ws), { timeoutMs: 10_000 });
        expect(result.code).toBe(EXIT_REFUSED);
      } finally {
        await loop.release();
      }
      const runner = await hold(ws.path("runner.lock"));
      try {
        const result = await execute(impl.run(ws), { timeoutMs: 10_000 });
        expect(result.code).toBe(EXIT_REFUSED);
      } finally {
        await runner.release();
      }
      expect(containers(ws)).toEqual([]);
    },
  );

  contract(
    "a high-load departure waits out the load window, then keeps main unpushed and reports it",
    async () => {
      const ws = workspace();
      bus(ws);
      // A zero limit against the real host load forces a load block.
      ws.hostLoad = "real";
      ws.config.resources = { cpus: 4, loadLimit: 0, memoryMiB: 4096 };
      impl.offer(ws, ["bus/queued"]);
      const runner = await departOnce(ws, () => kinds(ws).includes("attempt"));
      // Over a virtual minute later the departure is still re-checking the load.
      await sleep(3_000);
      expect(kinds(ws)).toEqual(["attempt"]);
      ws.advanceClock(LOAD_WAIT_SECONDS);
      await runner.until(() => kinds(ws).includes("blocked-load"));
      await runner.stop();
      expect(pushes(ws)).toBe(0);
      // One attempt, then one blocked-load event for it, in creation order.
      expect(kinds(ws)).toEqual(["attempt", "blocked-load"]);
      expect(containers(ws)).toEqual([]);
    },
  );

  contract("empty scheduled departures add no events", async () => {
    const ws = workspace();
    bus(ws);
    impl.offer(ws, []);
    ws.setClock(at(59, 58), 60);
    const runner = startRunner(ws);
    await runner.until(() => ws.virtualNow() >= at(3, 0, 1), 20_000);
    await runner.stop();
    expect(kinds(ws)).toEqual([]);
    expect(ws.calls("git").some((call) => call.args.includes("worktree"))).toBe(false);
  });

  const CI_OUTCOMES = [
    [
      "failure",
      [{ id: 1, name: "Test", status: "completed", conclusion: "failure" }],
      "failure",
      "ci_failure",
    ],
    [
      "success despite a failed unrequired run",
      [
        { id: 1, name: "Test", status: "completed", conclusion: "success" },
        { id: 2, name: "Unrelated workflow", status: "completed", conclusion: "failure" },
      ],
      "success",
      "ci_success",
    ],
    [
      "a timeout while a required run is incomplete",
      [
        { id: 1, name: "Test", status: "in_progress", conclusion: null },
        { id: 2, name: "Unrelated workflow", status: "completed", conclusion: "success" },
      ],
      "timeout",
      "ci_timeout",
    ],
  ] as const;

  contract(
    "the exact-commit CI watch is decided by the required checks alone",
    async () => {
      for (const [title, runs, status, event] of CI_OUTCOMES) {
        const ws = workspace();
        bus(ws, { github: "fixture/project" });
        ws.config.deploy = { mode: "none", skipPattern: "" };
        ws.config.ci = { requiredNames: ["Test"], pollSeconds: 1, timeoutSeconds: 1 };
        ws.updateControl((c) => (c.gh = { checks: { [SHA]: [...runs] } }));
        impl.offer(ws, ["bus/feature"]);
        const runner = await departOnce(
          ws,
          () =>
            ws.exists("ci", `${SHA}.status`) &&
            ws.read("ci", `${SHA}.status`).trim() === status &&
            kinds(ws).includes(event),
        );
        await runner.stop();
        const exact = ws
          .calls("gh")
          .every((call) => call.args.some((arg) => arg.includes(`/commits/${SHA}/check-runs`)));
        expect(exact, title).toBe(true);
        expect(ws.calls("gh").length, title).toBeGreaterThan(0);
      }
    },
    CASE_TIMEOUT_MS,
  );

  contract("a detached CI watch does not hold the runner, loop or merge locks", async () => {
    const ws = workspace();
    bus(ws, { github: "fixture/project" });
    ws.config.deploy = { mode: "none", skipPattern: "" };
    ws.config.ci = { requiredNames: ["Test"], pollSeconds: 1, timeoutSeconds: 30 };
    ws.updateControl(
      (c) =>
        (c.gh = { default: [{ id: 1, name: "Test", status: "in_progress", conclusion: null }] }),
    );
    impl.offer(ws, ["bus/feature"]);
    const runner = await departOnce(
      ws,
      () => ws.exists("ci", `${SHA}.status`) && ws.read("ci", `${SHA}.status`).trim() === "running",
    );
    // Let the departure itself finish; only the detached watcher should remain.
    await runner.until(
      () => runner.output().stdout.includes(`pushed ${SHA}`) && ws.read("active-departure") === "",
    );
    await runner.terminateLeader();
    await sleep(300);
    try {
      for (const name of ["runner.lock", "loop.lock"]) {
        const probe = await hold(ws.path(name), "5>>");
        await probe.release();
      }
      expect(ws.read("ci", `${SHA}.status`).trim()).toBe("running");
    } finally {
      await runner.stop();
    }
  });

  contract(
    "push and deployment stamps are replaced by rename, never rewritten in place",
    async () => {
      const ws = workspace();
      bus(ws);
      // Keep the unrelated ingest cursor writer out of the stamp cleanup assertion.
      ws.scriptCoordinator({ ingest: { consume: false, status: "skipped" } });
      const stamps = ["last-push", "last-push.sha", "last-deploy", "last-deploy.sha"];
      for (const name of stamps) ws.write(name, "old\n");
      const before = Object.fromEntries(stamps.map((name) => [name, ws.inode(name)]));
      impl.offer(ws, ["bus/feature"]);
      const runner = await departOnce(ws, () => ws.read("last-deploy.sha").trim() === SHA);
      await runner.stop();
      for (const name of stamps) expect(ws.inode(name), name).not.toBe(before[name]);
      expect(ws.list().filter((name) => name.endsWith(".tmp"))).toEqual([]);
    },
  );
});
