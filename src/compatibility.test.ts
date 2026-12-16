import { describe, expect, it } from "vitest";

import { coordinationKitReport, COORDINATOR_CLI_RANGE, satisfies } from "./compatibility.ts";

describe("satisfies", () => {
  it("applies every comparator to plain releases only", () => {
    const range = ">=1.0.0 <2.0.0";
    expect(["1.0.0", "1.0.10", "1.9.0"].every((version) => satisfies(range, version))).toBe(true);
    for (const version of ["0.9.9", "2.0.0", "1.2.0-rc.1", "1.2.0+build", "v1.2.0", "01.2.0"]) {
      expect(satisfies(range, version)).toBe(false);
    }
    expect(satisfies("=1.2.3", "1.2.3")).toBe(true);
    expect(satisfies(">1.2.3 <=1.2.4", "1.2.4")).toBe(true);
    expect(() => satisfies("^1.0.0", "1.0.0")).toThrow("unsupported range comparator: ^1.0.0");
  });
});

describe("ranges", () => {
  it("accepts plain Coordination Kit 18 releases", () => {
    for (const [version, supported] of [
      ["7.8.0", false],
      ["17.0.2", false],
      ["17.99.0", false],
      ["18.0.0-rc.1", false],
      ["18.0.0", true],
      ["18.1.2", true],
      ["18.99.0", true],
      ["19.0.0", false],
    ] as const) {
      expect(satisfies(COORDINATOR_CLI_RANGE, version), version).toBe(supported);
    }
  });
});

describe("coordinationKitReport", () => {
  it("reports an absent bundle and the supported range, read-only", () => {
    expect(coordinationKitReport()).toEqual({
      bundled: null,
      supported: COORDINATOR_CLI_RANGE,
    });
    // The unit configuration defines the embedded version as the build does.
  });
});
