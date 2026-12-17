// Wall-clock arithmetic in a named time zone. Epoch values are whole seconds. The runner uses the
// system time zone; stored timestamps stay UTC.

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

function sortedMinutes(scheduled: readonly string[]): number[] {
  return scheduled.map((minute) => Number.parseInt(minute, 10)).sort((a, b) => a - b);
}

/** Seconds until the next scheduled minute after `now`. */
export function untilNext(timezone: string, scheduled: readonly string[], now: number): number {
  const { minute, second } = zonedParts(timezone, now);
  const position = minute * 60 + second;
  const sorted = sortedMinutes(scheduled).map((value) => value * 60);
  const next = sorted.find((value) => value > position);
  return next === undefined ? 3600 - position + (sorted[0] ?? 0) : next - position;
}

/**
 * Seconds from `now` until the minute after the one containing `reading`: 0 once that minute has
 * begun, and at most 60 when the clock has stepped back.
 */
export function untilMinuteAfter(reading: number, now: number): number {
  return Math.min(60, Math.max(0, reading - (reading % 60) + 60 - now));
}

/** The most recent scheduled delivery time at or before `now`. */
export function latestScheduledSlot(
  timezone: string,
  scheduled: readonly string[],
  now: number,
): number {
  const { minute, second } = zonedParts(timezone, now);
  const hour = now - minute * 60 - second;
  let latest = 0;
  for (const at of sortedMinutes(scheduled)) {
    let candidate = hour + at * 60;
    if (candidate > now) {
      candidate -= 3600;
    }
    latest = Math.max(latest, candidate);
  }
  return latest;
}

/** Every whole-minute slot in (after, now] whose wall-clock minute is one of `selected`. */
export function minuteSlots(
  timezone: string,
  selected: readonly number[],
  after: number,
  now: number,
): number[] {
  const slots: number[] = [];
  for (let cursor = after - (after % 60) + 60; cursor <= now; cursor += 60) {
    if (selected.includes(zonedParts(timezone, cursor).minute)) {
      slots.push(cursor);
    }
  }
  return slots;
}
