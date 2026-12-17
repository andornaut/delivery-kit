import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_INVALID, EXIT_REFUSED, EXIT_USAGE } from "../lib/cli.ts";
import { holdLock } from "../lib/lock.ts";
import { busPaths } from "../state/paths.ts";
import { STOP_TIMEOUT_SECONDS } from "../supervision/lifecycle.ts";
import { GAME, makeGame } from "../testing/game.ts";
import { runArguments, stopTimeout } from "./supervise.ts";

async function cli(env: NodeJS.ProcessEnv, root: string, ...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(
    { cwd: "/nonexistent", env, err: (text) => (err += text), out: (text) => (out += text) },
    ["--root", root, ...argv],
  );
  return { code, err, out };
}

it.each([
  ["runner", "unit", "--app", GAME],
  ["runner", "start", "--app", GAME],
  ["runner", "stop", "--app", GAME],
  ["run", "--app", GAME],
  ["start", "--app", GAME],
  ["run"],
  ["stop", GAME, GAME],
])("rejects the removed or malformed form %j", async (...argv) => {
  const test = makeGame();
  const result = await cli({}, test.root, ...argv);
  expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
});

describe("run refusal", () => {
  it("exits with the distinct refusal status while another runner holds the lock", async () => {
    const test = makeGame();
    // The CLI keeps the bus in the checkout, not the fixture's own bus directory.
    const bus = busPaths(join(test.repo, ".delivery-kit", "bus"));
    mkdirSync(join(test.repo, ".delivery-kit", "bus"), { recursive: true });
    const holder = holdLock(bus.runnerLock);
    try {
      const result = await cli({}, test.root, "run", GAME);
      expect(result).toEqual({
        code: EXIT_REFUSED,
        err: "delivery-kit: a runner is already active\n",
        out: "",
      });
      expect(EXIT_REFUSED).not.toBe(EXIT_INVALID);
    } finally {
      holder.release();
    }
  });
});

describe("stopTimeout", () => {
  it("takes 1 to 9999999 whole seconds and defaults when omitted", () => {
    expect(stopTimeout(undefined)).toBe(STOP_TIMEOUT_SECONDS);
    expect(stopTimeout("1")).toBe(1);
    expect(stopTimeout("9999999")).toBe(9_999_999);
    for (const value of ["0", "10000000", "01", "1.5", "-1", "", "ten", true]) {
      expect(stopTimeout(value), String(value)).toBeUndefined();
    }
  });
});

describe("runArguments", () => {
  it("passes the absolute root and the --notify values to the detached runner", () => {
    expect(runArguments("/ck", GAME, [])).toEqual(["run", GAME, "--root", "/ck"]);
    expect(runArguments("/ck", GAME, ["games-workspace", "a/b"])).toEqual([
      "run",
      GAME,
      "--root",
      "/ck",
      "--notify",
      "games-workspace",
      "--notify",
      "a/b",
    ]);
  });
});
