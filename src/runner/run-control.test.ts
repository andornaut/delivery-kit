import { mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { readTrimmed } from "../lib/files.ts";
import { lockHeld } from "../lib/lock.ts";
import { readDeliveryControl, setDesiredDelivery } from "../state/control.ts";
import { ciStatusFile } from "../state/paths.ts";
import {
  fakeExec,
  githubDeployment,
  gitSync,
  hostGate,
  makeProject,
  manualClock,
  mergeFastForward,
  ok,
  recordingEvents,
  testContext,
} from "../testing/project.ts";
import { until } from "../testing/wait.ts";
import { deliver } from "./delivery/deliver.ts";
import { captureRequest, claimRequest, requestStore } from "./delivery/requests.ts";
import { watchCi } from "./post-push/ci.ts";
import { deployAfterCi } from "./post-push/deploy.ts";
import { runRunner } from "./run.ts";
import { deliveryRunnerReady } from "./session.ts";

vi.mock("./post-push/ci.ts", async (original) => ({
  ...(await original<typeof import("./post-push/ci.ts")>()),
  watchCi: vi.fn(() => Promise.resolve("success")),
}));
vi.mock("./delivery/requests.ts", async (original) => {
  const actual = await original<typeof import("./delivery/requests.ts")>();
  return { ...actual, claimRequest: vi.fn(actual.claimRequest) };
});

afterEach(() => vi.clearAllMocks());

function desired(dir: string, state: "enabled" | "paused"): void {
  setDesiredDelivery({ dir }, { reason: "operator test", state });
}

/**
 * A clock that starts before the files a test writes. The observer moves it on while children run, and
 * a clock 30 days past those files would let retention remove the logs of the gate in progress.
 */
function pastClock() {
  return manualClock(Date.UTC(2026, 10, 4, 3, 50) / 1000);
}

function runnerFile(base: string): string {
  const file = join(base, "cli.js");
  writeFileSync(file, "loaded test build");
  return file;
}

describe("delivery admission", () => {
  it("blocks a direct paused delivery before retry, remote reads or gate work", async () => {
    const test = makeProject();
    const head = mergeFastForward(test, "feature");
    const context = testContext(test, { exec: vi.fn(() => Promise.resolve(ok())) });
    desired(test.project.busDir, "paused");
    writeFileSync(
      context.paths.deployPending,
      `${JSON.stringify({ attempt: "first", schema: 2, sha: head })}\n`,
    );
    expect(await deliver(context)).toBe(1);
    expect(context.exec).not.toHaveBeenCalled();
    expect(readDeliveryControl({ dir: test.project.busDir }).desired.state).toBe("paused");
  });

  it("blocks invalid control without enabling it", async () => {
    const test = makeProject();
    writeFileSync(join(test.project.busDir, "delivery-control.json"), "invalid\n");
    const context = testContext(test, { exec: vi.fn(() => Promise.resolve(ok())) });
    expect(await deliver(context)).toBe(1);
    expect(context.exec).not.toHaveBeenCalled();
    expect(() => readDeliveryControl({ dir: test.project.busDir })).toThrow();
    expect(await deliver(context)).toBe(1);
    unlinkSync(join(test.project.busDir, "delivery-control.json"));
    await deliver(context);
    const held = "delivery held: delivery is paused or its control is unusable";
    const unusable = "delivery control unusable, so nothing is delivered: ";
    expect(context.lines.slice(0, 6)).toEqual([
      expect.stringContaining(`error ${unusable}`),
      expect.stringContaining(`debug ${unusable}`),
      `info ${held}`,
      expect.stringContaining(`debug ${unusable}`),
      `debug ${held}`,
      "info delivery control works again after 3 failures",
    ]);
  });

  it("claims a record again that was deleted and written while the runner runs", async () => {
    const test = makeProject((config) => {
      delete config.deploy;
    });
    const context = testContext(test, { exec: fakeExec(hostGate()) });
    const store = { dir: test.project.busDir };
    unlinkSync(context.paths.deliveryControl);
    expect(deliveryRunnerReady(context)).toBe(false);
    // The configured default counts only for the first claim, so a deleted pause delivers nothing.
    expect(() => readDeliveryControl(store)).toThrow("is missing");
    desired(test.project.busDir, "enabled");
    const head = mergeFastForward(test, "feature");
    expect(await deliver(context)).toBe(0);
    expect(gitSync(test.origin, "rev-parse", "main")).toBe(head);
    expect(readDeliveryControl(store).observed?.state).toBe("idle");
  });

  it("enables missing control on the first claim and delivers", async () => {
    const test = makeProject((config) => {
      delete config.deploy;
    });
    const head = mergeFastForward(test, "feature");
    unlinkSync(join(test.project.busDir, "delivery-control.json"));
    const context = testContext(test, { exec: fakeExec(hostGate()) });
    expect(await deliver(context)).toBe(0);
    expect(gitSync(test.origin, "rev-parse", "main")).toBe(head);
    expect(readDeliveryControl({ dir: test.project.busDir }).desired).toMatchObject({
      reason: "enabled on first claim",
      state: "enabled",
    });
  });

  it("finishes an admitted gate and push after pause, then blocks the next delivery", async () => {
    const test = makeProject((config) => {
      delete config.deploy;
    });
    const head = mergeFastForward(test, "feature");
    const gate = hostGate();
    let paused = false;
    const exec = fakeExec((spec) => {
      if (spec.command === "sh" && !paused) {
        desired(test.project.busDir, "paused");
        paused = true;
      }
      return gate(spec);
    });
    const context = testContext(test, { exec });
    expect(await deliver(context)).toBe(0);
    expect(paused).toBe(true);
    expect(gitSync(test.origin, "rev-parse", "main")).toBe(head);
    const before = exec.calls.length;
    mergeFastForward(test, "next");
    expect(await deliver(context)).toBe(1);
    expect(exec.calls).toHaveLength(before);
  });
});

describe("paused resident runner", () => {
  it("records a fatal loop failure and stops backgrounds before releasing the singleton lock", async () => {
    const test = makeProject();
    const context = testContext(test);
    // The loop cannot replace a directory with its state file.
    mkdirSync(context.paths.activeDelivery);
    await expect(
      runRunner(
        {
          cliPath: runnerFile(test.base),
          signal: new AbortController().signal,
        },
        () => context,
      ),
    ).rejects.toThrow("EISDIR");
    expect(readDeliveryControl({ dir: test.project.busDir }).observed?.state).toBe("failed");
    expect(lockHeld(context.paths.runnerLock)).toBe(false);
  });

  it("holds the singleton lock after a stop until its CI watches have ended", async () => {
    const test = makeProject();
    const context = testContext(test);
    mkdirSync(context.paths.ciDir, { recursive: true });
    const head = gitSync(test.repo, "rev-parse", "main");
    writeFileSync(ciStatusFile(context.paths, head), "running\n");
    let finish: (value: "success") => void = () => undefined;
    vi.mocked(watchCi).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const stop = new AbortController();
    const running = runRunner(
      { cliPath: runnerFile(test.base), signal: stop.signal },
      () => context,
    );
    try {
      await until(() => context.lines.some((line) => line.startsWith("info started: ")));
      stop.abort();
      // Time in which a runner that does not wait for the watch would release the lock.
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
      expect(lockHeld(context.paths.runnerLock)).toBe(true);
    } finally {
      stop.abort();
      finish("success");
      await running;
    }
    expect(lockHeld(context.paths.runnerLock)).toBe(false);
  });

  it("honours a reservation when pause occurs before the request is claimed", async () => {
    const test = makeProject((config) => {
      delete config.deploy;
    });
    const head = mergeFastForward(test, "feature");
    const context = testContext(test, { clock: pastClock(), exec: fakeExec(hostGate()) });
    await captureRequest(requestStore(context));
    vi.mocked(claimRequest).mockImplementationOnce(async (store) => {
      const record = readDeliveryControl({ dir: test.project.busDir });
      expect(Object.keys(record.activities)).toHaveLength(1);
      desired(test.project.busDir, "paused");
      const actual =
        await vi.importActual<typeof import("./delivery/requests.ts")>("./delivery/requests.ts");
      return actual.claimRequest(store);
    });
    const stop = new AbortController();
    const running = runRunner(
      { cliPath: runnerFile(test.base), signal: stop.signal },
      () => context,
    );
    try {
      await until(() =>
        readFileSync(join(context.paths.requestsDir, `${head}.json`), "utf8").includes(
          '"finished"',
        ),
      );
      expect(gitSync(test.origin, "rev-parse", "main")).toBe(head);
      expect(readDeliveryControl({ dir: test.project.busDir }).desired.state).toBe("paused");
    } finally {
      stop.abort();
      await running;
    }
  });

  it("keeps requests pending across scheduled slots and restart, then serves them on resume", async () => {
    const test = makeProject((config) => {
      delete config.deploy;
    });
    const head = mergeFastForward(test, "feature");
    desired(test.project.busDir, "paused");
    const clock = manualClock(Date.UTC(2026, 10, 9, 21, 19, 55) / 1000);
    const exec = fakeExec(hostGate());
    const events = recordingEvents();
    const context = testContext(test, { clock, events, exec });
    await captureRequest(requestStore(context));
    const path = join(context.paths.requestsDir, `${head}.json`);
    const initial = readFileSync(path, "utf8");
    const cliPath = runnerFile(test.base);
    for (let iteration = 0; iteration < 2; iteration += 1) {
      const stop = new AbortController();
      const start = clock.now();
      const running = runRunner({ cliPath, signal: stop.signal }, () => context);
      try {
        // eslint-disable-next-line no-await-in-loop
        await until(() => clock.now() > start + 4000);
        expect(readFileSync(path, "utf8")).toBe(initial);
        expect(exec.calls.some((call) => call.command === "sh")).toBe(false);
      } finally {
        stop.abort();
        // eslint-disable-next-line no-await-in-loop
        await running;
      }
      expect(readDeliveryControl({ dir: test.project.busDir }).observed?.state).toBe("stopped");
    }
    desired(test.project.busDir, "enabled");
    const stop = new AbortController();
    const running = runRunner({ cliPath, signal: stop.signal }, () => context);
    try {
      await until(() => readFileSync(path, "utf8").includes('"finished"'));
      expect(gitSync(test.origin, "rev-parse", "main")).toBe(head);
    } finally {
      stop.abort();
      await running;
    }
  });

  it.each(["failure"] as const)(
    "resumes recorded CI while paused and records %s with its exact SHA",
    async (result) => {
      const test = makeProject();
      const head = gitSync(test.repo, "rev-parse", "main");
      const context = testContext(test);
      mkdirSync(context.paths.ciDir, { recursive: true });
      writeFileSync(join(context.paths.ciDir, `${head}.status`), "running\n");
      desired(test.project.busDir, "paused");
      vi.mocked(watchCi).mockResolvedValueOnce(result);
      const stop = new AbortController();
      const running = runRunner(
        { cliPath: runnerFile(test.base), signal: stop.signal },
        () => context,
      );
      try {
        await until(
          () => readDeliveryControl({ dir: test.project.busDir }).observed?.state === "failed",
        );
        expect(readDeliveryControl({ dir: test.project.busDir }).observed?.sha).toBe(head);
      } finally {
        stop.abort();
        await running;
      }
    },
  );

  it("keeps another CI activity current when an older watch fails", async () => {
    const test = makeProject();
    const first = gitSync(test.repo, "rev-parse", "main");
    const second = mergeFastForward(test, "feature");
    const context = testContext(test);
    mkdirSync(context.paths.ciDir, { recursive: true });
    for (const sha of [first, second]) {
      writeFileSync(join(context.paths.ciDir, `${sha}.status`), "running\n");
    }
    desired(test.project.busDir, "paused");
    let finishFirst: (value: "failure") => void = () => undefined;
    let finishSecond: (value: "success") => void = () => undefined;
    const older = new Promise<"failure">((resolve) => {
      finishFirst = resolve;
    });
    const newer = new Promise<"success">((resolve) => {
      finishSecond = resolve;
    });
    vi.mocked(watchCi).mockImplementation((_context, sha) => (sha === first ? older : newer));
    const stop = new AbortController();
    const running = runRunner(
      { cliPath: runnerFile(test.base), signal: stop.signal },
      () => context,
    );
    try {
      await until(() => vi.mocked(watchCi).mock.calls.length === 2);
      finishFirst("failure");
      await until(
        () =>
          Object.keys(readDeliveryControl({ dir: test.project.busDir }).activities).length === 1,
      );
      expect(readDeliveryControl({ dir: test.project.busDir }).observed).toMatchObject({
        sha: second,
        state: "checking",
      });
      finishSecond("success");
      await until(
        () =>
          Object.keys(readDeliveryControl({ dir: test.project.busDir }).activities).length === 0,
      );
      expect(readDeliveryControl({ dir: test.project.busDir }).observed).toMatchObject({
        sha: first,
        state: "failed",
      });
    } finally {
      finishFirst("failure");
      finishSecond("success");
      vi.mocked(watchCi).mockResolvedValue("success");
      stop.abort();
      await running;
    }
  });

  it("finishes a pushed pending deployment after CI while paused", async () => {
    const test = makeProject((config) => {
      delete config.deploy!.skipPattern;
    });
    const head = mergeFastForward(test, "feature");
    const gate = hostGate();
    const exec = fakeExec((spec) =>
      spec.command === "gh" ? githubDeployment(spec, test.config.git.github, head) : gate(spec),
    );
    const context = testContext(test, { exec });
    expect(await deliver(context)).toBe(0);
    desired(test.project.busDir, "paused");
    mkdirSync(context.paths.ciDir, { recursive: true });
    writeFileSync(ciStatusFile(context.paths, head), "success\n");
    await deployAfterCi(context, head);
    expect(readFileSync(context.paths.lastDeploySha, "utf8")).toBe(`${head}\n`);
    expect(readDeliveryControl({ dir: test.project.busDir }).observed?.state).toBe("idle");
  });
});

describe("delivery errors", () => {
  it("reports an unreadable request receipt found at startup once and keeps the schedule", async () => {
    const test = makeProject((config) => {
      delete config.deploy;
    });
    const head = mergeFastForward(test, "feature");
    const events = recordingEvents();
    const clock = pastClock();
    const start = clock.time;
    const reports = () => events.list.filter(([type]) => type === "delivery_error").length;
    // The observer's sleeps would pass the slot while the loop waits for the request lock.
    const sleep = clock.sleep;
    clock.sleep = async (seconds, signal) => {
      const slept = sleep(seconds, signal);
      if (reports() === 0) {
        clock.time = start;
      }
      await slept;
    };
    const exec = fakeExec(hostGate());
    // Requests are retried, and reported again, after the slot: count the reports at its push.
    let atPush: number | undefined;
    const context = testContext(test, {
      clock,
      events,
      exec: (spec) => {
        if (spec.command === "git" && spec.args.includes("push")) {
          atPush ??= reports();
        }
        return exec(spec);
      },
    });
    mkdirSync(context.paths.requestsDir, { recursive: true });
    writeFileSync(join(context.paths.requestsDir, "broken.json"), "invalid\n");
    const stop = new AbortController();
    const running = runRunner(
      { cliPath: runnerFile(test.base), signal: stop.signal },
      () => context,
    );
    try {
      await until(() => gitSync(test.origin, "rev-parse", "main") === head);
      expect(atPush).toBe(1);
    } finally {
      stop.abort();
      await running;
    }
  });

  it("reports a scheduled delivery whose state cannot be written and keeps the schedule", async () => {
    const test = makeProject((config) => {
      delete config.deploy;
    });
    const head = mergeFastForward(test, "feature");
    const events = recordingEvents();
    const clock = manualClock(Date.UTC(2026, 10, 4, 3, 59, 55) / 1000);
    const context = testContext(test, { clock, events, exec: fakeExec(hostGate()) });
    const sleep = clock.sleep;
    let blocked = false;
    clock.sleep = async (seconds, signal) => {
      await sleep(seconds, signal);
      if (!blocked && readTrimmed(context.paths.activeDelivery) === "") {
        blocked = true;
        rmSync(context.paths.activeDelivery);
        mkdirSync(context.paths.activeDelivery);
      } else if (events.list.some(([type]) => type === "delivery_error")) {
        rmSync(context.paths.activeDelivery, { force: true, recursive: true });
      }
    };
    const stop = new AbortController();
    const running = runRunner(
      { cliPath: runnerFile(test.base), signal: stop.signal },
      () => context,
    );
    try {
      await until(() => gitSync(test.origin, "rev-parse", "main") === head);
      expect(events.list.filter(([type]) => type === "delivery_error")).toEqual([
        ["delivery_error", expect.any(String), expect.stringContaining("EISDIR")],
      ]);
    } finally {
      stop.abort();
      await running;
    }
  });

  it("reports an unexpected request failure as delivery_error and keeps the runner", async () => {
    const test = makeProject((config) => {
      delete config.deploy;
    });
    const head = mergeFastForward(test, "feature");
    const events = recordingEvents();
    const context = testContext(test, { clock: pastClock(), events, exec: fakeExec(hostGate()) });
    await captureRequest(requestStore(context));
    vi.mocked(claimRequest).mockRejectedValueOnce(new Error("receipt store unavailable"));
    const receipt = join(context.paths.requestsDir, `${head}.json`);
    const stop = new AbortController();
    const running = runRunner(
      { cliPath: runnerFile(test.base), signal: stop.signal },
      () => context,
    );
    try {
      await until(() => readFileSync(receipt, "utf8").includes('"finished"'));
      expect(gitSync(test.origin, "rev-parse", "main")).toBe(head);
      expect(events.list.filter(([type]) => type === "delivery_error")).toEqual([
        [
          "delivery_error",
          expect.any(String),
          expect.stringContaining("receipt store unavailable"),
        ],
      ]);
    } finally {
      stop.abort();
      await running;
    }
  });
});
