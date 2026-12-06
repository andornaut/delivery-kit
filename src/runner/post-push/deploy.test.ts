import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { holdLock } from "@andornaut/coordination-kit/build/shared";
import { describe, expect, it } from "vitest";

import { type ExecResult, Interrupted, spawnExec, WRANGLER_ENTRY } from "../../lib/exec.ts";
import { writeLines } from "../../lib/files.ts";
import { readDeliveryControl } from "../../state/control.ts";
import { ciStatusFile } from "../../state/paths.ts";
import { lockHeld } from "../../status/locks.ts";
import {
  commitFile,
  gitSync,
  makeGame,
  ok,
  recordingEvents,
  testContext,
} from "../../testing/game.ts";
import { withDeliveryRunner } from "../session.ts";
import {
  deployAfterCi,
  deployNeeded,
  readPending,
  retryDeploy,
  sharesAttempt,
  stageDeploy,
} from "./deploy.ts";
import { sealPayload } from "./payload.ts";

const failed: ExecResult = { status: 1, stderr: "temporarily unavailable", stdout: "" };

function setup(deploy: () => ExecResult | Promise<ExecResult> = () => ok()) {
  const test = makeGame();
  const sha = gitSync(test.repo, "rev-parse", "main");
  const events = recordingEvents();
  const wranglerCalls: (string | undefined)[] = [];
  const remote = { result: ok(`${sha}\trefs/heads/main\n`) };
  const context = testContext(test, {
    events,
    exec: async (spec) => {
      if (spec.command === process.execPath) {
        wranglerCalls.push(spec.cwd);
        return deploy();
      }
      if (spec.args[2] === "ls-remote") {
        return remote.result;
      }
      return spawnExec(spec);
    },
  });
  const gated = (head: string) => {
    const work = join(context.paths.dir, `gate-${head}`);
    gitSync(test.repo, "worktree", "add", "-q", "--detach", work, head);
    const entry = join(work, WRANGLER_ENTRY);
    mkdirSync(dirname(entry), { recursive: true });
    mkdirSync(join(work, "dist"));
    writeFileSync(entry, "// fixture Wrangler\n");
    writeLines(
      join(work, "node_modules/wrangler/package.json"),
      '{"name":"wrangler","version":"1.0.0"}',
    );
    writeLines(join(work, "wrangler.jsonc"), '{"name":"example","assets":{"directory":"./dist"}}');
    writeLines(join(work, "dist/index.html"), "gated");
    writeLines(join(work, ".bus-built.sha"), head);
    return { sha: head, work };
  };
  const pending = gated(sha);
  mkdirSync(context.paths.ciDir, { recursive: true });
  writeLines(ciStatusFile(context.paths, sha), "success");
  return { context, events, gated, pending, remote, test, wranglerCalls };
}

function writeLegacyPending(
  context: ReturnType<typeof setup>["context"],
  pending: ReturnType<typeof setup>["pending"],
): void {
  writeLines(context.paths.deployPending, pending.sha, pending.work);
}

