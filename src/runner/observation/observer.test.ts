import { describe, expect, it } from "vitest";

import { makeProject, manualClock, recordingEvents, testContext } from "../../testing/project.ts";
import { observer } from "./observer.ts";

// 22:20 EST.
const TWENTY = Date.UTC(2026, 10, 4, 3, 20, 0) / 1000;

describe("observer", () => {
  it("refreshes once a minute and reports nothing at a scheduled minute", async () => {
    const clock = manualClock(TWENTY - 120);
    const events = recordingEvents();
    const test = makeProject((config) => {
      (config as Record<string, unknown>).cron = "20 * * * *";
    });
    const context = testContext(test, { clock, events });
    const controller = new AbortController();
    const passes: number[] = [];
    await observer(context, controller.signal, () => {
      passes.push(clock.time);
      if (clock.time >= TWENTY + 120) {
        controller.abort();
      }
    });
    expect(passes).toEqual([-120, -60, 0, 60, 120].map((offset) => TWENTY + offset));
    expect(events.list).toEqual([]);
  });
});
