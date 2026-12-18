import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readTrimmed } from "../lib/files.ts";
import { receiptStem } from "../state/request-receipts.ts";
import {
  fakeExec,
  hostGate,
  makeApp,
  manualClock,
  mergeFastForward,
  recordingEvents,
  type TestApp,
  testContext,
} from "../testing/app.ts";
import { scheduledStep } from "./departure/loop.ts";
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

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 2000 && !condition(); attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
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

  it("records the runner, serves a request and stops on abort", async () => {
    const test = makeApp((config) => {
      (config.deploy as Record<string, unknown>).mode = "none";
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
    const running = runRunner({ cliPath: cliFile(test), signal: controller.signal }, () => context);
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
    // Deployment mode none reports the pushed SHA as deployment disabled.
    expect(events.list.map(([type]) => type)).toContain("deploy_disabled");
    expect(context.lines.join("\n")).not.toMatch(/coordinator CLI|scheduled review|event ingest/u);
  });
});

describe("requests stopped by shutdown", () => {
  it("leaves the receipt started for recovery to mark interrupted", async () => {
    const test = makeApp((config) => {
      (config.deploy as Record<string, unknown>).mode = "none";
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
      (config.deploy as Record<string, unknown>).mode = "none";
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
