// Standard 5-field cron expressions: minute, hour, day of month, month and day of week. Each field
// takes numbers, `*`, ranges `a-b`, lists `a,b` and `/` steps on `*` or a range; there are no
// names, `@` nicknames or seconds. Day of week 0 and 7 are Sunday. When both day fields are
// restricted (neither is `*`), a day matches if either matches.

/** A parsed cron expression: the values each field accepts. */
export interface Cron {
  readonly text: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  /** Days of week, 0 (Sunday) to 6. */
  readonly weekdays: ReadonlySet<number>;
  /** Both day fields are restricted, so a day matches if either matches. */
  readonly eitherDay: boolean;
}

/** The local wall-clock fields a cron expression matches. */
export interface WallClock {
  readonly minute: number;
  readonly hour: number;
  readonly day: number;
  readonly month: number;
  /** 0 (Sunday) to 6. */
  readonly weekday: number;
}

interface Field {
  readonly name: string;
  readonly min: number;
  readonly max: number;
}

const FIELDS: readonly Field[] = [
  { max: 59, min: 0, name: "minute" },
  { max: 23, min: 0, name: "hour" },
  { max: 31, min: 1, name: "day of month" },
  { max: 12, min: 1, name: "month" },
  { max: 7, min: 0, name: "day of week" },
];
const ITEM = /^(?:(\*)|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/u;
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export class CronError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CronError";
  }
}

function parseField(field: Field, text: string): Set<number> {
  const values = new Set<number>();
  for (const item of text.split(",")) {
    const match = ITEM.exec(item);
    if (match === null) {
      throw new CronError(
        `${field.name} ${JSON.stringify(item)} is not a number, *, range or step`,
      );
    }
    const [, star, first, last, step] = match;
    if (step !== undefined && star === undefined && last === undefined) {
      throw new CronError(`${field.name} ${item}: a step needs * or a range`);
    }
    const low = star === undefined ? Number(first) : field.min;
    const high = star === undefined ? Number(last ?? first) : field.max;
    for (const value of [low, high]) {
      if (value < field.min || value > field.max) {
        throw new CronError(`${field.name} ${value} is outside ${field.min}-${field.max}`);
      }
    }
    if (low > high) {
      throw new CronError(`${field.name} range ${item} runs backwards`);
    }
    const by = step === undefined ? 1 : Number(step);
    if (by < 1) {
      throw new CronError(`${field.name} step ${item} must be at least 1`);
    }
    for (let value = low; value <= high; value += by) {
      values.add(value);
    }
  }
  return values;
}

/** Whether some calendar date matches the day of month and month fields. */
function hasDate(days: ReadonlySet<number>, months: ReadonlySet<number>): boolean {
  return [...months].some((month) => [...days].some((day) => day <= (MONTH_DAYS[month - 1] ?? 0)));
}

/** Parse a cron expression; throws a CronError naming the first problem. */
export function parseCron(text: string): Cron {
  const fields = text.trim().split(/\s+/u);
  if (fields.length !== FIELDS.length) {
    throw new CronError(`needs 5 fields (minute hour day-of-month month day-of-week)`);
  }
  const [minutes, hours, days, months, weekdays] = FIELDS.map((field, index) =>
    parseField(field, fields[index] as string),
  ) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  if (weekdays.delete(7)) {
    weekdays.add(0);
  }
  const eitherDay = fields[2] !== "*" && fields[4] !== "*";
  if (!eitherDay && !hasDate(days, months)) {
    throw new CronError("matches no calendar date");
  }
  return { days, eitherDay, hours, minutes, months, text, weekdays };
}

/** Whether the day fields of `cron` match a date. */
export function cronDay(cron: Cron, day: number, month: number, weekday: number): boolean {
  if (!cron.months.has(month)) {
    return false;
  }
  return cron.eitherDay
    ? cron.days.has(day) || cron.weekdays.has(weekday)
    : cron.days.has(day) && cron.weekdays.has(weekday);
}

/** Whether `cron` matches a wall-clock minute. */
export function cronMatches(cron: Cron, at: WallClock): boolean {
  return (
    cron.minutes.has(at.minute) &&
    cron.hours.has(at.hour) &&
    cronDay(cron, at.day, at.month, at.weekday)
  );
}

const parsed = new Map<string, Cron>();

/** The parsed form of a validated expression, parsed once. */
export function cronOf(text: string): Cron {
  let cron = parsed.get(text);
  if (cron === undefined) {
    cron = parseCron(text);
    parsed.set(text, cron);
  }
  return cron;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** Days in the 400-year Gregorian cycle, after which dates and weekdays repeat. */
const CYCLE_DAYS = 146_097;

/** A minute of the week several schedules share: the first of the minutes those apps share. */
export interface SharedMinute {
  /** For example `Sun 00:00`. */
  readonly minute: string;
  readonly ids: readonly string[];
  /** How many minutes of the week these apps share. */
  readonly count: number;
}

function weekMinuteLabel(minute: number): string {
  const day = WEEKDAYS[Math.floor(minute / 1440)] ?? "";
  const hour = String(Math.floor((minute % 1440) / 60)).padStart(2, "0");
  return `${day} ${hour}:${String(minute % 60).padStart(2, "0")}`;
}

/**
 * The minutes of the week that two or more schedules share on some calendar date, grouped by the
 * apps that share them, ordered by the first shared minute. Each date of the 400-year Gregorian
 * cycle is checked, so schedules that only meet on different dates do not share a minute.
 */
export function sharedWeekMinutes(
  schedules: readonly { readonly id: string; readonly cron: Cron }[],
): SharedMinute[] {
  // Each weekday with each set of schedules whose day fields match a date of that weekday.
  const dayGroups = new Map<string, { weekday: number; members: number[] }>();
  let month = 1;
  let day = 1;
  let year = 2000;
  let weekday = 6; // 2000-01-01 was a Saturday.
  for (let index = 0; index < CYCLE_DAYS; index += 1) {
    const members = schedules.flatMap((schedule, at) =>
      cronDay(schedule.cron, day, month, weekday) ? [at] : [],
    );
    if (members.length > 1) {
      dayGroups.set(`${weekday}:${members.join(",")}`, { members, weekday });
    }
    weekday = (weekday + 1) % 7;
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const length = month === 2 && !leap ? 28 : (MONTH_DAYS[month - 1] ?? 31);
    day += 1;
    if (day > length) {
      day = 1;
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
    }
  }
  const byApps = new Map<string, { ids: string[]; minutes: Set<number> }>();
  for (const { members, weekday: on } of dayGroups.values()) {
    for (let minute = 0; minute < 1440; minute += 1) {
      const hour = Math.floor(minute / 60);
      const users = members.filter((at) => {
        const { cron } = schedules[at] as { cron: Cron };
        return cron.hours.has(hour) && cron.minutes.has(minute % 60);
      });
      if (users.length > 1) {
        const ids = users.map((at) => (schedules[at] as { id: string }).id).sort();
        const key = ids.join(",");
        const group = byApps.get(key) ?? { ids, minutes: new Set<number>() };
        group.minutes.add(on * 1440 + minute);
        byApps.set(key, group);
      }
    }
  }
  return [...byApps.values()]
    .map(({ ids, minutes }) => ({ count: minutes.size, first: Math.min(...minutes), ids }))
    .sort((a, b) => a.first - b.first || (a.ids.join() < b.ids.join() ? -1 : 1))
    .map(({ count, first, ids }) => ({ count, ids, minute: weekMinuteLabel(first) }));
}
