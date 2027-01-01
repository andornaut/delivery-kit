import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { type ExecResult, type ExecSpec, Interrupted, spawnExec } from "../../lib/exec.ts";
import { writeLines } from "../../lib/files.ts";
import { holdLock } from "../../lib/lock.ts";
import { readDeliveryControl } from "../../state/control.ts";
import {
  deployPendingExists,
  preparedFile,
  readPending,
  readPrepared,
} from "../../state/deployment-receipts.ts";
import { ciStatusFile } from "../../state/paths.ts";
import { gitSync, makeProject, ok, recordingEvents, testContext } from "../../testing/project.ts";
import {
  deployAfterCi,
  deployNeeded,
  retryDeploy,
  retryPendingDelivery,
  stageDeploy,
  supersedeAfterCi,
} from "./deploy.ts";

const failed: ExecResult = { status: 1, stderr: "temporarily unavailable", stdout: "" };
/** GitHub has not reported a delivery run for the SHA yet. */
const NO_RUN = ok(JSON.stringify({ total_count: 0, workflow_runs: [] }));

function setup(observe: () => ExecResult | Promise<ExecResult> = () => NO_RUN) {
  const test = makeProject();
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
  it("distinguishes missing deployment receipts from failed reads", () => {
    const { paths } = setup().context;
    expect(readPrepared(paths)).toBeUndefined();
    expect(readPending(paths)).toBeUndefined();
    expect(deployPendingExists(paths)).toBe(false);
    mkdirSync(preparedFile(paths), { recursive: true });
    mkdirSync(paths.deployPending);
    expect(() => readPrepared(paths)).toThrow(/EISDIR/u);
    expect(() => readPending(paths)).toThrow(/EISDIR/u);
    expect(() => deployPendingExists(paths)).toThrow(/EISDIR/u);
  });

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
      const scheduled = () => retryDeploy(context);
      const first = retryFirst ? scheduled() : ci();
      await entered.promise;
      const second = retryFirst ? ci() : scheduled();
      observed.resolve(NO_RUN);

      await Promise.all([first, second]);
      expect(observations).toHaveLength(1);
      expect(readPending(context.paths)).toEqual(pending);

      await scheduled();
      expect(observations).toHaveLength(2);
    },
  );

  it("retires the pending deployment of a commit whose CI a later push superseded", async () => {
    const { context, events, observations, pending } = setup();
    const other = { ...pending, sha: "e".repeat(40) };
    writePending(context, other);
    await supersedeAfterCi(context, pending.sha);
    // Only the pending deployment of the superseded commit is retired.
    expect(readPending(context.paths)).toEqual(other);
    writePending(context, pending);
    writeLines(ciStatusFile(context.paths, pending.sha), "superseded");
    await supersedeAfterCi(context, pending.sha);
    expect(readPending(context.paths)).toBeUndefined();
    expect(existsSync(join(context.paths.deployDir, `${pending.sha}.superseded`))).toBe(true);
    // A retry finds a superseded watch's deployment still pending after a restart and retires it.
    writePending(context, pending);
    await retryDeploy(context);
    expect(readPending(context.paths)).toBeUndefined();
    expect(observations).toEqual([]);
    expect(events.list).toEqual([]);
  });

  it("observes after CI while a delivery holds its lock", async () => {
    const { context, observations, pending } = setup();
    writePending(context, pending);
    const delivery = holdLock(context.paths.deliveryLock, { nonBlocking: true });
    try {
      await deployAfterCi(context, pending.sha);
      expect(observations).toHaveLength(1);
      expect(readPending(context.paths)).toEqual(pending);
    } finally {
      delivery.release();
    }
  });

  it("logs a remote lookup failure and observes the retained deployment later", async () => {
    const { context, events, observations, pending, remote } = setup();
    writePending(context, pending);
    const healthy = remote.result;
    remote.result = failed;

    await retryDeploy(context);
    expect(readPending(context.paths)).toEqual(pending);
    expect(observations).toEqual([]);
    expect(context.lines).toEqual([
      expect.stringMatching(
        /^warning deployment of [0-9a-f]{12} not observed: remote branch unreadable: .*; the next minute tries again$/u,
      ),
    ]);
    expect(events.list).toEqual([]);

    remote.result = healthy;
    await retryDeploy(context);
    expect(observations).toHaveLength(1);
    expect(context.lines.slice(1)).toEqual([
      "info reading the remote branch works again after 1 failure",
    ]);
  });

  it("retains a deployment unobserved once the remote main names another commit", async () => {
    const { context, events, observations, pending, remote } = setup();
    writePending(context, pending);
    const own = remote.result;
    remote.result = ok(`${"e".repeat(40)}\trefs/heads/main\n`);
    await retryDeploy(context);
    await retryDeploy(context);
    const waits = `deployment of ${pending.sha.slice(0, 12)} not observed: the remote main is eeeeeeeeeeee`;
    expect(context.lines).toEqual([`info ${waits}`, `debug ${waits}`]);
    expect(observations).toEqual([]);
    expect(readPending(context.paths)).toEqual(pending);
    expect(events.list).toEqual([]);

    // Once the remote main was this commit again, another commit is news.
    const other = remote.result;
    remote.result = own;
    await retryDeploy(context);
    expect(observations).toHaveLength(1);
    remote.result = other;
    context.lines.length = 0;
    await retryDeploy(context);
    expect(context.lines).toEqual([`info ${waits}`]);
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
    await retryDeploy(context);
    expect(observations).toHaveLength(1);
  });
});

it("resumes the timed-out CI watch of the last push at a delivery", async () => {
  const { context, pending } = setup();
  writeLines(context.paths.lastPushSha, pending.sha);
  writeLines(ciStatusFile(context.paths, pending.sha), "timeout");
  const started: string[] = [];
  await retryPendingDelivery({ ...context, startCi: (sha) => started.push(sha) });
  expect(started).toEqual([pending.sha]);
});

describe("prepared deployment recovery", () => {
  it.each(["main", "admission ref"])(
    "keeps the prepared record when the remote read of the %s times out",
    async (read) => {
      const { context, events, pending, remote } = setup();
      mkdirSync(context.paths.deployDir);
      writeLines(preparedFile(context.paths), JSON.stringify(pending));
      const detail = "git timed out after 25000 ms";
      const timedOut = { signal: "SIGKILL", status: null, stderr: detail, stdout: "" } as const;
      const recovering = {
        ...context,
        exec: (spec: ExecSpec) =>
          spec.args[2] === "ls-remote" && spec.args.includes("--refs") === (read !== "main")
            ? Promise.resolve({ ...timedOut, timedOut: true })
            : context.exec(spec),
      };
      await retryPendingDelivery(recovering);
      expect(readPrepared(context.paths)).toEqual(pending);
      expect(readPending(context.paths)).toBeUndefined();
      expect(events.list).toEqual([]);
      expect(context.lines).toEqual([
        expect.stringMatching(
          new RegExp(
            `^warning deployment recovery of ${pending.sha.slice(0, 12)} deferred: .*${detail}; ` +
              "the next delivery tries again$",
            "u",
          ),
        ),
      ]);
      // The remote is read and holds another commit, so nothing is left to recover.
      remote.result = ok(`${"e".repeat(40)}\trefs/heads/main\n`);
      await retryPendingDelivery(context);
      expect(context.lines).toContain("info deployment recovery works again after 1 failure");
    },
  );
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
