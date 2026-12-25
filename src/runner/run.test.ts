import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readTrimmed, writeLines } from "../lib/files.ts";
import { pendingMessages } from "../state/outbox.ts";
import { ciStatusFile } from "../state/paths.ts";
import { receiptStem } from "../state/request-receipts.ts";
import {
  fakeExec,
  githubDeployment,
  gitSync,
  hostGate,
  makeApp,
  manualClock,
  mergeFastForward,
  ok,
  recordingEvents,
  type TestApp,
  testContext,
} from "../testing/app.ts";
import { runAt } from "../testing/cli.ts";
import { until } from "../testing/wait.ts";
import { departureLoop, scheduledStep } from "./departure/loop.ts";
import { captureRequest, recoverRequests, requestStore } from "./departure/requests.ts";
import { RunnerRefused, runRunner } from "./run.ts";

function holdWithBash(path: string): Promise<() => void> {
  writeFileSync(path, "holder-token\n");
  const holder = spawn(
    "bash",
    ["-c", 'exec 5<>"$1"; flock 5; echo held; exec sleep 60', "h", path],
    {
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  return new Promise((resolve) => {
    holder.stdout.once("data", () => {
      resolve(() => holder.kill("SIGKILL"));
    });
  });
}

function cliFile(test: TestApp): string {
  const path = join(test.base, "cli.js");
  writeFileSync(path, "loaded build");
  return path;
}

describe("runRunner", () => {
  it("refuses a second runner and leaves the holder's token intact", async () => {
    const test = makeApp();
    const context = testContext(test);
    const control = readFileSync(join(context.paths.dir, "delivery-control.json"), "utf8");
    const release = await holdWithBash(context.paths.runnerLock);
    try {
      await expect(
        runRunner({ cliPath: cliFile(test), signal: new AbortController().signal }, () => context),
      ).rejects.toThrow(new RunnerRefused("a runner is already active"));
      expect(readFileSync(context.paths.runnerLock, "utf8")).toBe("holder-token\n");
      expect(readFileSync(join(context.paths.dir, "delivery-control.json"), "utf8")).toBe(control);
    } finally {
      release();
    }
  });

  it.each([true, false])(
    "records the runner, serves a request and stops on abort (scheduled: %s)",
    async (scheduled) => {
      const test = makeApp((config) => {
        delete config.deploy;
        if (!scheduled) {
          delete config.cron;
        }
      });
      mergeFastForward(test, "feature");
      const events = recordingEvents();
      const clock = manualClock(Date.UTC(2026, 10, 4, 3, 15, 0) / 1000);
      const controller = new AbortController();
      const started: string[] = [];
      const context = testContext(test, {
        clock,
        events,
        exec: fakeExec(hostGate()),
        startCi: (sha) => started.push(sha),
      });
      await captureRequest(requestStore(context), "r1");
      const running = runRunner(
        { cliPath: cliFile(test), signal: controller.signal },
        () => context,
      );
      const request = join(context.paths.requestsDir, `${receiptStem("r1")}.json`);
      await until(() => readTrimmed(request)?.includes('"finished"') === true);
      controller.abort();
      await running;
      expect(JSON.parse(readFileSync(request, "utf8")), context.lines.join("\n")).toMatchObject({
        delivery_exit: 0,
        state: "finished",
      });
      expect(started).toHaveLength(1);
      expect(JSON.parse(readFileSync(context.paths.runnerJson, "utf8"))).toMatchObject({
        cli_path: expect.stringContaining("cli.js"),
        cli_sha256: createHash("sha256").update("loaded build").digest("hex"),
        pid: process.pid,
        schema: 2,
      });
      expect(readTrimmed(context.paths.runnerLock)).toBe(
        JSON.parse(readFileSync(context.paths.runnerJson, "utf8")).token,
      );
      expect(readFileSync(context.paths.activeDeparture, "utf8")).toBe("");
      expect(events.opens).toBe(1);
      const token = JSON.parse(readFileSync(context.paths.runnerJson, "utf8")).token as string;
      expect(events.starts).toEqual([
        [
          token,
          {
            cliSha256: createHash("sha256").update("loaded build").digest("hex"),
            deliveryKitVersion: expect.any(String),
            token,
          },
        ],
      ]);
      // An app without deploy keeps the reason until CI passes for the pushed SHA.
      expect(readTrimmed(join(context.paths.deployDir, `${started[0] ?? ""}.skipped`))).toBe(
        "delivery-kit.json has no deploy",
      );
    },
  );
});

describe("one-off delivery", () => {
  it("holds an explicit request while paused and delivers it after resume", async () => {
    const test = makeApp((config) => {
      delete config.cron;
      delete config.deploy;
    });
    const head = mergeFastForward(test, "feature");
    const controller = new AbortController();
    const clock = manualClock(Date.UTC(2026, 10, 4, 3, 59, 55) / 1000);
    const context = testContext(test, { clock, exec: fakeExec(hostGate()) });
    expect(
      (await runAt(test.root, "delivery", "pause", test.app.id, "--reason", "hold")).code,
    ).toBe(0);
    const captured = await runAt(test.root, "delivery", "ship", test.app.id, "--key", "one-off");
    expect(JSON.parse(captured.out)).toEqual({ head, key: "one-off", state: "pending" });
    const request = join(context.paths.requestsDir, `${receiptStem("one-off")}.json`);
    const running = runRunner({ cliPath: cliFile(test), signal: controller.signal }, () => context);
    try {
      await until(() => context.lines.some((line) => line.includes("one-off only")));
      expect(readTrimmed(request)).toContain('"pending"');
      expect(gitSync(test.origin, "rev-parse", "main")).not.toBe(head);
      expect((await runAt(test.root, "delivery", "resume", test.app.id)).code).toBe(0);
      await until(() => readTrimmed(request)?.includes('"finished"') === true);
      expect(JSON.parse(readFileSync(request, "utf8"))).toMatchObject({
        delivery_exit: 0,
        head,
        state: "finished",
      });
      expect(gitSync(test.origin, "rev-parse", "main")).toBe(head);
    } finally {
      controller.abort();
      await running;
    }
  });

  it("never schedules a departure and backs off after unreadable request receipts", async () => {
    const test = makeApp((config) => {
      delete config.cron;
    });
    mergeFastForward(test, "feature");
    const controller = new AbortController();
    const start = Date.UTC(2026, 10, 4, 3, 59, 55) / 1000;
    const clock = manualClock(start);
    const sleep = clock.sleep;
    const events = recordingEvents();
    const context = testContext(test, { clock, events });
    clock.sleep = async (seconds, signal) => {
      await sleep(seconds, signal);
      if (clock.time === start + 5) {
        writeFileSync(join(context.paths.requestsDir, "broken.json"), "!\n");
      }
      if (clock.time >= start + 130) {
        controller.abort();
      }
    };
    await departureLoop(context, controller.signal);
    expect(
      context.lines.filter((line) => line.includes("unexpected departure error")),
    ).toHaveLength(3);
    expect(events.list.filter(([type]) => type === "attempt")).toEqual([]);
    expect(gitSync(test.origin, "rev-parse", "main")).not.toBe(
      gitSync(test.repo, "rev-parse", "main"),
    );
  });

  it.each([
    ["at each scheduled delivery, one of which pushes", true, 3 * 3600],
    ["every 60 seconds without a schedule", false, 200],
  ])("wakes once for an unreadable receipt retried %s", async (_case, scheduled, seconds) => {
    const test = makeApp((config) => {
      delete config.deploy;
      if (!scheduled) {
        delete config.cron;
      }
    });
    const head = mergeFastForward(test, "feature");
    const controller = new AbortController();
    const start = Date.UTC(2026, 10, 4, 3, 50) / 1000;
    const clock = manualClock(start);
    const context = testContext(test, { clock, events: "log", exec: fakeExec(hostGate()) });
    const broken = join(context.paths.requestsDir, "broken.json");
    mkdirSync(context.paths.requestsDir, { recursive: true });
    writeFileSync(broken, "!\n");
    const wakes = () => pendingMessages(context.paths).filter(({ fyi }) => !fyi).length;
    const seen: number[] = [];
    const sleep = clock.sleep;
    clock.sleep = async (duration, signal) => {
      await sleep(duration, signal);
      const phase = Math.floor((clock.time - start) / seconds);
      if (phase > seen.length) {
        seen.push(wakes());
        // Readable for the second phase, then broken again.
        if (seen.length === 1) {
          rmSync(broken);
        } else if (seen.length === 2) {
          writeFileSync(broken, "!\n");
        } else {
          controller.abort();
        }
      }
    };
    await departureLoop(context, controller.signal);
    expect(seen).toEqual([1, 1, 2]);
    // Repeats are logged and queue no message.
    expect(pendingMessages(context.paths).filter(({ fyi }) => fyi)).toEqual([]);
    expect(
      context.lines.filter((line) => line.includes('"type":"blocked-departure"')).length,
    ).toBeGreaterThan(3);
    expect(gitSync(test.origin, "rev-parse", "main") === head).toBe(scheduled);
  });

  it("resumes existing CI and reconciles a hosted deployment while paused without a schedule", async () => {
    const test = makeApp((config) => {
      delete config.cron;
    });
    const paused = await runAt(
      test.root,
      "delivery",
      "pause",
      test.app.id,
      "--reason",
      "initial hold",
    );
    expect(paused.code).toBe(0);
    const sha = gitSync(test.repo, "rev-parse", "main");
    const events = recordingEvents();
    const controller = new AbortController();
    const context = testContext(test, {
      clock: manualClock(Math.floor(Date.now() / 1000)),
      events,
      exec: fakeExec((spec) => {
        const endpoint = spec.args.at(-1) ?? "";
        return endpoint.includes("/actions/runs?")
          ? ok(JSON.stringify({ total_count: 0, workflow_runs: [] }))
          : githubDeployment(spec, test.config.git.github, sha);
      }),
    });
    mkdirSync(context.paths.ciDir, { recursive: true });
    writeLines(ciStatusFile(context.paths, sha), "running");
    writeLines(context.paths.lastPushSha, sha);
    writeLines(context.paths.deployPending, JSON.stringify({ attempt: "prior", schema: 2, sha }));
    const running = runRunner({ cliPath: cliFile(test), signal: controller.signal }, () => context);
    try {
      await until(() => readTrimmed(context.paths.lastDeploySha) === sha);
      expect(readTrimmed(ciStatusFile(context.paths, sha))).toBe("success");
      expect(events.list).toContainEqual(["deploy_success", sha, expect.any(String)]);
      expect(events.list.filter(([type]) => type === "attempt")).toEqual([]);
    } finally {
      controller.abort();
      await running;
    }
  });
});

describe("requests stopped by shutdown", () => {
  it("leaves the receipt started for recovery to mark interrupted", async () => {
    const test = makeApp((config) => {
      delete config.deploy;
    });
    const head = mergeFastForward(test, "feature");
    const clock = manualClock(Date.UTC(2026, 10, 4, 3, 15, 0) / 1000);
    const controller = new AbortController();
    const context = testContext(test, {
      clock,
      exec: fakeExec(
        hostGate(() => {
          // The runner's shutdown reaches the gate step's process group.
          controller.abort();
          return { signal: "SIGTERM", status: null, stderr: "", stdout: "" };
        }),
      ),
    });
    const store = requestStore(context);
    await captureRequest(store, "r1");
    await runRunner({ cliPath: cliFile(test), signal: controller.signal }, () => context);
    const request = join(context.paths.requestsDir, `${receiptStem("r1")}.json`);
    expect(JSON.parse(readFileSync(request, "utf8")), context.lines.join("\n")).toEqual({
      head,
      key: "r1",
      state: "started",
    });
    await recoverRequests(store);
    expect(JSON.parse(readFileSync(request, "utf8"))).toEqual({
      head,
      key: "r1",
      state: "interrupted",
    });
  });

  it("finishes the request when a gate step is stopped while the runner keeps running", async () => {
    const test = makeApp((config) => {
      delete config.deploy;
    });
    const head = mergeFastForward(test, "feature");
    const clock = manualClock(Date.UTC(2026, 10, 4, 3, 15, 0) / 1000);
    const controller = new AbortController();
    const context = testContext(test, {
      clock,
      // A signal sent to the gate step from outside the runner.
      exec: fakeExec(hostGate(() => ({ signal: "SIGTERM", status: null, stderr: "", stdout: "" }))),
    });
    const store = requestStore(context);
    await captureRequest(store, "r1");
    const request = join(context.paths.requestsDir, `${receiptStem("r1")}.json`);
    const running = runRunner({ cliPath: cliFile(test), signal: controller.signal }, () => context);
    await until(() => readFileSync(request, "utf8").includes('"finished"'));
    controller.abort();
    await running;
    expect(JSON.parse(readFileSync(request, "utf8")), context.lines.join("\n")).toEqual({
      completion: expect.any(String),
      delivery_exit: 1,
      head,
      key: "r1",
      state: "finished",
    });
    expect(context.lines.join("\n")).toContain(
      "bus: delivery stopped by a signal from outside the runner (",
    );
  });
});

describe("scheduledStep", () => {
  it("departs within the slot's first minute and never replays a missed slot", () => {
    const next = 1_000_000;
    expect(scheduledStep(next - 1, next)).toBe("early");
    expect(scheduledStep(next, next)).toBe("due");
    expect(scheduledStep(next + 59, next)).toBe("due");
    expect(scheduledStep(next + 60, next)).toBe("missed");
    expect(scheduledStep(next + 3600, next)).toBe("missed");
  });
});
