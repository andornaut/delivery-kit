import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { type ExecResult, Interrupted, spawnExec } from "../../lib/exec.ts";
import { writeLines } from "../../lib/files.ts";
import { holdLock } from "../../lib/lock.ts";
import { readDeliveryControl } from "../../state/control.ts";
import { readPending } from "../../state/deployment-receipts.ts";
import { ciStatusFile } from "../../state/paths.ts";
import { lockHeld } from "../../status/locks.ts";
import { gitSync, makeApp, ok, recordingEvents, testContext } from "../../testing/app.ts";
import { withDeliveryRunner } from "../session.ts";
import {
  deployAfterCi,
  deployNeeded,
  retryDeploy,
  retryPendingDelivery,
  sharesAttempt,
  stageDeploy,
} from "./deploy.ts";

const failed: ExecResult = { status: 1, stderr: "temporarily unavailable", stdout: "" };
/** GitHub has not reported a delivery run for the SHA yet. */
const NO_RUN = ok(JSON.stringify({ total_count: 0, workflow_runs: [] }));

function setup(observe: () => ExecResult | Promise<ExecResult> = () => NO_RUN) {
  const test = makeApp();
  const sha = gitSync(test.repo, "rev-parse", "main");
  const events = recordingEvents();
  const observations: string[] = [];
  const spawned: string[] = [];
  const remote = { result: ok(`${sha}\trefs/heads/main\n`) };
  const context = testContext(test, {
    events,
    exec: async (spec) => {
      if (spec.command === "gh") {
        observations.push(spec.args.at(-1)!);
        return observe();
      }
      if (spec.command !== "git") {
        spawned.push(spec.command);
        return failed;
      }
      if (spec.args[2] === "ls-remote") {
        return remote.result;
      }
      return spawnExec(spec);
    },
  });
  mkdirSync(context.paths.ciDir, { recursive: true });
  writeLines(ciStatusFile(context.paths, sha), "success");
  const pending = { attempt: "first", schema: 2, sha } as const;
  return { context, events, observations, pending, remote, spawned, test };
}

function writePending(
  context: ReturnType<typeof setup>["context"],
  pending: ReturnType<typeof setup>["pending"],
): void {
  writeLines(context.paths.deployPending, JSON.stringify(pending));
}

describe("pending deployment lifecycle", () => {
  it.each([false, true])(
    "shares an observation with an overlapping trigger (retry first: %s)",
    async (retryFirst) => {
      const entered = Promise.withResolvers<void>();
      const observed = Promise.withResolvers<ExecResult>();
      const { context, observations, pending } = setup(() => {
        entered.resolve();
        return observed.promise;
      });
      writePending(context, pending);

      const ci = () => deployAfterCi(context, pending.sha);
      const scheduled = () => withDeliveryRunner(context, () => retryDeploy(context));
      const first = retryFirst ? scheduled() : ci();
      await entered.promise;
      const second = retryFirst ? ci() : scheduled();
      observed.resolve(NO_RUN);

      await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
      expect(observations).toHaveLength(1);
      expect(readPending(context.paths)).toEqual(pending);

      await expect(scheduled()).resolves.toBe(false);
      expect(observations).toHaveLength(2);
    },
  );

  it("observes after CI while a departure holds its lock", async () => {
    const { context, observations, pending } = setup();
    writePending(context, pending);
    const departure = holdLock(context.paths.departureLock, { nonBlocking: true });
    try {
      await expect(deployAfterCi(context, pending.sha)).resolves.toBe(false);
      expect(observations).toHaveLength(1);
      expect(readPending(context.paths)).toEqual(pending);
    } finally {
      departure.release();
    }
  });

  it("holds a direct caller's singleton while an overlapping observation remains active", async () => {
    const entered = Promise.withResolvers<void>();
    const observed = Promise.withResolvers<ExecResult>();
    const { context, pending } = setup(() => {
      entered.resolve();
      return observed.promise;
    });
    writePending(context, pending);
    const directExit = Promise.withResolvers<void>();
    const direct = withDeliveryRunner(context, () => directExit.promise);

    const ci = deployAfterCi(context, pending.sha);
    await entered.promise;
    directExit.resolve();
    await direct;
    try {
      expect(lockHeld(context.paths.runnerLock)).toBe(true);
      expect(lockHeld(context.paths.loopLock)).toBe(true);
    } finally {
      observed.resolve(NO_RUN);
      await ci;
    }
    expect(lockHeld(context.paths.runnerLock)).toBe(false);
    expect(lockHeld(context.paths.loopLock)).toBe(false);
  });

  it("logs a remote lookup failure and observes the retained deployment later", async () => {
    const { context, events, observations, pending, remote } = setup();
    writePending(context, pending);
    const healthy = remote.result;
    remote.result = failed;

    await expect(retryDeploy(context)).resolves.toBe(false);
    expect(readPending(context.paths)).toEqual(pending);
    expect(observations).toEqual([]);
    expect(context.lines).toContainEqual(expect.stringContaining("remote main lookup failed"));
    expect(events.list).toEqual([]);

    remote.result = healthy;
    await expect(retryDeploy(context)).resolves.toBe(false);
    expect(observations).toHaveLength(1);
  });

  it("propagates an interrupted remote lookup and releases the lifecycle lock", async () => {
    const { context, events, observations, pending, remote } = setup();
    writePending(context, pending);
    const healthy = remote.result;
    remote.result = { signal: "SIGTERM", status: null, stderr: "", stdout: "" };

    await expect(deployAfterCi(context, pending.sha)).rejects.toBeInstanceOf(Interrupted);
    expect(readPending(context.paths)).toEqual(pending);
    expect(observations).toEqual([]);
    expect(events.list).toEqual([]);
    expect(readDeliveryControl({ dir: context.paths.dir }).lastFailure).toBeNull();

    remote.result = healthy;
    await expect(retryDeploy(context)).resolves.toBe(false);
    expect(observations).toHaveLength(1);
  });
});

