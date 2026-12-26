import { describe, expect, it } from "vitest";

import { cronDay, parseCron, sharedWeekMinutes } from "./cron.ts";

const sorted = (values: ReadonlySet<number>) => [...values].sort((a, b) => a - b);
const range = (low: number, high: number, step = 1) =>
  Array.from({ length: Math.floor((high - low) / step) + 1 }, (_, index) => low + index * step);

describe("parseCron", () => {
  it.each([
    ["0 * * * *", "minutes", [0]],
    ["00 * * * *", "minutes", [0]],
    ["*/15 * * * *", "minutes", [0, 15, 30, 45]],
    ["10-20/5 * * * *", "minutes", [10, 15, 20]],
    ["1,5,3-4 * * * *", "minutes", [1, 3, 4, 5]],
    ["0 9-17 * * *", "hours", range(9, 17)],
    ["0 */6 * * *", "hours", [0, 6, 12, 18]],
    ["0 0 1,15 * *", "days", [1, 15]],
    ["0 0 * */3 *", "months", [1, 4, 7, 10]],
    ["0 0 * * 1-5", "weekdays", [1, 2, 3, 4, 5]],
    ["0 0 * * 7", "weekdays", [0]],
    ["0 0 * * 5-7", "weekdays", [0, 5, 6]],
    ["  0   12 * * *  ", "hours", [12]],
  ] as const)("reads %j %s as %j", (text, field, values) => {
    expect(sorted(parseCron(text)[field])).toEqual(values);
  });

  it.each([
    ["", "needs 5 fields"],
    ["0 * * *", "needs 5 fields"],
    ["0 * * * * *", "needs 5 fields"],
    ["@hourly", "needs 5 fields"],
    ["60 * * * *", "minute 60 is outside 0-59"],
    ["0 24 * * *", "hour 24 is outside 0-23"],
    ["0 0 0 * *", "day of month 0 is outside 1-31"],
    ["0 0 32 * *", "day of month 32 is outside 1-31"],
    ["0 0 * 0 *", "month 0 is outside 1-12"],
    ["0 0 * 13 *", "month 13 is outside 1-12"],
    ["0 0 * * 8", "day of week 8 is outside 0-7"],
    ["0 0 * JAN *", 'month "JAN" is not a number'],
    ["0 0 * * MON", 'day of week "MON" is not a number'],
    ["5/10 * * * *", "minute 5/10: a step needs * or a range"],
    ["*/0 * * * *", "minute step */0 must be at least 1"],
    ["20-10 * * * *", "minute range 20-10 runs backwards"],
    ["1,,2 * * * *", 'minute "" is not a number'],
    ["-1 * * * *", 'minute "-1" is not a number'],
    ["? * * * *", 'minute "?" is not a number'],
    ["0 0 30 2 *", "matches no calendar date"],
    ["0 0 31 4,6,9,11 *", "matches no calendar date"],
  ])("rejects %j: %s", (text, message) => {
    expect(() => parseCron(text)).toThrow(message);
  });

  it("accepts a date that only leap years have", () => {
    expect(sorted(parseCron("0 0 29 2 *").days)).toEqual([29]);
  });
});

describe("cronDay", () => {
  // Monday 15 June.
  const day = (text: string): boolean => cronDay(parseCron(text), 15, 6, 1);

  it("matches the month and both day fields", () => {
    expect(day("30 9 15 6 1")).toBe(true);
    expect(day("30 9 * 7 *")).toBe(false);
  });

  it("matches either day field when both are restricted", () => {
    expect(day("30 9 1 * 1")).toBe(true);
    expect(day("30 9 15 * 0")).toBe(true);
    expect(day("30 9 1 * 0")).toBe(false);
  });

  it("requires both day fields when either is *", () => {
    expect(day("30 9 * * 0")).toBe(false);
    expect(day("30 9 1 * *")).toBe(false);
    expect(day("30 9 */2 * *")).toBe(true);
  });

  it("treats a day field that starts with * as unrestricted, as Vixie cron does", () => {
    // Every day of month and Sunday: only Sundays, not every day.
    expect(day("30 9 */1 * 0")).toBe(false);
    expect(day("30 9 1 * */1")).toBe(false);
    // Odd days of month and Monday: Monday the 15th matches both.
    expect(day("30 9 */2 * 1")).toBe(true);
    expect(parseCron("0 0 */1 * 1").eitherDay).toBe(false);
  });
});

describe("sharedWeekMinutes", () => {
  const share = (...texts: string[]) =>
    sharedWeekMinutes(
      texts.map((text, index) => ({ cron: parseCron(text), id: `project-${index}` })),
    );

  it("reports nothing for distinct minutes", () => {
    expect(share("0 * * * *", "30 * * * *", "10 * * * *")).toEqual([]);
  });

  it("names the first shared minute of the week and how many the projects share", () => {
    expect(share("0 * * * *", "0 */2 * * *")).toEqual([
      { count: 84, ids: ["project-0", "project-1"], minute: "Sun 00:00" },
    ]);
    expect(share("0 9 * * 1-5", "0 9 * * 5")).toEqual([
      { count: 1, ids: ["project-0", "project-1"], minute: "Fri 09:00" },
    ]);
  });

  it("groups each set of projects that share minutes", () => {
    expect(share("0 * * * *", "0 3 * * *", "0 3 * * *")).toEqual([
      { count: 7, ids: ["project-0", "project-1", "project-2"], minute: "Sun 03:00" },
    ]);
  });

  it("needs a calendar date both schedules match", () => {
    expect(share("0 0 1 1 *", "0 0 2 1 *")).toEqual([]);
    expect(share("0 0 * 1 *", "0 0 * 2 *")).toEqual([]);
    expect(share("0 0 13 * *", "0 0 * * 5")).toEqual([
      { count: 1, ids: ["project-0", "project-1"], minute: "Fri 00:00" },
    ]);
  });

  it("finds the shared days a walk of the 400-year Gregorian cycle finds", () => {
    // Every schedule runs at 00:00 only, so the projects matching a date share that minute.
    const texts = ["0 0 29 2 *", "0 0 * 2 3", "0 0 31 * 1", "0 0 13 * 5", "0 0 1 * 0,6"];
    const crons = texts.map((text) => parseCron(text));
    const weekdays = new Map<string, Set<number>>();
    for (let time = Date.UTC(2000, 0, 1); time < Date.UTC(2400, 0, 1); time += 86_400_000) {
      const date = new Date(time);
      const ids = crons.flatMap((cron, index) =>
        cronDay(cron, date.getUTCDate(), date.getUTCMonth() + 1, date.getUTCDay())
          ? [`project-${index}`]
          : [],
      );
      if (ids.length > 1) {
        weekdays.set(ids.join(), (weekdays.get(ids.join()) ?? new Set()).add(date.getUTCDay()));
      }
    }
    const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const walked = [...weekdays]
      .map(([ids, days]) => ({ count: days.size, first: Math.min(...days), ids: ids.split(",") }))
      .sort((a, b) => a.first - b.first || (a.ids.join() < b.ids.join() ? -1 : 1))
      .map(({ count, first, ids }) => ({ count, ids, minute: `${names[first]} 00:00` }));
    expect(walked.length).toBeGreaterThan(3);
    expect(share(...texts)).toEqual(walked);
  });
});