describe("pending deployment lifecycle", () => {
  it.each([false, true])(
    "shares a failed attempt with an overlapping trigger (retry first: %s)",
    async (retryFirst) => {
      const entered = Promise.withResolvers<void>();
      const deploy = Promise.withResolvers<ExecResult>();
      const { context, events, pending, wranglerCalls } = setup(() => {
        entered.resolve();
        return deploy.promise;
      });
      writeLegacyPending(context, pending);

      const ci = () => deployAfterCi(context, pending.sha);
      const scheduled = () => withDeliveryRunner(context, () => retryDeploy(context));
      const first = retryFirst ? scheduled() : ci();
      await entered.promise;
      const second = retryFirst ? ci() : scheduled();
      deploy.resolve(failed);

      await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
      expect(wranglerCalls).toEqual([pending.work]);
      expect(events.list.filter(([kind]) => kind === "deploy_retry")).toHaveLength(1);
      expect(readPending(context.paths)).toEqual(pending);
      expect(existsSync(pending.work)).toBe(true);

      await expect(scheduled()).resolves.toBe(false);
      expect(wranglerCalls).toEqual([pending.work, pending.work]);
    },
  );

  it("retains a shared digest when another push is prepared during deployment", async () => {
    const entered = Promise.withResolvers<void>();
    const deploy = Promise.withResolvers<ExecResult>();
    const { context, gated, pending, remote, test, wranglerCalls } = setup(() => {
      entered.resolve();
      return deploy.promise;
    });
    const digest = sealPayload(context.paths.deployDir, pending.work, pending.sha);
    writeLines(
      context.paths.deployPending,
      JSON.stringify({ attempt: "first", digest, schema: 1, sha: pending.sha }),
    );
    gitSync(test.repo, "worktree", "remove", "--force", pending.work);
    const payload = join(context.paths.deployDir, "payloads", digest);
    const next = gated(commitFile(test.repo, "next.txt", "next\n"));
    expect(sealPayload(context.paths.deployDir, next.work, next.sha)).toBe(digest);
    writeLines(
      join(context.paths.deployDir, "prepared.json"),
      JSON.stringify({ attempt: "second", digest, schema: 1, sha: next.sha }),
    );
    gitSync(test.repo, "worktree", "remove", "--force", next.work);

    const first = deployAfterCi(context, pending.sha);
    await entered.promise;
    remote.result = ok(`${next.sha}\trefs/heads/main\n`);
    const stage = stageDeploy(context, next, true);
    const stale = deployAfterCi(context, pending.sha);
    deploy.resolve(ok());

    await expect(Promise.all([first, stage, stale])).resolves.toEqual([true, undefined, false]);
    expect(wranglerCalls).toEqual([expect.stringContaining("upload-")]);
    const completed = join(context.paths.deployDir, `${pending.sha}.completed`);
    expect(JSON.parse(readFileSync(completed, "utf8"))).toMatchObject({ sha: pending.sha, digest });
    expect(readPending(context.paths)).toMatchObject({ sha: next.sha, digest });
    expect(existsSync(payload)).toBe(true);
    expect(existsSync(pending.work)).toBe(false);
    expect(existsSync(next.work)).toBe(false);
  });

  it("deploys after CI while a departure holds its lock", async () => {
    const { context, pending, wranglerCalls } = setup();
    writeLegacyPending(context, pending);
    const departure = holdLock(context.paths.departureLock, { nonBlocking: true });
    try {
      await expect(deployAfterCi(context, pending.sha)).resolves.toBe(true);
      expect(wranglerCalls).toEqual([pending.work]);
    } finally {
      departure.release();
    }
  });

  it("holds a direct caller's singleton while an overlapping deployment remains active", async () => {
    const entered = Promise.withResolvers<void>();
    const deploy = Promise.withResolvers<ExecResult>();
    const { context, pending } = setup(() => {
      entered.resolve();
      return deploy.promise;
    });
    writeLegacyPending(context, pending);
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
      deploy.resolve(ok());
      await ci;
    }
    expect(lockHeld(context.paths.runnerLock)).toBe(false);
    expect(lockHeld(context.paths.loopLock)).toBe(false);
  });

  it("records a remote lookup failure and retries the retained deployment later", async () => {
    const { context, events, pending, remote, wranglerCalls } = setup();
    writeLegacyPending(context, pending);
    const healthy = remote.result;
    remote.result = failed;

    await expect(retryDeploy(context)).resolves.toBe(false);
    expect(readPending(context.paths)).toEqual(pending);
    expect(existsSync(pending.work)).toBe(true);
    expect(wranglerCalls).toEqual([]);
    expect(context.lines).toContainEqual(expect.stringContaining("remote main lookup failed"));
    expect(events.list).toEqual([
      ["deploy_failure", pending.sha, expect.stringContaining("retained pending assets")],
    ]);
    expect(readDeliveryControl({ dir: context.paths.dir }).lastFailure?.sha).toBe(pending.sha);

    remote.result = healthy;
    await expect(retryDeploy(context)).resolves.toBe(true);
    expect(wranglerCalls).toEqual([pending.work]);
    expect(readPending(context.paths)).toBeUndefined();
  });

  it("propagates an interrupted remote lookup and releases the lifecycle lock", async () => {
    const { context, events, pending, remote, wranglerCalls } = setup();
    writeLegacyPending(context, pending);
    const healthy = remote.result;
    remote.result = { signal: "SIGTERM", status: null, stderr: "", stdout: "" };

    await expect(deployAfterCi(context, pending.sha)).rejects.toBeInstanceOf(Interrupted);
    expect(readPending(context.paths)).toEqual(pending);
    expect(wranglerCalls).toEqual([]);
    expect(events.list).toEqual([]);
    expect(readDeliveryControl({ dir: context.paths.dir }).lastFailure).toBeNull();

    remote.result = healthy;
    await expect(retryDeploy(context)).resolves.toBe(true);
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
