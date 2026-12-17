import { describe, expect, it } from "vitest";

import { makeApp, manualClock, recordingEvents, testContext } from "../../testing/app.ts";
import { observer } from "./observer.ts";

// 22:20 EST.
const TWENTY = Date.UTC(2026, 10, 4, 3, 20, 0) / 1000;

describe("observer", () => {
  it("reports a departure slot that begins while a pass is still running", async () => {
    const fifty = TWENTY + 30 * 60;
    const clock = manualClock(TWENTY - 60);
    const events = recordingEvents();
    const test = makeApp((config) => {
      (config.schedule as Record<string, unknown>).cron = "20,50 * * * *";
    });
    const context = testContext(test, { clock, events });
    const controller = new AbortController();
    const emit = events.emit.bind(events);
    events.emit = (kind, key, message) => {
      emit(kind, key, message);
      if (key === String(TWENTY)) {
        // The :20 pass is still running when the clock reaches :50.
        clock.time = fifty;
      } else {
        controller.abort();
      }
    };
    await observer(context, controller.signal, () => undefined);
    expect(events.list.map(([type, key]) => [type, key])).toEqual([
      ["scheduled-delivery-status", String(TWENTY)],
      ["scheduled-delivery-status", String(fifty)],
    ]);
  });

  it("refreshes before each slot report and never replays a missed slot", async () => {
    // The resident starts after the :20 slot; only the next hour's :20 slot is reported.
    const clock = manualClock(TWENTY + 60);
    const order: string[] = [];
    const events = recordingEvents();
    const test = makeApp((config) => {
      (config.schedule as Record<string, unknown>).cron = "20 * * * *";
    });
    const context = testContext(test, { clock, events });
    const controller = new AbortController();
    const emit = events.emit.bind(events);
    events.emit = (kind, key, message) => {
      order.push(kind);
      emit(kind, key, message);
      controller.abort();
    };
    await observer(context, controller.signal, () => order.push("refresh"));
    expect(order.slice(-2)).toEqual(["refresh", "scheduled-delivery-status"]);
    expect(events.list).toEqual([
      [
        "scheduled-delivery-status",
        String(TWENTY + 3600),
        expect.stringContaining("scheduled delivery"),
      ],
    ]);
  });

  it("emits no slot report when scheduled ticks are off", async () => {
    const clock = manualClock(TWENTY - 60);
    const events = recordingEvents();
    const test = makeApp((config) => {
      (config.schedule as Record<string, unknown>).cron = "20 * * * *";
      (config.reports as Record<string, unknown>).scheduledTicks = false;
    });
    const context = testContext(test, { clock, events });
    const controller = new AbortController();
    let passes = 0;
    await observer(context, controller.signal, () => {
      passes += 1;
      if (clock.time > TWENTY + 120) {
        controller.abort();
      }
    });
    expect(passes).toBeGreaterThan(2);
    expect(events.list).toEqual([]);
  });
});
