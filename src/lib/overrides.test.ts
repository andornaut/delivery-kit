import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { testClock } from "./overrides.ts";

describe("DELIVERY_KIT_TEST_CLOCK", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads epoch, offsets and scaled wall time, and shortens sleeps by the speed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clock-"));
    const file = join(dir, "clock.json");
    writeFileSync(file, JSON.stringify({ epoch: 1_000_000, realStartMs: Date.now(), speed: 600 }));
    const clock = testClock({ DELIVERY_KIT_TEST_CLOCK: file });
    expect(clock?.now()).toBe(1_000_000);
    appendFileSync(join(dir, "clock-offsets"), "3600\n");
    expect(clock?.now()).toBe(1_003_600);
    let finished = false;
    const sleeping = clock?.sleep(60).then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(99);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(finished).toBe(true);
    await sleeping;
    expect(clock?.now()).toBe(1_003_660);
  });

  it("caps each real wait at maxRealSleep and ends a sleep when the offsets step past it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clock-"));
    const file = join(dir, "clock.json");
    writeFileSync(
      file,
      JSON.stringify({ epoch: 1_000_000, maxRealSleep: 0.05, realStartMs: Date.now(), speed: 1 }),
    );
    const clock = testClock({ DELIVERY_KIT_TEST_CLOCK: file });
    let finished = false;
    const sleeping = clock?.sleep(60).then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(51);
    expect(finished).toBe(false);
    appendFileSync(join(dir, "clock-offsets"), "60\n");
    await vi.advanceTimersByTimeAsync(49);
    expect(finished).toBe(true);
    await sleeping;
    expect(clock?.now()).toBe(1_000_060);
  });
});
