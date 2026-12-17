import { describe, expect, it } from "vitest";

import { type Cron, parseCron } from "./cron.ts";
import { latestScheduledSlot, untilMinuteAfter, untilNext } from "./time.ts";

// The scheduler takes the time zone as an argument, so these cases fix it regardless of the host.
const TZ = "America/Toronto";
// 2026-11-04 03:00:00 UTC is 22:00:00 EST on 2026-11-03.
const TEN_PM = Date.UTC(2026, 10, 4, 3, 0, 0) / 1000;
const utc = (...parts: [number, number, number, number, number]) => Date.UTC(...parts) / 1000;
const cron = parseCron;

/** Every slot the scheduler starts in (after, end], following untilNext from slot to slot. */
function minuteSlots(timezone: string, schedule: Cron, after: number, end: number): number[] {
  const slots: number[] = [];
  for (let at = after + untilNext(timezone, schedule, after); at <= end;) {
    slots.push(at);
    at += untilNext(timezone, schedule, at);
  }
  return slots;
}

describe("schedule arithmetic", () => {
  it("counts seconds to the next scheduled minute and wraps the hour", () => {
    expect(untilNext(TZ, cron("0 * * * *"), TEN_PM)).toBe(3600);
    expect(untilNext(TZ, cron("10 * * * *"), TEN_PM)).toBe(600);
    expect(untilNext(TZ, cron("10,40 * * * *"), TEN_PM + 15 * 60 + 30)).toBe(24 * 60 + 30);
    expect(untilNext(TZ, cron("10 * * * *"), TEN_PM + 15 * 60)).toBe(55 * 60);
  });

  it("finds the next slot on a later day, month or weekday in local time", () => {
    // 22:00 EST on Tuesday 2026-11-03: the next 09:30 is Wednesday's.
    expect(untilNext(TZ, cron("30 9 * * *"), TEN_PM)).toBe(11.5 * 3600);
    // The next Monday 09:00 is 2026-11-09.
    expect(TEN_PM + untilNext(TZ, cron("0 9 * * 1"), TEN_PM)).toBe(utc(2026, 10, 9, 14, 0));
    // The next 1 January 00:00 is 2027-01-01 05:00 UTC.
    expect(TEN_PM + untilNext(TZ, cron("0 0 1 1 *"), TEN_PM)).toBe(utc(2027, 0, 1, 5, 0));
    // The next 29 February is in 2028.
    expect(TEN_PM + untilNext(TZ, cron("0 12 29 2 *"), TEN_PM)).toBe(utc(2028, 1, 29, 17, 0));
  });

  it("finds the latest scheduled slot at or before now", () => {
    expect(latestScheduledSlot(TZ, cron("0 * * * *"), TEN_PM)).toBe(TEN_PM);
    expect(latestScheduledSlot(TZ, cron("10 * * * *"), TEN_PM + 5 * 60)).toBe(TEN_PM - 50 * 60);
    expect(latestScheduledSlot(TZ, cron("0,30 * * * *"), TEN_PM + 45 * 60)).toBe(TEN_PM + 30 * 60);
    // Tuesday 22:05 EST: the latest Monday 09:00 EST was 2026-11-02 14:00 UTC.
    expect(latestScheduledSlot(TZ, cron("0 9 * * 1"), TEN_PM + 300)).toBe(utc(2026, 10, 2, 14, 0));
  });

  it("selects whole-minute slots", () => {
    expect(minuteSlots(TZ, cron("0,1 * * * *"), TEN_PM - 1, TEN_PM + 90)).toEqual([
      TEN_PM,
      TEN_PM + 60,
    ]);
    expect(minuteSlots(TZ, cron("0 23 * * *"), TEN_PM, TEN_PM + 7200)).toEqual([TEN_PM + 3600]);
  });

  it("wakes at the minute after a reading, at once when that minute has begun", () => {
    expect(untilMinuteAfter(TEN_PM, TEN_PM)).toBe(60);
    expect(untilMinuteAfter(TEN_PM + 30, TEN_PM + 45)).toBe(15);
    expect(untilMinuteAfter(TEN_PM + 30, TEN_PM + 60)).toBe(0);
    expect(untilMinuteAfter(TEN_PM + 30, TEN_PM + 150)).toBe(0);
    // A clock stepped back waits no longer than one minute.
    expect(untilMinuteAfter(TEN_PM + 3600, TEN_PM)).toBe(60);
  });
});

describe("daylight saving changes", () => {
  // Clocks go from 02:00 EST to 03:00 EDT on 2027-03-14 (07:00 UTC).
  const springMidnight = utc(2027, 2, 14, 5, 0);
  // Clocks go from 02:00 EDT back to 01:00 EST on 2026-11-01 (06:00 UTC).
  const fallMidnight = utc(2026, 10, 1, 4, 0);

  it("skips a local time the spring change removes", () => {
    const daily = cron("30 2 * * *");
    // 02:30 EDT on 2027-03-15 is 06:30 UTC.
    expect(springMidnight + untilNext(TZ, daily, springMidnight)).toBe(utc(2027, 2, 15, 6, 30));
    expect(minuteSlots(TZ, daily, springMidnight, springMidnight + 6 * 3600)).toEqual([]);
    const hourly = minuteSlots(TZ, cron("30 * * * *"), springMidnight, springMidnight + 4 * 3600);
    // 00:30 EST, 01:30 EST, 03:30 EDT and 04:30 EDT.
    expect(hourly).toEqual([
      utc(2027, 2, 14, 5, 30),
      utc(2027, 2, 14, 6, 30),
      utc(2027, 2, 14, 7, 30),
      utc(2027, 2, 14, 8, 30),
    ]);
  });

  it("runs a minute of the repeated autumn hour once", () => {
    const daily = cron("30 1 * * *");
    const first = utc(2026, 10, 1, 5, 30); // 01:30 EDT
    const repeat = utc(2026, 10, 1, 6, 30); // 01:30 EST
    expect(fallMidnight + untilNext(TZ, daily, fallMidnight)).toBe(first);
    expect(minuteSlots(TZ, daily, first - 60, repeat)).toEqual([first]);
    expect(first + untilNext(TZ, daily, first)).toBe(utc(2026, 10, 2, 6, 30));
    expect(latestScheduledSlot(TZ, daily, repeat + 60)).toBe(first);
    expect(minuteSlots(TZ, daily, fallMidnight, fallMidnight + 4 * 3600)).toEqual([first]);
    // Every minute of 01:00 to 01:59 runs once: 60 slots, not 120.
    const everyMinute = minuteSlots(TZ, cron("* 1 * * *"), fallMidnight, fallMidnight + 4 * 3600);
    expect(everyMinute).toHaveLength(60);
    expect(everyMinute.at(-1)).toBe(utc(2026, 10, 1, 5, 59));
  });
});
