import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { EXIT_INVALID, EXIT_REFUSED } from "../lib/cli.ts";
import { holdLock } from "../lib/lock.ts";
import { busPaths, ciStatusFile } from "../state/paths.ts";
import { invokeWith, runAt } from "../testing/cli.ts";
import { makeProject } from "../testing/project.ts";
import { parseCommandArgs } from "./project.ts";
import { durationSeconds } from "./spec.ts";
import { runArguments, stopFailureText } from "./supervise.ts";

describe("run refusal", () => {
  it("exits with the distinct refusal status while another runner holds the lock", async () => {
    const test = makeProject();
    const state = join(test.root, ".delivery-kit");
    mkdirSync(state, { recursive: true });
    const holder = holdLock(busPaths(state).runnerLock);
    try {
      const reason = "a runner is already active for this Coordination Kit root";
      expect(await runAt(test.root, "runner", "run")).toEqual({
        code: EXIT_REFUSED,
        err: `{"error":"runner-active","reason":"${reason}"}\n`,
        out: "",
      });
      expect(await runAt(test.root, "runner", "run", "--format=text")).toEqual({
        code: EXIT_REFUSED,
        err: `delivery-kit: ${reason} (runner-active)\n`,
        out: "",
      });
      expect(EXIT_REFUSED).not.toBe(EXIT_INVALID);
    } finally {
      holder.release();
    }
  });
});

describe("start checks", () => {
  it("prints every check problem on stderr in both formats and starts nothing", async () => {
    const test = makeProject();
    const config = join(test.repo, "delivery-kit.json");
    writeFileSync(config, '{"schema": 2, "gate": []}\n');
    for (const format of ["json", "text"]) {
      expect(
        // eslint-disable-next-line no-await-in-loop
        await invokeWith(
          { entry: process.execPath },
          ...["--root", test.root, "--format", format, "runner", "start"],
        ),
        format,
      ).toEqual({
        code: EXIT_INVALID,
        err:
          `error: ${config}/schema: must be 1 (config-invalid)\n` +
          `error: ${config}/gate: must not be empty (config-invalid)\n`,
        out: "",
      });
    }
    expect(existsSync(busPaths(join(test.root, ".delivery-kit")).runnerOut)).toBe(false);
  });
});

describe("runner stop --timeout", () => {
  it("takes a DURATION of 1 to 9999999 seconds, minutes or hours", () => {
    expect(["1s", "15m", "2h", "9999999s"].map(durationSeconds)).toEqual([1, 900, 7200, 9999999]);
    for (const value of ["15m", "9999999h"]) {
      expect(parseCommandArgs("runner stop", [`--timeout=${value}`]).values.timeout).toBe(value);
    }
    for (const value of ["15", "0s", "10000000s", "01m", "1.5h", "-1s", "", "1d", "ten"]) {
      expect(() => parseCommandArgs("runner stop", [`--timeout=${value}`]), value).toThrow(
        "--timeout must be a positive whole number followed by s, m or h, such as 15m",
      );
    }
  });
});

describe("runner stop failure", () => {
  it("names the cause of each failure and nothing for a stop that succeeded", () => {
    const outcome = { failure: null, pid: 42 } as const;
    expect(stopFailureText(outcome, 900, [])).toBeUndefined();
    expect(
      stopFailureText({ ...outcome, failure: "not-idle" }, 900, ["a: ci_watch:abc", "b: x"]),
    ).toBe("not idle within 900 s (a: ci_watch:abc, b: x); the runner was left running");
    const long = stopFailureText({ ...outcome, failure: "not-idle" }, 60, ["a".repeat(400)]);
    expect(long).toBe(
      `not idle within 60 s (${"a".repeat(300)} [truncated]); the runner was left running`,
    );
    expect(stopFailureText({ ...outcome, failure: "identity" }, 900, [])).toBe(
      "PID 42 does not hold the runner identity; nothing was signalled",
    );
    expect(stopFailureText({ ...outcome, failure: "identity", pid: null }, 900, [])).toBe(
      "runner.json records no PID; nothing was signalled",
    );
    expect(stopFailureText({ ...outcome, failure: "lock" }, 900, [])).toBe(
      "PID 42 got SIGTERM but did not release the runner lock within 150 s",
    );
  });

  it("prints problems once: in the JSON result, or as text on stderr with nothing done", async () => {
    const test = makeProject();
    const file = busPaths(test.project.busDir).deployPending;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{}\n");
    const message = "the pending deployment receipt is invalid";
    const reason = "(expected a supported deployment receipt)";
    const json = await runAt(test.root, "runner", "stop");
    expect(json).toMatchObject({ code: EXIT_INVALID, err: "" });
    expect(JSON.parse(json.out)).toMatchObject({
      problems: [{ code: "deploy-receipt-invalid", message: `${message} ${reason}`, path: file }],
      stopped: false,
    });
    expect(await runAt(test.root, "runner", "stop", "--format=text")).toEqual({
      code: EXIT_INVALID,
      err: `error: ${file}: ${message} ${reason} (deploy-receipt-invalid)\n`,
      out: "",
    });
  });

  it("names the idle blockers of each project after a timeout and leaves the runner running", async () => {
    const test = makeProject();
    const state = join(test.root, ".delivery-kit");
    const other = busPaths(join(state, "projects", "chibis-way-home", "bus"));
    const sha = "a".repeat(40);
    writeFileSync(busPaths(test.project.busDir).activeDelivery, "1\n");
    mkdirSync(other.ciDir, { recursive: true });
    writeFileSync(ciStatusFile(other, sha), "running\n");
    const holder = holdLock(busPaths(state).runnerLock);
    try {
      const stopped = await runAt(test.root, "runner", "stop", "--timeout", "1s");
      expect(stopped).toMatchObject({
        code: EXIT_INVALID,
        err:
          "delivery-kit: runner stop: not idle within 1 s (archies-dog-walks: active_delivery, " +
          `chibis-way-home: ci_watch:${sha}); the runner was left running\n`,
      });
      expect(JSON.parse(stopped.out)).toMatchObject({ method: "none", stopped: false });
    } finally {
      holder.release();
    }
  });

  it("keeps a cause no result holds on stderr in both formats", async () => {
    const test = makeProject();
    const state = join(test.root, ".delivery-kit");
    mkdirSync(state, { recursive: true });
    const holder = holdLock(busPaths(state).runnerLock);
    const err = "delivery-kit: runner stop: runner.json records no PID; nothing was signalled\n";
    try {
      const json = await runAt(test.root, "runner", "stop");
      expect(json).toMatchObject({ code: EXIT_INVALID, err });
      expect(JSON.parse(json.out)).toMatchObject({ problems: [], stopped: false });
      expect(await runAt(test.root, "runner", "stop", "--format=text")).toEqual({
        code: EXIT_INVALID,
        err,
        out: "",
      });
    } finally {
      holder.release();
    }
  });
});

describe("runArguments", () => {
  it("passes the absolute root and the --notify values to the detached runner", () => {
    expect(runArguments("/ck", [])).toEqual(["runner", "run", "--root", "/ck"]);
    expect(runArguments("/ck", ["games-workspace", "a/b"])).toEqual([
      "runner",
      "run",
      "--root",
      "/ck",
      "--notify",
      "games-workspace",
      "--notify",
      "a/b",
    ]);
  });
});
