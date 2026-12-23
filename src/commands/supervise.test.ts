import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { EXIT_INVALID, EXIT_REFUSED } from "../lib/cli.ts";
import { holdLock } from "../lib/lock.ts";
import { busPaths } from "../state/paths.ts";
import { makeApp } from "../testing/app.ts";
import { invokeWith, runAt } from "../testing/cli.ts";
import { parseCommandArgs } from "./app.ts";
import { durationSeconds } from "./spec.ts";
import { runArguments, stopFailureText } from "./supervise.ts";

describe("run refusal", () => {
  it("exits with the distinct refusal status while another runner holds the lock", async () => {
    const test = makeApp();
    const state = join(test.root, ".delivery-kit");
    mkdirSync(state, { recursive: true });
    const holder = holdLock(busPaths(state).runnerLock);
    try {
      const result = await runAt(test.root, "runner", "run");
      expect(result).toEqual({
        code: EXIT_REFUSED,
        err: '{"error":"runner-active","reason":"a runner is already active for this Coordination Kit root"}\n',
        out: "",
      });
      expect(EXIT_REFUSED).not.toBe(EXIT_INVALID);
    } finally {
      holder.release();
    }
  });
});

describe("start checks", () => {
  it("refuses with the root check's problems and starts nothing", async () => {
    const test = makeApp();
    rmSync(join(test.repo, "delivery-kit.json"));
    rmSync(join(test.base, "chibis-way-home", "delivery-kit.json"));
    expect(
      await invokeWith({ entry: process.execPath }, "--root", test.root, "runner", "start"),
    ).toEqual({
      code: EXIT_INVALID,
      err:
        `delivery-kit: ${test.root}: lists no delivery apps: no listed app checkout holds ` +
        "delivery-kit.json\ndelivery-kit: runner start: the root check reported problems; nothing started\n",
      out: "",
    });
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
    const outcome = { failure: null, pid: 42, problems: [] } as const;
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
    expect(stopFailureText({ ...outcome, failure: "locks" }, 900, [])).toBe(
      "PID 42 got SIGTERM but did not release the runner locks within 150 s",
    );
    const problems = [{ code: "deploy-receipt-invalid", message: "is invalid", path: "/p" }];
    expect(stopFailureText({ failure: "receipts", pid: null, problems }, 900, [])).toBe(
      "cannot verify deployment receipts; /p: is invalid",
    );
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
