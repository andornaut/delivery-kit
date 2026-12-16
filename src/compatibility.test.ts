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
  it("accepts plain Coordination Kit releases from 7.8 through 17.x", () => {
    for (const [version, supported] of [
      ["2.0.0", false],
      ["2.0.1", false],
      ["3.0.0", false],
      ["3.0.0-rc.1", false],
      ["4.0.2", false],
      ["4.99.0", false],
      ["5.0.0-rc.1", false],
      ["5.0.0", false],
      ["5.99.0", false],
      ["6.0.0-rc.1", false],
      ["6.0.0", false],
      ["6.99.0", false],
      ["7.0.0-rc.1", false],
      ["7.0.0", false],
      ["7.7.9", false],
      ["7.8.0", true],
      ["7.99.0", true],
      ["8.0.0-rc.1", false],
      ["8.0.0", true],
      ["9.0.0", true],
      ["9.0.0-rc.1", false],
      ["10.0.0-rc.1", false],
      ["10.0.0", true],
      ["10.99.0", true],
      ["11.0.0-rc.1", false],
      ["11.0.0", true],
      ["11.99.0", true],
      ["12.0.0", true],
      ["13.0.0", true],
      ["13.7.0", true],
      ["14.0.0-rc.1", false],
      ["14.0.0", true],
      ["15.0.0", true],
      ["16.0.0", true],
      ["17.0.0", true],
      ["18.0.0", false],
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
