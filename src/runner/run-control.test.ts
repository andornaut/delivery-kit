import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { lockIsFree } from "../lib/lock.ts";
import { readDeliveryControl, setDesiredDelivery } from "../state/control.ts";
import { ciStatusFile } from "../state/paths.ts";
import { receiptStem } from "../state/request-receipts.ts";
import {
  fakeExec,
  gateDocker,
  githubDeployment,
  gitSync,
  makeApp,
  manualClock,
  mergeFastForward,
  ok,
  recordingEvents,
  testContext,
} from "../testing/app.ts";
import { depart } from "./departure/depart.ts";
import { captureRequest, claimRequest, requestStore } from "./departure/requests.ts";
import { watchCi } from "./post-push/ci.ts";
import { deployAfterCi } from "./post-push/deploy.ts";
import { runRunner } from "./run.ts";

vi.mock("./post-push/ci.ts", async (original) => ({
  ...(await original<typeof import("./post-push/ci.ts")>()),
  watchCi: vi.fn(() => Promise.resolve("success")),
}));
vi.mock("./departure/requests.ts", async (original) => {
  const actual = await original<typeof import("./departure/requests.ts")>();
  return { ...actual, claimRequest: vi.fn(actual.claimRequest) };
});

afterEach(() => vi.clearAllMocks());

