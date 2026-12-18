import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { holdLock } from "../lib/lock.ts";
import {
  beginDeliveryActivity,
  claimDeliveryRunner,
  setDesiredDelivery,
  setObservedDelivery,
} from "../state/control.ts";
import { eventId, messageKey } from "../state/events.ts";
import { recordIdentity } from "../state/identity.ts";
import { enqueueMessage, parkMessage } from "../state/outbox.ts";
import { busPaths, ciStatusFile } from "../state/paths.ts";
import { receiptStem } from "../state/request-receipts.ts";
import { makeApp } from "../testing/app.ts";
import { deliverySummary } from "./delivery.ts";
import { controlReport, identityStatus, runnerReport, statusReport } from "./status.ts";

function paths() {
  return busPaths(makeApp().app.busDir);
}

describe("recent delivery", () => {
  const current = "a".repeat(40);
  const previous = "b".repeat(40);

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
      last_deployed_sha: previous,
      push_sha: current,
    });
  });

  it("reads an exact hosted failure without treating the previous deploy as current", () => {
    const bus = paths();
    mkdirSync(bus.dir, { recursive: true });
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
      last_deployed_sha: previous,
      push_sha: current,
    });
  });

  it("reads a disabled deployment only for the exact push", () => {
    const bus = paths();
    mkdirSync(bus.dir, { recursive: true });
    writeFileSync(bus.lastPushSha, current);
    writeFileSync(bus.lastDeployDisabledSha, `${previous}\n`);
    expect(deliverySummary(bus).deployment).toBeNull();
    writeFileSync(bus.lastDeployDisabledSha, `${current}\n`);
    expect(deliverySummary(bus)).toEqual({
      ci: null,
      deployment: "disabled",
      last_deployed_sha: null,
      push_sha: current,
    });
  });
});

function controlledRunner() {
  const bus = paths();
  const store = { dir: bus.dir };
  setDesiredDelivery(store, {
    state: "enabled",
    reason: "fixture adoption",
  });
  const runner = holdLock(bus.runnerLock);
  const loop = holdLock(bus.loopLock);
  const lock = {
    release() {
      loop.release();
      runner.release();
    },
  };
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
  return { bus, lock, loop, store, token };
}

