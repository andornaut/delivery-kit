import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { holdLock } from "../lib/lock.ts";
import {
  beginDeliveryActivity,
  claimDeliveryRunner,
  setDesiredDelivery,
  setObservedDelivery,
} from "../state/control.ts";
import { outcomeFile, preparedFile } from "../state/deployment-receipts.ts";
import { eventId, messageKey } from "../state/events.ts";
import { recordIdentity } from "../state/identity.ts";
import {
  enqueueMessage,
  parkMessage,
  type PendingMessage,
  pendingMessages,
} from "../state/outbox.ts";
import { busPaths, ciStatusFile } from "../state/paths.ts";
import { writePushIntent } from "../state/push-intent.ts";
import { makeProject } from "../testing/project.ts";
import { deliverySummary } from "./delivery.ts";
import { controlReport, identityStatus, runnerReport, statusReport } from "./status.ts";

function paths() {
  return busPaths(makeProject().project.busDir);
}

describe("recent delivery", () => {
  const current = "a".repeat(40);
  const previous = "b".repeat(40);

  it("reports no delivery for a bus without a push", () => {
    expect(deliverySummary(paths())).toEqual({
      ci: null,
      deployment: null,
      deploymentPendingSince: null,
      lastDeployedSha: null,
      pushSha: null,
    });
  });

  it("associates CI and skip receipts with the latest push", () => {
    const bus = paths();
    mkdirSync(bus.ciDir, { recursive: true });
    writeFileSync(bus.lastPushSha, current);
    writeFileSync(bus.lastDeploySha, previous);
    writeFileSync(bus.lastDeploySkippedSha, current);
    writeFileSync(ciStatusFile(bus, previous), "success");
    writeFileSync(ciStatusFile(bus, current), "timeout");

    expect(deliverySummary(bus)).toEqual({
      ci: "timeout",
      deployment: "skipped",
      deploymentPendingSince: null,
      lastDeployedSha: previous,
      pushSha: current,
    });
  });

  it("reads an exact hosted failure without treating the previous deploy as current", () => {
    const bus = paths();
    mkdirSync(bus.dir, { recursive: true });
    writeFileSync(bus.lastPush, "1800000000\n");
    writeFileSync(bus.lastPushSha, current);
    writeFileSync(bus.lastDeploySha, previous);
    writeFileSync(
      bus.deployPending,
      JSON.stringify({
        attempt: "fixture",
        remote: { attempt: 1, jobId: 2, runId: 3, state: "failure" },
        schema: 2,
        sha: current,
      }),
    );

    expect(deliverySummary(bus)).toEqual({
      ci: null,
      deployment: "failure",
      deploymentPendingSince: null,
      lastDeployedSha: previous,
      pushSha: current,
    });
  });

  it("dates a pending deployment from the recorded push, and gives no time without one", () => {
    const bus = paths();
    const receipt = { attempt: "fixture", schema: 2, sha: current };
    writeFileSync(bus.lastPushSha, current);
    writeFileSync(bus.deployPending, JSON.stringify(receipt));
    const pending = { deployment: "pending", deploymentPendingSince: null };
    expect(deliverySummary(bus)).toMatchObject(pending);
    writeFileSync(bus.lastPush, "\n");
    expect(deliverySummary(bus)).toMatchObject(pending);
    writeFileSync(bus.lastPush, "1800000000\n");
    expect(deliverySummary(bus)).toMatchObject({
      deployment: "pending",
      deploymentPendingSince: "2027-01-15T08:00:00Z",
    });
  });

  it("reads a prepared and a superseded deployment of the last push, and no receipt of another", () => {
    const bus = paths();
    const receipt = (sha: string) => JSON.stringify({ attempt: "fixture", schema: 2, sha });
    const deployment = () => deliverySummary(bus).deployment;
    mkdirSync(bus.deployDir, { recursive: true });
    writeFileSync(bus.lastPushSha, current);
    writeFileSync(preparedFile(bus), receipt(previous));
    writeFileSync(bus.deployPending, receipt(previous));
    expect(deployment()).toBeNull();
    writeFileSync(outcomeFile(bus, current, "superseded"), "");
    expect(deployment()).toBe("superseded");
    writeFileSync(preparedFile(bus), receipt(current));
    expect(deployment()).toBe("pending");
  });
});

