import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { testClock } from "./overrides.ts";

describe("DELIVERY_KIT_TEST_CLOCK", () => {
  it("reads epoch, offsets and scaled wall time, and shortens sleeps by the speed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clock-"));
    const file = join(dir, "clock.json");
    writeFileSync(file, JSON.stringify({ epoch: 1_000_000, realStartMs: Date.now(), speed: 600 }));
    const clock = testClock({ DELIVERY_KIT_TEST_CLOCK: file });
    expect(clock).toBeDefined();
    const start = clock?.now() ?? 0;
    expect(start - 1_000_000).toBeLessThan(5);
    appendFileSync(join(dir, "clock-offsets"), "3600\n");
    expect((clock?.now() ?? 0) - start).toBeGreaterThanOrEqual(3600);
    const real = Date.now();
    await clock?.sleep(60);
    expect(Date.now() - real).toBeLessThan(1000);
  });

  it("caps each real wait at maxRealSleep and ends a sleep when the offsets step past it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clock-"));
    const file = join(dir, "clock.json");
    writeFileSync(
      file,
      JSON.stringify({ epoch: 1_000_000, maxRealSleep: 0.05, realStartMs: Date.now(), speed: 1 }),
    );
    const clock = testClock({ DELIVERY_KIT_TEST_CLOCK: file });
    const started = Date.now();
    setTimeout(() => appendFileSync(join(dir, "clock-offsets"), "60\n"), 100);
    await clock?.sleep(60);
    expect(Date.now() - started).toBeLessThan(1000);
    expect((clock?.now() ?? 0) - 1_000_000).toBeGreaterThanOrEqual(60);
  });
});
