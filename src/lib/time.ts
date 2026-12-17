// Wall-clock arithmetic in a named time zone. Epoch values are whole seconds. The runner uses the
// system time zone; stored timestamps stay UTC.
import { type Cron, cronDay, cronMatches, type WallClock } from "./cron.ts";

/** The process's local IANA time zone, from TZ or the system setting. */
export function systemTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone;
}

interface ZonedParts {
  readonly year: string;
  readonly month: string;
  readonly day: string;
  readonly hour: string;
  readonly minute: number;
  readonly second: number;
  readonly zone: string;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timezone: string): Intl.DateTimeFormat {
  let value = formatters.get(timezone);
  if (value === undefined) {
    value = new Intl.DateTimeFormat("en-US", {
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
      minute: "2-digit",
      month: "2-digit",
      second: "2-digit",
      timeZone: timezone,
      timeZoneName: "short",
      year: "numeric",
    });
    formatters.set(timezone, value);
  }
  return value;
}

export function zonedParts(timezone: string, epoch: number): ZonedParts {
  const parts = Object.fromEntries(
    formatter(timezone)
      .formatToParts(new Date(epoch * 1000))
      .map((part) => [part.type, part.value]),
  );
  return {
    day: parts.day ?? "",
    hour: parts.hour ?? "",
    minute: Number(parts.minute),
    month: parts.month ?? "",
    second: Number(parts.second),
    year: parts.year ?? "",
    zone: parts.timeZoneName ?? "",
  };
}

/** `%Y-%m-%d %H:%M %Z`: the stamp that opens delivery report and log lines. */
export function stamp(timezone: string, epoch: number): string {
  const p = zonedParts(timezone, epoch);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${String(p.minute).padStart(2, "0")} ${p.zone}`;
}

/** How far a schedule search looks: past the eight-year gap between leap days around 2100. */
const SEARCH_SECONDS = 9 * 366 * 86_400;

interface Wall extends WallClock {
  /** Seconds the wall clock is ahead of UTC. */
  readonly offset: number;
}

function wall(timezone: string, epoch: number): Wall {
  const p = zonedParts(timezone, epoch);
  const [year, month, day, hour] = [p.year, p.month, p.day, p.hour].map(Number) as [
    number,
    number,
    number,
    number,
  ];
  const local = Date.UTC(year, month - 1, day, hour, p.minute, p.second) / 1000;
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return { day, hour, minute: p.minute, month, offset: local - epoch, weekday };
}

/**
 * Whether the wall-clock minute at `epoch` already occurred earlier, in the hour a daylight saving
 * change repeats. One transition within three hours is assumed.
 */
function repeatedMinute(timezone: string, epoch: number): boolean {
  const before = wall(timezone, epoch - 3 * 3600).offset;
  const offset = wall(timezone, epoch).offset;
  return before > offset && wall(timezone, epoch - (before - offset)).offset === before;
}

/**
 * Whether the whole minute at `epoch` is a scheduled slot: its wall-clock minute matches `cron` and
 * did not already occur in a repeated hour. A wall-clock time a daylight saving change skips never
 * occurs, so it never runs.
 */
export function isScheduledSlot(timezone: string, cron: Cron, epoch: number): boolean {
  return (
    epoch % 60 === 0 && cronMatches(cron, wall(timezone, epoch)) && !repeatedMinute(timezone, epoch)
  );
}

/** Whole minutes from a wall-clock minute to the next later minute in `cron`, else to the hour. */
function minutesToNext(cron: Cron, minute: number): number {
  for (let next = minute + 1; next < 60; next += 1) {
    if (cron.minutes.has(next)) {
      return next - minute;
    }
  }
  return 60 - minute;
}

/** The first scheduled slot after `after`, or undefined within the search span. */
function nextSlot(timezone: string, cron: Cron, after: number): number | undefined {
  const end = after + SEARCH_SECONDS;
  let at = after - (((after % 60) + 60) % 60) + 60;
  while (at <= end) {
    const now = wall(timezone, at);
    const intoDay = now.hour * 60 + now.minute;
    if (!cronDay(cron, now.day, now.month, now.weekday)) {
      // Stop three hours short of midnight, so a daylight saving change never skips a day start.
      at += (1440 - intoDay > 180 ? 1440 - intoDay - 180 : 60 - now.minute) * 60;
    } else if (!cron.hours.has(now.hour)) {
      at += (60 - now.minute) * 60;
    } else if (cron.minutes.has(now.minute) && !repeatedMinute(timezone, at)) {
      return at;
    } else {
      at += minutesToNext(cron, now.minute) * 60;
    }
  }
  return undefined;
}

/** The latest scheduled slot at or before `now`, or undefined within the search span. */
function previousSlot(timezone: string, cron: Cron, now: number): number | undefined {
  const end = now - SEARCH_SECONDS;
  let at = now - (((now % 60) + 60) % 60);
  while (at >= end) {
    const then = wall(timezone, at);
    const intoDay = then.hour * 60 + then.minute;
    if (!cronDay(cron, then.day, then.month, then.weekday)) {
      // Stop three hours after midnight, so a daylight saving change never skips a day end.
      at -= (intoDay > 180 ? intoDay - 180 : then.minute + 1) * 60;
    } else if (!cron.hours.has(then.hour)) {
      at -= (then.minute + 1) * 60;
    } else if (cron.minutes.has(then.minute) && !repeatedMinute(timezone, at)) {
      return at;
    } else {
      at -= 60;
    }
  }
  return undefined;
}

/** Seconds until the next scheduled slot after `now`. */
export function untilNext(timezone: string, cron: Cron, now: number): number {
  return (nextSlot(timezone, cron, now) ?? now + SEARCH_SECONDS) - now;
}

/**
 * Seconds from `now` until the minute after the one containing `reading`: 0 once that minute has
 * begun, and at most 60 when the clock has stepped back.
 */
export function untilMinuteAfter(reading: number, now: number): number {
  return Math.min(60, Math.max(0, reading - (reading % 60) + 60 - now));
}

/** The most recent scheduled slot at or before `now`; `now` when there is none. */
export function latestScheduledSlot(timezone: string, cron: Cron, now: number): number {
  return previousSlot(timezone, cron, now) ?? now;
}

/** Every scheduled slot in (after, now]. */
export function minuteSlots(timezone: string, cron: Cron, after: number, now: number): number[] {
  const slots: number[] = [];
  for (let cursor = after - (after % 60) + 60; cursor <= now; cursor += 60) {
    if (isScheduledSlot(timezone, cron, cursor)) {
      slots.push(cursor);
    }
  }
  return slots;
}
