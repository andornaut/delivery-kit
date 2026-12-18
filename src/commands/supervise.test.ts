import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { EXIT_INVALID, EXIT_REFUSED } from "../lib/cli.ts";
import { holdLock } from "../lib/lock.ts";
import { busPaths } from "../state/paths.ts";
import { makeApp } from "../testing/app.ts";
import { invokeWith, runAt } from "../testing/cli.ts";
import { parseCommandArgs } from "./app.ts";
import { runArguments } from "./supervise.ts";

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
        err: "delivery-kit: a runner is already active for this Coordination Kit root\n",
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
        `delivery-kit: ${test.root} lists no delivery apps: no listed app checkout holds ` +
        "delivery-kit.json\ndelivery-kit: runner start: the root check reported problems; nothing started\n",
      out: "",
    });
    expect(existsSync(busPaths(join(test.root, ".delivery-kit")).runnerOut)).toBe(false);
  });
});

describe("stop --timeout", () => {
  it("takes 1 to 9999999 whole seconds", () => {
    for (const value of ["1", "9999999"]) {
      expect(parseCommandArgs("runner stop", [`--timeout=${value}`]).values.timeout).toBe(value);
    }
    for (const value of ["0", "10000000", "01", "1.5", "-1", "", "ten"]) {
      expect(() => parseCommandArgs("runner stop", [`--timeout=${value}`]), value).toThrow(
        "--timeout must be a positive whole number of seconds",
      );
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
