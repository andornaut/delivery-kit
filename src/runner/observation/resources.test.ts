import { mkdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { ExecResult } from "../../lib/exec.ts";
import { fakeExec, makeGame, testContext } from "../../testing/game.ts";
import { clockLine, sampleResources, uptimeLine } from "./resources.ts";

describe("resource report lines", () => {
  it("prints uptime(1)'s up time and load averages", () => {
    expect(uptimeLine(59 * 60, [0.5, 1, 1.256])).toBe("up 0:59,  load average: 0.50, 1.00, 1.26");
    expect(uptimeLine(86400 + 3600 + 5 * 60, [2, 1, 0])).toBe(
      "up 1 day, 1:05,  load average: 2.00, 1.00, 0.00",
    );
    expect(uptimeLine(3 * 86400, [0])).toBe("up 3 days, 0:00,  load average: 0.00");
  });

  it("prints the wall clock to the second in the schedule's time zone", () => {
    expect(clockLine("America/Toronto", Date.UTC(2026, 10, 4, 3, 20, 7) / 1000)).toBe(
      "2026-11-03 22:20:07 EST",
    );
  });
});

describe("sampleResources", () => {
  it.each<[string, () => ExecResult, string]>([
    [
      "a failed docker ps",
      () => ({ status: 1, stderr: "Cannot connect to the Docker daemon\nmore", stdout: "" }),
      "docker ps failed (Cannot connect to the Docker daemon)",
    ],
    [
      "a docker ps that could not start",
      () => {
        throw new Error("spawn docker ENOENT");
      },
      "docker ps failed (spawn docker ENOENT)",
    ],
  ])("logs the cause of %s and still records the sample", async (_name, result, cause) => {
    const stop = new AbortController();
    const context = testContext(makeGame(), {
      exec: fakeExec(() => {
        stop.abort();
        return result();
      }),
    });
    mkdirSync(context.paths.dir, { recursive: true });
    await sampleResources(context, stop.signal);
    expect(context.lines).toEqual([`bus: resource sample lists no gate containers: ${cause}`]);
    expect(readFileSync(context.paths.resourcesLog, "utf8")).toContain("load average");
  });
});
