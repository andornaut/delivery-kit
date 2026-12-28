import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readTrimmed, writeLines } from "../lib/files.ts";
import { pendingMessages } from "../state/outbox.ts";
import { ciStatusFile } from "../state/paths.ts";
import { runAt } from "../testing/cli.ts";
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
  type TestProject,
} from "../testing/project.ts";
import { until } from "../testing/wait.ts";
import { deliveryLoop, scheduledStep } from "./delivery/loop.ts";
import { captureRequest, recoverRequests, requestStore } from "./delivery/requests.ts";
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

function cliFile(test: TestProject): string {
  const path = join(test.base, "cli.js");
  writeFileSync(path, "loaded build");
  return path;
}

describe("runRunner", () => {
  it("refuses a second runner and leaves the holder's token intact", async () => {
    const test = makeProject();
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
      const test = makeProject((config) => {
        delete config.deploy;
        if (!scheduled) {
          delete config.cron;
        }
      });
      const head = mergeFastForward(test, "feature");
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
      await captureRequest(requestStore(context));
      const running = runRunner(
        { cliPath: cliFile(test), signal: controller.signal },
        () => context,
      );
      const request = join(context.paths.requestsDir, `${head}.json`);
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
      expect(readFileSync(context.paths.activeDelivery, "utf8")).toBe("");
      expect(events.opens).toBe(1);
      const mode = scheduled ? "next delivery 2026-11-03 23:00 EST" : "one-off deliveries only";
      expect(context.lines.filter((line) => line.startsWith("info started"))).toEqual([
        `info started: ${mode}, deployment none, failures go to ${test.project.id}`,
      ]);
      expect(context.lines.at(-1)).toBe("info stopped");
      // A project without deploy keeps the reason until CI passes for the pushed SHA.
      expect(readTrimmed(join(context.paths.deployDir, `${started[0] ?? ""}.skipped`))).toBe(
        "delivery-kit.json has no deploy",
      );
    },
  );
});

describe("one-off delivery", () => {
  it("holds an explicit request while paused and delivers it after resume", async () => {
    const test = makeProject((config) => {
      delete config.cron;
      delete config.deploy;
    });
    const head = mergeFastForward(test, "feature");
    const controller = new AbortController();
    const clock = manualClock(Date.UTC(2026, 10, 4, 3, 59, 55) / 1000);
    const context = testContext(test, { clock, exec: fakeExec(hostGate()) });
    expect(
      (await runAt(test.workspace, "delivery", "pause", test.project.id, "--reason", "hold")).code,
    ).toBe(0);
    const captured = await runAt(test.workspace, "delivery", "ship", test.project.id);
    expect(JSON.parse(captured.out)).toMatchObject({ head, state: "pending" });
    const request = join(context.paths.requestsDir, `${head}.json`);
    const running = runRunner({ cliPath: cliFile(test), signal: controller.signal }, () => context);
    try {
      await until(() => context.lines.some((line) => line.includes("one-off deliveries only")));
      expect(readTrimmed(request)).toContain('"pending"');
      expect(gitSync(test.origin, "rev-parse", "main")).not.toBe(head);
      expect((await runAt(test.workspace, "delivery", "resume", test.project.id)).code).toBe(0);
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

  it("never schedules a delivery and backs off after unreadable request receipts", async () => {
    const test = makeProject((config) => {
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
    await deliveryLoop(context, controller.signal);
    expect(events.list.filter(([type]) => type === "delivery_error")).toHaveLength(3);
    expect(events.list.filter(([type]) => type === "attempt_captured")).toEqual([]);
    expect(gitSync(test.origin, "rev-parse", "main")).not.toBe(
      gitSync(test.repo, "rev-parse", "main"),
    );
  });

  it.each([
    ["at each scheduled delivery, one of which pushes", true, 3 * 3600],
    ["every 60 seconds without a schedule", false, 200],
  ])("wakes once for an unreadable receipt retried %s", async (_case, scheduled, seconds) => {
    const test = makeProject((config) => {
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
    await deliveryLoop(context, controller.signal);
    expect(seen).toEqual([1, 1, 2]);
    // Repeats are logged and queue no message.
    expect(pendingMessages(context.paths).filter(({ fyi }) => fyi)).toEqual([]);
    const next = scheduled ? "the next delivery tries again" : "next try in 60 s";
    const errors = context.lines.filter((line) => line.endsWith(`; ${next} (delivery_error)`));
    expect(errors.length).toBeGreaterThan(3);
    // One warning for each of the two runs, and the end of the first.
    expect(errors.filter((line) => line.startsWith("warning "))).toHaveLength(2);
    expect(context.lines).toContainEqual(
      expect.stringMatching(/^info handling delivery requests works again after \d+ failures?$/u),
    );
    expect(gitSync(test.origin, "rev-parse", "main") === head).toBe(scheduled);
  });

  it("resumes existing CI and reconciles a hosted deployment while paused without a schedule", async () => {
    const test = makeProject((config) => {
      delete config.cron;
    });
    const paused = await runAt(
      test.workspace,
      "delivery",
      "pause",
      test.project.id,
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
      expect(events.list.filter(([type]) => type === "attempt_captured")).toEqual([]);
    } finally {
      controller.abort();
      await running;
    }
  });
});

describe("requests stopped by shutdown", () => {
  it("leaves the receipt started for recovery to mark interrupted", async () => {
    const test = makeProject((config) => {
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
    await captureRequest(store);
    await runRunner({ cliPath: cliFile(test), signal: controller.signal }, () => context);
    const request = join(context.paths.requestsDir, `${head}.json`);
    expect(JSON.parse(readFileSync(request, "utf8")), context.lines.join("\n")).toEqual({
      head,
      state: "started",
    });
    await recoverRequests(store);
    expect(JSON.parse(readFileSync(request, "utf8"))).toEqual({
      head,
      state: "interrupted",
    });
  });

  it("finishes the request when a gate step is stopped while the runner keeps running", async () => {
    const test = makeProject((config) => {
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
    await captureRequest(store);
    const request = join(context.paths.requestsDir, `${head}.json`);
    const running = runRunner({ cliPath: cliFile(test), signal: controller.signal }, () => context);
    await until(() => readFileSync(request, "utf8").includes('"finished"'));
    controller.abort();
    await running;
    expect(JSON.parse(readFileSync(request, "utf8")), context.lines.join("\n")).toEqual({
      delivery_exit: 1,
      head,
      state: "finished",
    });
    expect(context.lines.join("\n")).toContain(
      "warning delivery stopped by a signal from outside the runner: ",
    );
  });
});

describe("scheduledStep", () => {
  it("delivers within the slot's first minute and never replays a missed slot", () => {
    const next = 1_000_000;
    expect(scheduledStep(next - 1, next)).toBe("early");
    expect(scheduledStep(next, next)).toBe("due");
    expect(scheduledStep(next + 59, next)).toBe("due");
    expect(scheduledStep(next + 60, next)).toBe("missed");
    expect(scheduledStep(next + 3600, next)).toBe("missed");
  });
});