describe("stageDeploy", () => {
  it("removes the gate worktree when staging throws", async () => {
    const { context, pending, test } = setup();
    const work = join(test.base, `gate-${pending.sha}`);
    gitSync(test.repo, "worktree", "add", "-q", "--detach", work, pending.sha);
    const hosted = {
      ...context,
      config: { ...context.config, deploy: { mode: "cloudflare" as const } },
    };
    await expect(stageDeploy(hosted, { sha: pending.sha, work }, true)).rejects.toThrow(
      `no hosted deployment prepared for pushed ${pending.sha}`,
    );
    expect(existsSync(work)).toBe(false);
    expect(gitSync(test.repo, "worktree", "list", "--porcelain")).not.toContain("gate-");
  });
});

describe("legacy local upload records", () => {
  const legacy = (sha: string, work: string) => ({
    sealed: JSON.stringify({ attempt: "first", digest: "a".repeat(64), schema: 1, sha }),
    worktree: `${sha}\n${work}`,
  });

  it.each(["sealed", "worktree"] as const)(
    "refuses a %s pending record, retains it and its inputs, and spawns no upload",
    async (form) => {
      const { context, events, observations, pending, spawned } = setup();
      const work = join(context.paths.dir, `gate-${pending.sha}`);
      gitSync(context.app.repo, "worktree", "add", "-q", "--detach", work, pending.sha);
      const payload = join(context.paths.deployDir, "payloads", "a".repeat(64));
      mkdirSync(payload, { recursive: true });
      writeLines(context.paths.deployPending, legacy(pending.sha, work)[form]);
      // The refusal does not wait for CI.
      writeLines(ciStatusFile(context.paths, pending.sha), "failure");
      const before = readPending(context.paths);

      await expect(retryDeploy(context)).resolves.toBe(false);
      await expect(deployAfterCi(context, pending.sha)).resolves.toBe(false);
      expect(readPending(context.paths)).toEqual(before);
      expect(existsSync(work)).toBe(true);
      expect(existsSync(payload)).toBe(true);
      expect(observations).toEqual([]);
      expect(spawned).toEqual([]);
      const refusal = [
        "deploy_failure",
        `${pending.sha}:legacy`,
        expect.stringMatching(
          new RegExp(
            `^Deployment of ${pending.sha} refused: .*deploy-pending is a legacy local upload ` +
              "record, .* Clear it before upgrading the runner",
            "u",
          ),
        ),
        pending.sha,
      ];
      expect(events.list).toEqual([refusal, refusal]);
      expect(context.lines).toContainEqual(expect.stringContaining("Clear it before upgrading"));
    },
  );

  it("refuses to recover a sealed prepared record and leaves it in place", async () => {
    const { context, events, observations, pending, spawned } = setup();
    mkdirSync(context.paths.deployDir, { recursive: true });
    const prepared = join(context.paths.deployDir, "prepared.json");
    writeLines(prepared, legacy(pending.sha, "/unused").sealed);

    await retryPendingDelivery(context);
    expect(readFileSync(prepared, "utf8")).toBe(`${legacy(pending.sha, "/unused").sealed}\n`);
    expect(readPending(context.paths)).toBeUndefined();
    expect(observations).toEqual([]);
    expect(spawned).toEqual([]);
    expect(events.list).toEqual([
      [
        "deploy_failure",
        `${pending.sha}:legacy`,
        expect.stringContaining(`${prepared} is a legacy local upload record`),
        pending.sha,
      ],
    ]);
  });
});

describe("deployNeeded", () => {
  it("needs a deployment unless every changed path matches the skip pattern", () => {
    expect(deployNeeded("^docs/", ["docs/a.md", "docs/b.md"])).toBe(false);
    expect(deployNeeded("^docs/", ["docs/a.md", "src/main.ts"])).toBe(true);
    expect(deployNeeded("^docs/", [])).toBe(false);
  });

  it("always needs one without a pattern or with an unknown range", () => {
    expect(deployNeeded(undefined, ["docs/a.md"])).toBe(true);
    expect(deployNeeded("", ["docs/a.md"])).toBe(true);
    expect(deployNeeded("^docs/", undefined)).toBe(true);
  });
});

describe("sharesAttempt", () => {
  const pending = { sha: "a".repeat(40), work: "/work/a" };
  const attempt = { pending, result: Promise.resolve(true) };

  it("shares an attempt at the same pending deployment that finished while it waited", () => {
    expect(sharesAttempt(attempt, undefined, pending)).toBe(true);
    expect(sharesAttempt(attempt, { ...attempt }, { ...pending })).toBe(true);
  });

  it("starts its own attempt otherwise", () => {
    expect(sharesAttempt(undefined, undefined, pending)).toBe(false);
    expect(sharesAttempt(attempt, attempt, pending)).toBe(false);
    expect(sharesAttempt(attempt, undefined, { ...pending, work: "/work/b" })).toBe(false);
    expect(sharesAttempt(attempt, undefined, { ...pending, sha: "b".repeat(40) })).toBe(false);
  });
});
