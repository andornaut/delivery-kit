import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_INVALID, EXIT_REFUSED, EXIT_USAGE } from "../lib/cli.ts";
import { holdLock } from "../lib/lock.ts";
import { busPaths } from "../state/paths.ts";
import { APP, makeApp } from "../testing/app.ts";
import { parseCommandArgs } from "./app.ts";
import { runArguments, startNotify } from "./supervise.ts";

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
  ["runner", "unit", "--app", APP],
  ["runner", "start", "--app", APP],
  ["runner", "stop", "--app", APP],
  ["run", "--app", APP],
  ["start", "--app", APP],
  ["run", APP],
  ["start", APP],
  ["stop", APP],
])("rejects the removed or malformed form %j", async (...argv) => {
  const test = makeApp();
  const result = await cli({}, test.root, ...argv);
  expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
});

describe("run refusal", () => {
  it("exits with the distinct refusal status while another runner holds the lock", async () => {
    const test = makeApp();
    const state = join(test.root, ".delivery-kit");
    mkdirSync(state, { recursive: true });
    const holder = holdLock(busPaths(state).runnerLock);
    try {
      const result = await cli({}, test.root, "run");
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

  it("start exits with the same refusal status while a runner holds the lock", async () => {
    const test = makeApp();
    const state = join(test.root, ".delivery-kit");
    mkdirSync(state, { recursive: true });
    const holder = holdLock(busPaths(state).runnerLock);
    try {
      let err = "";
      const code = await main(
        {
          cwd: "/nonexistent",
          entry: process.execPath,
          env: {},
          err: (text) => (err += text),
          out: () => undefined,
        },
        ["--root", test.root, "start"],
      );
      expect({ code, err }).toEqual({
        code: EXIT_REFUSED,
        err: "delivery-kit: start: the root runner is already running; nothing started\n",
      });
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
    let err = "";
    const code = await main(
      {
        cwd: "/nonexistent",
        entry: process.execPath,
        env: {},
        err: (text) => (err += text),
        out: () => undefined,
      },
      ["--root", test.root, "start"],
    );
    expect({ code, err }).toEqual({
      code: EXIT_INVALID,
      err:
        `delivery-kit: ${test.root} lists no delivery apps: no listed app checkout holds ` +
        "delivery-kit.json\ndelivery-kit: start: the root check reported problems; nothing started\n",
    });
    expect(existsSync(busPaths(join(test.root, ".delivery-kit")).runnerOut)).toBe(false);
  });
});

describe("startNotify", () => {
  it("reuses the last runner.json addresses unless --notify replaces them", () => {
    const paths = busPaths(mkdtempSync(join(tmpdir(), "start-notify-")));
    expect(startNotify(paths, {})).toEqual([]);
    writeFileSync(
      paths.runnerJson,
      JSON.stringify({ notify: ["games-workspace", "ada/tech", "Not An Address"], token: "t" }),
    );
    expect(startNotify(paths, {})).toEqual(["games-workspace", "ada/tech"]);
    expect(startNotify(paths, { notify: ["kits"] })).toEqual(["kits"]);
    writeFileSync(paths.runnerJson, "{");
    expect(startNotify(paths, {})).toEqual([]);
  });
});

describe("stop --timeout", () => {
  it("takes 1 to 9999999 whole seconds", () => {
    for (const value of ["1", "9999999"]) {
      expect(parseCommandArgs("stop", [`--timeout=${value}`]).values.timeout).toBe(value);
    }
    for (const value of ["0", "10000000", "01", "1.5", "-1", "", "ten"]) {
      expect(() => parseCommandArgs("stop", [`--timeout=${value}`]), value).toThrow(
        "--timeout must be a positive whole number of seconds",
      );
    }
  });
});

describe("runArguments", () => {
  it("passes the absolute root and the --notify values to the detached runner", () => {
    expect(runArguments("/ck", [])).toEqual(["run", "--root", "/ck"]);
    expect(runArguments("/ck", ["games-workspace", "a/b"])).toEqual([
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
