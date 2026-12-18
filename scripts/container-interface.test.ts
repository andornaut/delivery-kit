import { describe, expect, it } from "vitest";

import { workerArguments } from "./run.ts";

describe("test workers", () => {
  it("caps workers by default, honours smaller counts and rejects larger or percentage counts", () => {
    expect(workerArguments([])).toEqual(["--maxWorkers=4"]);
    expect(workerArguments(["--maxWorkers", "2"])).toEqual(["--maxWorkers", "2"]);
    for (const args of [
      ["--maxWorkers=5"],
      ["--maxWorkers=50%"],
      ["--maxWorkers"],
      ["--minWorkers", "0"],
    ]) {
      expect(() => workerArguments(args)).toThrow(/one to four/);
    }
  });
});
