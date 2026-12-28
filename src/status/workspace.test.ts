import { describe, expect, it } from "vitest";

import { controlReport } from "./status.ts";
import { nextDelivery } from "./workspace.ts";

const NOW = Date.UTC(2027, 0, 15, 8, 30, 30) / 1000;

function report(state: "enabled" | "paused" = "enabled") {
  const attestation = {
    identity: null,
    identityStatus: "current",
    lockToken: "t",
    running: true,
  } as const;
  const desired = { reason: "r", revision: 1, state, updatedAt: "x" };
  const control = { activities: {}, desired, observed: null, revision: 1, schema: 1 } as const;
  return {
    configStatus: "loaded",
    control: controlReport(attestation, control),
    headSkipped: null,
    status: "running",
  } as const;
}

describe("nextDelivery", () => {
  it("is the next scheduled minute after now in UTC", () => {
    // Minute-only schedules, so the result does not depend on the time zone of the machine.
    expect(nextDelivery(report(), "31 * * * *", NOW)).toBe("2027-01-15T08:31:00Z");
    expect(nextDelivery(report(), "30 * * * *", NOW)).toBe("2027-01-15T09:30:00Z");
  });

  it("is null when no scheduled delivery is due", () => {
    const cron = "31 * * * *";
    expect(nextDelivery(report(), undefined, NOW)).toBeNull();
    expect(nextDelivery({ ...report(), headSkipped: "pushed" }, cron, NOW)).toBeNull();
    expect(nextDelivery(report("paused"), cron, NOW)).toBeNull();
    expect(nextDelivery({ ...report(), status: "not running" }, cron, NOW)).toBeNull();
    expect(nextDelivery({ ...report(), configStatus: "changed" }, cron, NOW)).toBeNull();
  });
});