describe("status report", () => {
  it("reports no Coordination Kit fields", () => {
    const { bus, lock } = controlledRunner();
    try {
      const report = statusReport(bus);
      for (const field of [
        "coordination_kit",
        "coordinator_cli",
        "observer_adoption",
        "observer_adoption_reason",
      ]) {
        expect(report).not.toHaveProperty(field);
      }
    } finally {
      lock.release();
    }
  });

  it.each(["checking"] as const)(
    "does not attest live %s when only the runner lock is held",
    (state) => {
      const test = controlledRunner();
      try {
        if (state === "checking" || state === "deploying") {
          beginDeliveryActivity(test.store, test.token, {
            id: "batch",
            state,
            sha: "a".repeat(40),
          });
        } else {
          setObservedDelivery(test.store, test.token, { state, sha: null });
        }
        const report = statusReport(test.bus);
        expect(report).toMatchObject({
          control: { observed_status: "current" },
          identity: { pid: 42 },
        });
        expect(JSON.stringify(report)).not.toContain(test.token);
        expect(report.control).toMatchObject({
          observed: { sha: "a".repeat(40), state },
        });
        expect(report.control).not.toHaveProperty("observed.runnerToken");
        test.loop.release();
        expect(statusReport(test.bus)).toMatchObject({
          identity_status: "current",
          runner_lock_held: true,
          loop_lock_held: false,
          control: {
            observed: { state },
            observed_status: "unattested",
            draining: false,
            mismatch: null,
            mismatch_reason: "observation_unattested",
          },
        });
      } finally {
        test.lock.release();
      }
    },
  );

  it.each(["checking"] as const)("reports paused %s work as expected draining", (state) => {
    const test = controlledRunner();
    try {
      expect(
        beginDeliveryActivity(test.store, test.token, {
          id: "batch",
          state,
          sha: "a".repeat(40),
        }),
      ).toBe(true);
      setDesiredDelivery(test.store, {
        state: "paused",
        reason: "operator pause",
      });
      expect(statusReport(test.bus)).toMatchObject({
        control: {
          desired_state: "paused",
          observed: { state, sha: "a".repeat(40) },
          observed_status: "current",
          draining: true,
          mismatch: false,
          mismatch_reason: null,
        },
      });
    } finally {
      test.lock.release();
    }
  });

  it.each(["failed"] as const)("does not make paused %s a mismatch", (state) => {
    const test = controlledRunner();
    try {
      setObservedDelivery(test.store, test.token, { state, sha: null });
      setDesiredDelivery(test.store, {
        state: "paused",
        reason: "operator pause",
      });
      expect(statusReport(test.bus)).toMatchObject({
        control: {
          observed_status: "current",
          draining: false,
          mismatch: false,
          mismatch_reason: null,
        },
      });
    } finally {
      test.lock.release();
    }
  });

  it("attests stopped after shutdown and reports enabled but stopped as a mismatch", () => {
    const test = controlledRunner();
    setObservedDelivery(test.store, test.token, { state: "stopped", sha: null });
    test.lock.release();
    expect(statusReport(test.bus)).toMatchObject({
      identity_status: "stale",
      idle: true,
      control: {
        observed: { state: "stopped", sha: null },
        observed_status: "current",
        mismatch: true,
        mismatch_reason: "desired_enabled_observed_stopped",
      },
    });
    const loop = holdLock(test.bus.loopLock);
    try {
      expect(statusReport(test.bus)).toMatchObject({
        control: { observed_status: "unattested", mismatch: null },
      });
    } finally {
      loop.release();
    }
    writeFileSync(test.bus.runnerLock, "different-token\n");
    expect(statusReport(test.bus)).toMatchObject({
      control: { observed_status: "unattested", mismatch: null },
    });
  });

  it.each(["deploying"] as const)(
    "does not attest %s after the singleton stops or a replaced identity",
    (state) => {
      const test = controlledRunner();
      beginDeliveryActivity(test.store, test.token, { id: "batch", state, sha: "a".repeat(40) });
      test.lock.release();
      expect(statusReport(test.bus)).toMatchObject({
        control: {
          observed_status: "unattested",
          mismatch: null,
          mismatch_reason: "observation_unattested",
        },
      });
      const replacement = holdLock(test.bus.runnerLock);
      const replacementLoop = holdLock(test.bus.loopLock);
      try {
        recordIdentity(test.bus, {
          cliPath: "/t/dist/cli.js",
          config: "/c",
          pid: 43,
          sourceCommit: null,
          toolRoot: "/t",
          version: "2.1.0",
        });
        expect(statusReport(test.bus)).toMatchObject({
          identity_status: "current",
          control: {
            observed_status: "stale",
            mismatch: null,
            mismatch_reason: "observation_unattested",
          },
        });
      } finally {
        replacementLoop.release();
        replacement.release();
      }
    },
  );

  it("reports corrupt control as unknown migration without changing idle or drain semantics", () => {
    const bus = paths();
    writeFileSync(join(bus.dir, "delivery-control.json"), '{"desired":{"state":"paused"}}');
    expect(statusReport(bus)).toMatchObject({
      idle: true,
      control: {
        desired_state: "unknown",
        desired_status: "invalid",
        migration_required: true,
        observed_status: "invalid",
        mismatch: null,
        mismatch_reason: "control_invalid",
      },
    });
  });

  it("attests the current runner by its lock token and goes stale when it stops", () => {
    const bus = paths();
    const lock = holdLock(bus.runnerLock);
    recordIdentity(bus, {
      cliPath: "/t/dist/cli.js",
      config: "/c",
      pid: 42,
      sourceCommit: null,
      startedNs: 1_800_000_000_123_456_789n,
      toolRoot: "/t",
      version: "1.0.0",
    });
    // The holder is another open file description of the same process, so the probe sees it.
    const running = statusReport(bus);
    expect(running).toMatchObject({
      config_status: "unknown",
      identity_status: "current",
      runner_lock_held: true,
      status: "running",
    });
    expect(running.identity).toEqual({ pid: 42 });
    lock.release();
    expect(statusReport(bus).identity_status).toBe("stale");
  });

  it("reports a current root runner's --notify addresses and never a drained field", () => {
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
      identity_status: "current",
      notify: ["games-workspace", "ada/tech"],
    });
    expect(statusReport(bus)).not.toHaveProperty("drained");
    lock.release();
    expect(runnerReport(bus, undefined)).toMatchObject({ identity_status: "stale", notify: null });
  });

  it("reports whether the configuration on disk is the one the runner loaded", () => {
    const bus = paths();
    const config = join(bus.dir, "delivery-kit.json");
    writeFileSync(config, '{"gate":{"image":"node:24"}}\n');
    const lock = holdLock(bus.runnerLock);
    recordIdentity(bus, {
      cliPath: "/t/dist/cli.js",
      config,
      pid: 42,
      sourceCommit: null,
      toolRoot: "/t",
      version: "2.0.3",
    });
    expect(statusReport(bus).config_status).toBe("loaded");
    writeFileSync(config, '{"gate":{"image":"archie-check"}}\n');
    expect(statusReport(bus).config_status).toBe("changed");
    lock.release();
    expect(statusReport(bus).config_status).toBeNull();
  });

  it("lists idle blockers", () => {
    const bus = paths();
    writeFileSync(bus.activeDeparture, "1\n");
    writeFileSync(
      bus.deployPending,
      JSON.stringify({ attempt: "1", schema: 2, sha: "a".repeat(40) }),
    );
    writeFileSync(bus.lastPushSha, `${"a".repeat(40)}\n`);
    mkdirSync(bus.ciDir);
    writeFileSync(join(bus.ciDir, `${"b".repeat(40)}.status`), "running\n");
    mkdirSync(bus.requestsDir);
    writeFileSync(
      join(bus.requestsDir, `${receiptStem("r1")}.json`),
      JSON.stringify({ head: "a".repeat(40), key: "r1", state: "pending" }),
    );
    writeFileSync(join(bus.requestsDir, "r2.json"), '{"state": "finished"}\n');
    mkdirSync(bus.gateFailedDir);
    writeFileSync(join(bus.gateFailedDir, "c".repeat(40)), "failed\n");
    expect(statusReport(bus)).toMatchObject({
      idle: false,
      idle_blockers: [
        "active_delivery",
        "deploy_retry_pending",
        `ci_watch:${"b".repeat(40)}`,
        `ci_watch_unrecorded:${"a".repeat(40)}`,
        "request_pending:r1",
        "request_unreadable:r2",
      ],
      gate_failed: ["c".repeat(40)],
    });
    expect(statusReport(bus)).not.toHaveProperty("reporter_blockers");
  });

  it("reports pending and parked messages without letting them block drain", () => {
    const bus = paths();
    expect(statusReport(bus)).toMatchObject({
      outbox_parked: 0,
      outbox_pending: 0,
    });
    const id = eventId("fixture", "push", "a".repeat(40));
    enqueueMessage(bus, messageKey(id, "fixture"), "{}\n");
    enqueueMessage(bus, messageKey(id, "games-workspace"), "{}\n");
    enqueueMessage(bus, messageKey(id, "missing"), "{}\n");
    parkMessage(bus, messageKey(id, "missing"), {
      at: "2026-12-17T00:00:00Z",
      error: "recipient-unregistered",
      exit: 3,
      stderr: null,
    });
    writeFileSync(join(bus.outboxDir, "unrelated.txt"), "");
    expect(statusReport(bus)).toMatchObject({
      idle: true,
      outbox_parked: 1,
      outbox_pending: 2,
    });
    expect(statusReport(bus)).not.toHaveProperty("events");
    if (process.getuid?.() !== 0) {
      chmodSync(bus.outboxParkedDir, 0o000);
      try {
        expect(statusReport(bus)).toMatchObject({
          outbox_parked: null,
          outbox_pending: 2,
        });
      } finally {
        chmodSync(bus.outboxParkedDir, 0o755);
      }
      chmodSync(bus.outboxDir, 0o000);
      try {
        expect(statusReport(bus)).toMatchObject({
          outbox_parked: null,
          outbox_pending: null,
        });
      } finally {
        chmodSync(bus.outboxDir, 0o755);
      }
    }
  });

  it("reports an unreadable ci/ directory and a corrupt identity as blockers", () => {
    const bus = paths();
    // A file where a directory belongs cannot be listed, unlike a directory that is absent.
    writeFileSync(bus.ciDir, "");
    writeFileSync(bus.runnerJson, "{not json");
    expect(statusReport(bus)).toMatchObject({
      identity: null,
      identity_status: "unreadable",
      idle: false,
      idle_blockers: ["identity_unreadable", "ci_dir_unreadable"],
    });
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
      expect(statusReport(bus)).toMatchObject({ runner_lock_held: true, status: "running" });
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
    requester: null,
    revision: 1,
    state: "enabled",
    updatedAt: AT,
  } as const;
  const identity = { token: "t-1" };
  const live = {
    identity,
    identityStatus: "current",
    lockToken: "t-1",
    loopHeld: true,
    running: true,
  } as const;
  const stopped = { ...live, identityStatus: "stale", loopHeld: false, running: false } as const;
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
      desired_status: "missing",
      migration_required: false,
      mismatch_reason: "control_missing",
      observed_status: "unattested",
    });
    expect(controlReport(stopped, "missing").observed_status).toBe("missing");
    expect(controlReport(live, "invalid")).toMatchObject({
      desired_status: "invalid",
      mismatch_reason: "control_invalid",
      observed_status: "invalid",
    });
  });

  it("attests an observation by the running runner's token", () => {
    expect(controlReport(live, control({ runnerToken: "t-1", state: "idle" }))).toMatchObject({
      desired_state: "enabled",
      mismatch: false,
      mismatch_reason: null,
      observed_status: "current",
    });
    expect(
      controlReport(live, control({ runnerToken: "t-0", state: "idle" })).observed_status,
    ).toBe("stale");
    expect(controlReport(live, control(null))).toMatchObject({
      mismatch_reason: "observation_unattested",
      observed_status: "unattested",
    });
    expect(controlReport(stopped, control(null)).observed_status).toBe("missing");
  });

  it("proves a stopped observation after shutdown only with the lock's retained token", () => {
    const record = control({ runnerToken: "t-1", state: "stopped" });
    expect(controlReport(stopped, record)).toMatchObject({
      mismatch: true,
      mismatch_reason: "desired_enabled_observed_stopped",
      observed_status: "current",
    });
    expect(controlReport({ ...stopped, lockToken: "t-9" }, record).observed_status).toBe(
      "unattested",
    );
  });

  it("drains while paused with work still active", () => {
    const record = control({ runnerToken: "t-1", state: "checking" }, "paused");
    expect(controlReport(live, record)).toMatchObject({ draining: true, mismatch: false });
  });
});
