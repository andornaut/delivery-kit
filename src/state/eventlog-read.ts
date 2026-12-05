// Read-only access to the live and rotated event logs and their ingest cursor.
import {
  closeSync,
  constants,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  type Stats,
  statSync,
} from "node:fs";
import { join } from "node:path";

import { errnoCode } from "../lib/files.ts";
import {
  cursorRefersTo,
  type EventCursor,
  LINE_LIMIT,
  type LogIdentity,
  parseCursor,
  parseLine,
  ROTATED_FILE,
} from "./events.ts";
import type { BusPaths } from "./paths.ts";

export function sizeOf(path: string): number | undefined {
  try {
    return statSync(path).size;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/** Read `length` bytes at `position`. */
function readAt(path: string, position: number, length: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, position);
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/** The bytes after the last newline of a non-empty file, or undefined when it ends in one. */
export function tornTail(path: string): Buffer | undefined {
  const size = sizeOf(path);
  if (size === undefined || size === 0) {
    return undefined;
  }
  const window = Math.min(size, LINE_LIMIT * 2);
  const tail = readAt(path, size - window, window);
  if (tail.at(-1) === 0x0a) {
    return undefined;
  }
  const newline = tail.lastIndexOf(0x0a);
  return tail.subarray(newline + 1);
}

/** The cursor, undefined when absent, "invalid" when present but unusable. */
export function readCursor(path: string): EventCursor | "invalid" | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return errnoCode(error) === "ENOENT" ? undefined : "invalid";
  }
  return parseCursor(text) ?? "invalid";
}

/** The ID of the file's first complete line, null when it has none, undefined when absent. */
function firstLineId(path: string): string | null | undefined {
  let head: Buffer;
  try {
    head = readAt(path, 0, LINE_LIMIT);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  const end = head.indexOf(0x0a);
  return end === -1 ? null : (parseLine(head.subarray(0, end).toString("utf8"))?.id ?? null);
}

/** The identity a cursor names a log by, or undefined when the file does not exist. */
export function logIdentity(path: string): LogIdentity | undefined {
  let stat: Stats;
  try {
    stat = statSync(path);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  return { dev: stat.dev, firstId: firstLineId(path) ?? null, inode: stat.ino };
}

/** Which file the cursor refers to: the live log, a rotated one still present, or neither. */
function cursorTarget(
  context: {
    readonly dir: string;
    readonly live: LogIdentity | undefined;
    readonly rotated: readonly string[];
  },
  cursor: EventCursor,
): "live" | "rotated" | "unmatched" {
  if (context.live !== undefined && cursorRefersTo(cursor, context.live)) {
    return "live";
  }
  const rotated = context.rotated.some((name) => {
    try {
      const identity = logIdentity(join(context.dir, name));
      return identity !== undefined && cursorRefersTo(cursor, identity);
    } catch {
      return false;
    }
  });
  return rotated ? "rotated" : "unmatched";
}

/** Rotated logs awaiting ingest, oldest first. */
export function rotatedLogs(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => ROTATED_FILE.test(name))
    .sort((a, b) => Number(ROTATED_FILE.exec(a)?.[1]) - Number(ROTATED_FILE.exec(b)?.[1]));
}

/** The read-only `events` status field. */
interface EventLogReport {
  readonly file: string;
  /** Bytes in events.jsonl; 0 when it does not exist, null when unreadable. */
  readonly size: number | null;
  /** The cursor's offset in the file it names; null when absent or invalid. */
  readonly cursorOffset: number | null;
  /** Rotated logs awaiting ingest, oldest first. */
  readonly rotated: string[];
  /** The last line has no newline yet. */
  readonly torn: boolean;
  /**
   * The cursor names the live log and has consumed every complete line, no rotated log remains
   * and the last line is complete.
   */
  readonly drained: boolean;
}

/** The `events` status field and its reporter blockers, reading only bus/. */
export function eventLogReport(paths: BusPaths): {
  readonly report: EventLogReport;
  readonly blockers: string[];
} {
  const blockers: string[] = [];
  let size: number | null;
  let torn = false;
  let live: LogIdentity | undefined;
  try {
    size = sizeOf(paths.eventsLog) ?? 0;
    torn = tornTail(paths.eventsLog) !== undefined;
    live = logIdentity(paths.eventsLog);
  } catch {
    size = null;
    blockers.push("events_unreadable");
  }
  let rotated: string[] = [];
  try {
    rotated = rotatedLogs(paths.dir);
  } catch {
    blockers.push("events_dir_unreadable");
  }
  const cursor = readCursor(paths.eventsCursor);
  if (cursor === "invalid") {
    blockers.push("events_cursor_invalid");
  }
  const valid = cursor === undefined || cursor === "invalid" ? undefined : cursor;
  const target = valid && cursorTarget({ dir: paths.dir, live, rotated }, valid);
  if (size !== null && live !== undefined && cursor !== "invalid") {
    // Only a cursor that names the live log counts toward it.
    const consumed = target === "live" ? (valid?.offset ?? 0) : 0;
    if (consumed < size) {
      blockers.push(`events_uningested:${size - consumed}`);
    } else if (consumed > size) {
      blockers.push("events_cursor_ahead");
    }
  }
  if (target === "rotated") {
    blockers.push("events_cursor_rotated");
  } else if (target === "unmatched" && live !== undefined) {
    blockers.push("events_cursor_unmatched");
  }
  if (rotated.length > 0) {
    blockers.push(`events_rotated:${rotated.length}`);
  }
  if (torn) {
    blockers.push("events_torn");
  }
  return {
    blockers,
    report: {
      cursorOffset: valid?.offset ?? null,
      drained: blockers.length === 0,
      file: paths.eventsLog,
      rotated,
      size,
      torn,
    },
  };
}