function controlledRunner() {
  const bus = paths();
  const store = { dir: bus.dir };
  setDesiredDelivery(store, {
    state: "enabled",
    reason: "fixture adoption",
  });
  const lock = holdLock(bus.runnerLock);
  const identity = recordIdentity(bus, {
    cliPath: "/t/dist/cli.js",
    config: "/c",
    pid: 42,
    sourceCommit: null,
    toolRoot: "/t",
    version: "2.1.0",
  });
  const token = identity.token as string;
  claimDeliveryRunner(store, token);
  return { bus, lock, store, token };
}

describe("status report", () => {
  it("attests live work only under the identity's token, never printing it", () => {
    const test = controlledRunner();
    const sha = "a".repeat(40);
    beginDeliveryActivity(test.store, test.token, { id: "batch", sha, state: "checking" });
    const report = statusReport(test.bus);
    expect(report).toMatchObject({
      control: { observed: { sha, state: "checking" }, observedStatus: "current" },
    });
    expect(JSON.stringify(report)).not.toContain(test.token);
    try {
      recordIdentity(test.bus, {
        cliPath: "/t/dist/cli.js",
        config: "/c",
        pid: 43,
        sourceCommit: null,
        toolRoot: "/t",
        version: "2.1.0",
      });
      expect(statusReport(test.bus)).toMatchObject({ control: { observedStatus: "stale" } });
    } finally {
      test.lock.release();
    }
  });

  it("attests a stopped observation after shutdown by the lock's retained token", () => {
    const test = controlledRunner();
    setObservedDelivery(test.store, test.token, { sha: null, state: "stopped" });
    test.lock.release();
    expect(statusReport(test.bus)).toMatchObject({
      control: {
        mismatchReason: "desired_enabled_observed_stopped",
        observedStatus: "current",
      },
      idle: true,
    });
    writeFileSync(test.bus.runnerLock, "different-token\n");
    expect(statusReport(test.bus)).toMatchObject({ control: { observedStatus: "unattested" } });
  });

  it("attests the current runner by its lock token and goes stale when it stops", () => {
    const bus = paths();
    const lock = holdLock(bus.runnerLock);
    recordIdentity(bus, {
      cliPath: "/t/dist/cli.js",
      config: "/c",
      pid: 42,
      sourceCommit: null,
      toolRoot: "/t",
      version: "1.0.0",
    });
    // The holder is another open file description of the same process, so the probe sees it.
    expect(statusReport(bus)).toMatchObject({ configStatus: "unknown", running: true });
    expect(runnerReport(bus, undefined)).toMatchObject({
      identityStatus: "current",
      pid: 42,
      running: true,
    });
    lock.release();
    expect(runnerReport(bus, undefined)).toMatchObject({
      identityStatus: "stale",
      pid: null,
      running: false,
    });
  });

  it.each([0, -1, 1.5])("gives no PID for the recorded %s, which would signal others", (pid) => {
    const bus = paths();
    const lock = holdLock(bus.runnerLock);
    writeFileSync(bus.runnerLock, "t\n");
    writeFileSync(bus.runnerJson, JSON.stringify({ pid, token: "t" }));
    expect(runnerReport(bus, undefined)).toMatchObject({ identityStatus: "current", pid: null });
    lock.release();
  });

  it("reports a current workspace runner's --notify addresses", () => {
    const bus = paths();
    const lock = holdLock(bus.runnerLock);
    recordIdentity(bus, {
      cliPath: "/t/dist/cli.js",
      config: null,
      notify: ["games-workspace", "ada/tech"],
      pid: 42,
      sourceCommit: null,
      toolRoot: "/t",
      version: "16.0.0",
    });
    expect(runnerReport(bus, undefined)).toMatchObject({
      identityStatus: "current",
      notify: ["games-workspace", "ada/tech"],
    });
    lock.release();
    expect(runnerReport(bus, undefined)).toMatchObject({ identityStatus: "stale", notify: null });
  });

  it("reports whether the configuration on disk is the one the runner loaded", () => {
    const bus = paths();
    const config = join(bus.dir, "delivery-kit.json");
    writeFileSync(config, '{"schema":1}\n');
    const lock = holdLock(bus.runnerLock);
    recordIdentity(bus, {
      cliPath: "/t/dist/cli.js",
      config,
      pid: 42,
      sourceCommit: null,
      toolRoot: "/t",
      version: "2.0.3",
    });
    expect(statusReport(bus).configStatus).toBe("loaded");
    writeFileSync(config, '{"schema":1,"cron":"0 * * * *"}\n');
    expect(statusReport(bus).configStatus).toBe("changed");
    lock.release();
    expect(statusReport(bus).configStatus).toBeNull();
  });

  it("lists idle blockers", () => {
    const bus = paths();
    writeFileSync(bus.activeDelivery, "1\n");
    writeFileSync(
      bus.deployPending,
      JSON.stringify({ attempt: "1", schema: 2, sha: "a".repeat(40) }),
    );
    writeFileSync(bus.lastPushSha, `${"a".repeat(40)}\n`);
    mkdirSync(bus.ciDir);
    writeFileSync(join(bus.ciDir, `${"b".repeat(40)}.status`), "running\n");
    mkdirSync(bus.requestsDir);
    for (const [head, state] of [
      ["d".repeat(40), "pending"],
      ["e".repeat(40), "started"],
    ] as const) {
      writeFileSync(join(bus.requestsDir, `${head}.json`), JSON.stringify({ head, state }));
    }
    writeFileSync(join(bus.requestsDir, "r2.json"), '{"state": "finished"}\n');
    expect(statusReport(bus)).toMatchObject({
      idle: false,
      idleBlockers: [
        "active_delivery",
        "deploy_pending",
        `ci_watch:${"b".repeat(40)}`,
        `ci_watch_unrecorded:${"a".repeat(40)}`,
        `request_pending:${"d".repeat(40)}`,
        `request_started:${"e".repeat(40)}`,
        "request_unreadable:r2",
      ],
    });
    const remote = { attempt: 2, jobId: 3, runId: 420, state: "failure" };
    writeFileSync(
      bus.deployPending,
      JSON.stringify({ attempt: "1", remote, schema: 2, sha: "a".repeat(40) }),
    );
    expect(statusReport(bus).idleBlockers).not.toContain("deploy_pending");
    // A paused project keeps a pending request without starting it, and finishes a started one.
    setDesiredDelivery({ dir: bus.dir }, { reason: "hold", state: "paused" });
    expect(statusReport(bus).idleBlockers.filter((name) => name.startsWith("request_"))).toEqual([
      `request_started:${"e".repeat(40)}`,
      "request_unreadable:r2",
    ]);
    expect(statusReport(bus).pausedRequests).toEqual(["d".repeat(40)]);
    // The report has exactly these fields: no events, reporter or Coordination Kit fields.
    expect(Object.keys(statusReport(bus)).sort()).toEqual([
      "configStatus",
      "control",
      "idle",
      "idleBlockers",
      "interruptedPush",
      "outboxParked",
      "outboxPending",
      "pausedRequests",
      "running",
    ]);
  });

  it("names an interrupted push without letting it block drain", () => {
    const bus = paths();
    expect(statusReport(bus)).toMatchObject({ idle: true, interruptedPush: null });
    const sha = "a".repeat(40);
    writePushIntent(bus, { deploy: false, gated: true, key: "k", sha });
    expect(statusReport(bus)).toMatchObject({ idle: true, interruptedPush: sha });
    // The push of a delivery under way is not interrupted, and one that its runner left behind is.
    writeFileSync(bus.activeDelivery, "1\n");
    const runner = holdLock(bus.runnerLock);
    expect(statusReport(bus).interruptedPush).toBeNull();
    runner.release();
    expect(statusReport(bus).interruptedPush).toBe(sha);
    writeFileSync(bus.pushIntent, "{");
    expect(statusReport(bus).interruptedPush).toBeNull();
  });

  it("reports pending and parked messages without letting them block drain", () => {
    const bus = paths();
    expect(statusReport(bus)).toMatchObject({
      outboxParked: 0,
      outboxPending: 0,
    });
    const id = eventId("fixture", "push", "a".repeat(40));
    enqueueMessage(bus, messageKey(id, "fixture"), "{}\n");
    enqueueMessage(bus, messageKey(id, "games-workspace"), "{}\n");
    enqueueMessage(bus, messageKey(id, "missing"), "{}\n");
    const missing = pendingMessages(bus).find(({ to }) => to === "missing") as PendingMessage;
    parkMessage(bus, missing, {
      at: "2026-12-17T00:00:00Z",
      error: "recipient-unknown",
      exit: 3,
      stderr: null,
    });
    writeFileSync(join(bus.outboxDir, "unrelated.txt"), "");
    expect(statusReport(bus)).toMatchObject({
      idle: true,
      outboxParked: 1,
      outboxPending: 2,
    });
    if (process.getuid?.() !== 0) {
      chmodSync(bus.outboxParkedDir, 0o000);
      try {
        expect(statusReport(bus)).toMatchObject({
          outboxParked: null,
          outboxPending: 2,
        });
      } finally {
        chmodSync(bus.outboxParkedDir, 0o755);
      }
      chmodSync(bus.outboxDir, 0o000);
      try {
        expect(statusReport(bus)).toMatchObject({
          outboxParked: null,
          outboxPending: null,
        });
      } finally {
        chmodSync(bus.outboxDir, 0o755);
      }
    }
  });

  it("reports unreadable directories and a corrupt identity as blockers", () => {
    const bus = paths();
    // A file where a directory belongs cannot be listed, unlike a directory that is absent.
    for (const directory of [bus.ciDir, bus.requestsDir, bus.gateFailedDir]) {
      writeFileSync(directory, "");
    }
    writeFileSync(bus.runnerJson, "{not json");
    expect(statusReport(bus)).toMatchObject({
      idle: false,
      idleBlockers: [
        "identity_unreadable",
        "ci_dir_unreadable",
        "requests_dir_unreadable",
        "gate_failed_dir_unreadable",
      ],
    });
  });

  it("reports unreadable push and CI records as blockers, not as absent", () => {
    const bus = paths();
    const [pushed, earlier] = ["a".repeat(40), "b".repeat(40)];
    mkdirSync(bus.ciDir);
    // A directory where a file belongs cannot be read, unlike a file that is absent.
    mkdirSync(ciStatusFile(bus, pushed));
    mkdirSync(ciStatusFile(bus, earlier));
    writeFileSync(bus.lastPushSha, pushed);
    const ci = [pushed, earlier].map(
      (sha) => `ci_status_unreadable: ${ciStatusFile(bus, sha)} (EISDIR)`,
    );
    expect(statusReport(bus)).toMatchObject({ idle: false, idleBlockers: ci });
    expect(deliverySummary(bus)).toMatchObject({ ci: null, pushSha: pushed });
    rmSync(bus.lastPushSha);
    mkdirSync(bus.lastPushSha);
    mkdirSync(bus.lastPush);
    expect(statusReport(bus).idleBlockers).toEqual([
      `last_push_unreadable: ${bus.lastPush} (EISDIR)`,
      `last_push_unreadable: ${bus.lastPushSha} (EISDIR)`,
      ...ci,
    ]);
    expect(deliverySummary(bus)).toMatchObject({ pushSha: null });
  });

  it("sees a runner lock held by a Bash flock holder", async () => {
    const bus = paths();
    writeFileSync(bus.runnerLock, "");
    const holder = spawn(
      "bash",
      ["-c", 'exec 5<>"$1"; flock 5; echo held; exec sleep 30', "h", bus.runnerLock],
      {
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    await new Promise((resolve) => {
      holder.stdout.once("data", resolve);
    });
    try {
      expect(statusReport(bus)).toMatchObject({ running: true });
    } finally {
      holder.kill("SIGKILL");
    }
  });
});

describe("identityStatus", () => {
  const identity = { pid: 1, token: "t-1" };

  it("attests the identity only while runner.lock is held with its token", () => {
    expect(identityStatus(true, "t-1", "unreadable")).toBe("unreadable");
    expect(identityStatus(true, "t-1", null)).toBe("absent");
    expect(identityStatus(false, "t-1", identity)).toBe("stale");
    expect(identityStatus(true, "t-1", identity)).toBe("current");
    expect(identityStatus(true, "t-2", identity)).toBe("unattested");
    expect(identityStatus(true, undefined, identity)).toBe("unattested");
    expect(identityStatus(true, "", { token: "" })).toBe("unattested");
  });
});

describe("controlReport", () => {
  const AT = "2026-11-04T03:20:00.000Z";
  const desired = {
    reason: "adopt",
    revision: 1,
    state: "enabled",
    updatedAt: AT,
  } as const;
  const identity = { token: "t-1" };
  const live = {
    identity,
    identityStatus: "current",
    lockToken: "t-1",
    running: true,
  } as const;
  const stopped = { ...live, identityStatus: "stale", running: false } as const;
  function control(
    observed: {
      readonly state: "checking" | "idle" | "stopped";
      readonly runnerToken: string;
    } | null,
    state: "enabled" | "paused" = "enabled",
  ) {
    return {
      activities: {},
      desired: { ...desired, state },
      observed: observed === null ? null : { ...observed, sha: null, updatedAt: AT },
      revision: 2,
      schema: 1,
    } as const;
  }

  it("reports invalid control as requiring repair and missing control as created on claim", () => {
    expect(controlReport(live, "missing")).toMatchObject({
      desired: null,
      mismatchReason: "control_missing",
      observedStatus: "unattested",
    });
    expect(controlReport(stopped, "missing").observedStatus).toBe("missing");
    expect(controlReport(live, "invalid")).toMatchObject({
      desired: null,
      mismatchReason: "control_invalid",
      observedStatus: "invalid",
    });
  });

  it("attests an observation by the running runner's token", () => {
    expect(controlReport(live, control({ runnerToken: "t-1", state: "idle" }))).toMatchObject({
      desired: { state: "enabled" },
      mismatchReason: null,
      observedStatus: "current",
    });
    expect(controlReport(live, control({ runnerToken: "t-0", state: "idle" })).observedStatus).toBe(
      "stale",
    );
    expect(controlReport(live, control(null))).toMatchObject({
      mismatchReason: "observation_unattested",
      observedStatus: "unattested",
    });
    expect(controlReport(stopped, control(null)).observedStatus).toBe("missing");
  });

  it("reports a pause no runner has observed as intent that no observation confirms", () => {
    expect(controlReport(stopped, control(null, "paused"))).toMatchObject({
      desired: { state: "paused" },
      mismatchReason: "observation_missing",
      observed: null,
      observedStatus: "missing",
    });
  });

  it("proves a stopped observation after shutdown only with the lock's retained token", () => {
    const record = control({ runnerToken: "t-1", state: "stopped" });
    expect(controlReport(stopped, record)).toMatchObject({
      mismatchReason: "desired_enabled_observed_stopped",
      observedStatus: "current",
    });
    expect(controlReport({ ...stopped, lockToken: "t-9" }, record).observedStatus).toBe(
      "unattested",
    );
  });

  it("never reports a mismatch of a paused project", () => {
    const record = control({ runnerToken: "t-1", state: "checking" }, "paused");
    expect(controlReport(live, record).mismatchReason).toBeNull();
    const stoppedRecord = control({ runnerToken: "t-1", state: "stopped" }, "paused");
    expect(controlReport(stopped, stoppedRecord).mismatchReason).toBeNull();
  });
});