function desired(dir: string, state: "enabled" | "paused"): void {
  setDesiredDelivery({ dir }, { reason: "operator test", state });
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    if (condition()) {
      return;
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  throw new Error("runner did not reach the expected state");
}

function runnerFile(base: string): string {
  const file = join(base, "cli.js");
  writeFileSync(file, "loaded test build");
  return file;
}

describe("delivery admission", () => {
  it("blocks a direct paused departure before retry, remote reads or gate work", async () => {
    const test = makeApp();
    const head = mergeFastForward(test, "feature");
    const context = testContext(test, { exec: vi.fn(() => Promise.resolve(ok())) });
    desired(test.app.busDir, "paused");
    writeFileSync(context.paths.deployPending, `${head}\n/retained\n`);
    expect(await depart(context)).toBe(1);
    expect(context.exec).not.toHaveBeenCalled();
    expect(readDeliveryControl({ dir: test.app.busDir }).desired.state).toBe("paused");
  });

  it("blocks invalid control without enabling it", async () => {
    const test = makeApp();
    writeFileSync(join(test.app.busDir, "delivery-control.json"), "invalid\n");
    const context = testContext(test, { exec: vi.fn(() => Promise.resolve(ok())) });
    expect(await depart(context)).toBe(1);
    expect(context.exec).not.toHaveBeenCalled();
    expect(() => readDeliveryControl({ dir: test.app.busDir })).toThrow();
  });

  it("enables missing control on the first claim and departs", async () => {
    const test = makeApp((config) => {
      config.deploy!.mode = "none";
    });
    const head = mergeFastForward(test, "feature");
    unlinkSync(join(test.app.busDir, "delivery-control.json"));
    const context = testContext(test, { exec: fakeExec(gateDocker()) });
    expect(await depart(context)).toBe(0);
    expect(gitSync(test.origin, "rev-parse", "main")).toBe(head);
    expect(readDeliveryControl({ dir: test.app.busDir }).desired).toMatchObject({
      reason: "enabled on first claim",
      requester: null,
      state: "enabled",
    });
  });

  it("finishes an admitted gate and push after pause, then blocks the next departure", async () => {
    const test = makeApp((config) => {
      config.deploy!.mode = "none";
    });
    const head = mergeFastForward(test, "feature");
    const docker = gateDocker();
    let paused = false;
    const exec = fakeExec((spec) => {
      if (spec.command === "docker" && spec.args[0] === "create") {
        desired(test.app.busDir, "paused");
        paused = true;
      }
      return docker(spec);
    });
    const context = testContext(test, { exec });
    expect(await depart(context)).toBe(0);
    expect(paused).toBe(true);
    expect(gitSync(test.origin, "rev-parse", "main")).toBe(head);
    const before = exec.calls.length;
    mergeFastForward(test, "next");
    expect(await depart(context)).toBe(1);
    expect(exec.calls).toHaveLength(before);
  });
});

describe("paused resident runner", () => {
  it("records a fatal loop failure and stops backgrounds before releasing singleton locks", async () => {
    const test = makeApp();
    const context = testContext(test);
    mkdirSync(context.paths.requestsDir, { recursive: true });
    writeFileSync(join(context.paths.requestsDir, "broken.json"), "invalid\n");
    await expect(
      runRunner(
        {
          cliPath: runnerFile(test.base),
          signal: new AbortController().signal,
        },
        () => context,
      ),
    ).rejects.toThrow(SyntaxError);
    expect(readDeliveryControl({ dir: test.app.busDir }).observed?.state).toBe("failed");
    expect(lockIsFree(context.paths.runnerLock)).toBe(true);
    expect(lockIsFree(context.paths.loopLock)).toBe(true);
  });

  it("honours a reservation when pause occurs before the request is claimed", async () => {
    const test = makeApp((config) => {
      config.deploy!.mode = "none";
    });
    const head = mergeFastForward(test, "feature");
    const context = testContext(test, { exec: fakeExec(gateDocker()) });
    await captureRequest(requestStore(context), "race");
    vi.mocked(claimRequest).mockImplementationOnce(async (store) => {
      const record = readDeliveryControl({ dir: test.app.busDir });
      expect(Object.keys(record.activities)).toHaveLength(1);
      desired(test.app.busDir, "paused");
      const actual =
        await vi.importActual<typeof import("./departure/requests.ts")>("./departure/requests.ts");
      return actual.claimRequest(store);
    });
    const stop = new AbortController();
    const running = runRunner(
      { cliPath: runnerFile(test.base), signal: stop.signal },
      () => context,
    );
    try {
      await until(() =>
        readFileSync(
          join(context.paths.requestsDir, `${receiptStem("race")}.json`),
          "utf8",
        ).includes('"finished"'),
      );
      expect(gitSync(test.origin, "rev-parse", "main")).toBe(head);
      expect(readDeliveryControl({ dir: test.app.busDir }).desired.state).toBe("paused");
    } finally {
      stop.abort();
      await running;
    }
  });

  it("keeps requests pending across scheduled slots and restart, then serves them on resume", async () => {
    const test = makeApp((config) => {
      config.deploy!.mode = "none";
    });
    const head = mergeFastForward(test, "feature");
    desired(test.app.busDir, "paused");
    const clock = manualClock(Date.UTC(2026, 10, 9, 21, 19, 55) / 1000);
    const exec = fakeExec(gateDocker());
    const events = recordingEvents();
    const context = testContext(test, { clock, events, exec });
    await captureRequest(requestStore(context), "pending");
    const path = join(context.paths.requestsDir, `${receiptStem("pending")}.json`);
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
        expect(
          exec.calls.some((call) => call.command === "docker" && call.args[0] === "create"),
        ).toBe(false);
      } finally {
        stop.abort();
        // eslint-disable-next-line no-await-in-loop
        await running;
      }
      expect(readDeliveryControl({ dir: test.app.busDir }).observed?.state).toBe("stopped");
    }
    // Observation continues while paused.
    expect(events.list.some(([type]) => type === "scheduled-delivery-status")).toBe(true);
    desired(test.app.busDir, "enabled");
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
      const test = makeApp();
      const head = gitSync(test.repo, "rev-parse", "main");
      const context = testContext(test);
      mkdirSync(context.paths.ciDir, { recursive: true });
      writeFileSync(join(context.paths.ciDir, `${head}.status`), "running\n");
      desired(test.app.busDir, "paused");
      vi.mocked(watchCi).mockResolvedValueOnce(result);
      const stop = new AbortController();
      const running = runRunner(
        { cliPath: runnerFile(test.base), signal: stop.signal },
        () => context,
      );
      try {
        await until(
          () => readDeliveryControl({ dir: test.app.busDir }).observed?.state === "failed",
        );
        expect(readDeliveryControl({ dir: test.app.busDir }).observed?.sha).toBe(head);
      } finally {
        stop.abort();
        await running;
      }
    },
  );

  it("keeps another CI activity current when an older watch fails", async () => {
    const test = makeApp();
    const first = gitSync(test.repo, "rev-parse", "main");
    const second = mergeFastForward(test, "feature");
    const context = testContext(test);
    mkdirSync(context.paths.ciDir, { recursive: true });
    for (const sha of [first, second]) {
      writeFileSync(join(context.paths.ciDir, `${sha}.status`), "running\n");
    }
    desired(test.app.busDir, "paused");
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
        () => Object.keys(readDeliveryControl({ dir: test.app.busDir }).activities).length === 1,
      );
      expect(readDeliveryControl({ dir: test.app.busDir }).observed).toMatchObject({
        sha: second,
        state: "checking",
      });
      finishSecond("success");
      await until(
        () => Object.keys(readDeliveryControl({ dir: test.app.busDir }).activities).length === 0,
      );
      expect(readDeliveryControl({ dir: test.app.busDir }).observed).toMatchObject({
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
    const test = makeApp((config) => {
      delete config.deploy!.skipPattern;
    });
    const head = mergeFastForward(test, "feature");
    const docker = gateDocker();
    const exec = fakeExec((spec) =>
      spec.command === "gh" ? githubDeployment(spec, test.config.git.github, head) : docker(spec),
    );
    const context = testContext(test, { exec });
    expect(await depart(context)).toBe(0);
    desired(test.app.busDir, "paused");
    mkdirSync(context.paths.ciDir, { recursive: true });
    writeFileSync(ciStatusFile(context.paths, head), "success\n");
    expect(await deployAfterCi(context, head)).toBe(true);
    expect(readFileSync(context.paths.lastDeploySha, "utf8")).toBe(`${head}\n`);
    expect(readDeliveryControl({ dir: test.app.busDir }).observed?.state).toBe("idle");
  });
});

describe("departure errors", () => {
  it("reports an unexpected request failure as blocked-departure and keeps the runner", async () => {
    const test = makeApp((config) => {
      config.deploy!.mode = "none";
    });
    const head = mergeFastForward(test, "feature");
    const events = recordingEvents();
    const context = testContext(test, { events, exec: fakeExec(gateDocker()) });
    await captureRequest(requestStore(context), "r1");
    vi.mocked(claimRequest).mockRejectedValueOnce(new Error("receipt store unavailable"));
    const receipt = join(context.paths.requestsDir, `${receiptStem("r1")}.json`);
    const stop = new AbortController();
    const running = runRunner(
      { cliPath: runnerFile(test.base), signal: stop.signal },
      () => context,
    );
    try {
      await until(() => readFileSync(receipt, "utf8").includes('"finished"'));
      expect(gitSync(test.origin, "rev-parse", "main")).toBe(head);
      expect(events.list.filter(([type]) => type === "blocked-departure")).toEqual([
        [
          "blocked-departure",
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
