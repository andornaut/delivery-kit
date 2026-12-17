// The message outbox: one file per pending Coordination Kit message, `bus/outbox/<key>.json`,
// holding the message body. The runner writes a file durably before it sends, and removes it once
// Coordination Kit has stored the message, so a send interrupted at any point is retried with the
// same key. Coordination Kit stores each key once, so a retry never duplicates a message.
// A message Coordination Kit refuses for good moves to `bus/outbox/parked/<key>.json` unchanged,
// beside a `<key>.cause` JSON record of the refusal, and is never sent again automatically.
import { readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { fsyncDirectory, writeDurable, writeJsonDurable } from "../lib/durable.ts";
import { ensureDir, errnoCode } from "../lib/files.ts";
import { messageAddress } from "./events.ts";
import type { BusPaths } from "./paths.ts";

const SUFFIX = ".json";
/** The refusal record beside a parked body; no message key file name ends in it. */
const CAUSE_SUFFIX = ".cause";

/** One pending message. */
export interface PendingMessage {
  readonly key: string;
  readonly to: string;
  /** The body file to pass to Coordination Kit. */
  readonly file: string;
}

export function outboxFile(paths: BusPaths, key: string): string {
  return join(paths.outboxDir, `${key}${SUFFIX}`);
}

/** The parked body of a refused message. */
export function parkedFile(paths: BusPaths, key: string): string {
  return join(paths.outboxParkedDir, `${key}${SUFFIX}`);
}

/** The refusal record of a parked message. */
export function parkedCauseFile(paths: BusPaths, key: string): string {
  return join(paths.outboxParkedDir, `${key}${CAUSE_SUFFIX}`);
}

function exists(file: string): boolean {
  try {
    statSync(file);
    return true;
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") {
      throw error;
    }
    return false;
  }
}

/** The message key an outbox file name holds, or undefined for any other name. */
function keyOf(name: string): string | undefined {
  if (!name.endsWith(SUFFIX)) {
    return undefined;
  }
  const key = name.slice(0, -SUFFIX.length);
  return messageAddress(key) === undefined ? undefined : key;
}

/**
 * Durably record a pending message; false when one with this key is already pending, which keeps
 * the body of the first attempt, or parked, which is never sent again automatically.
 */
export function enqueueMessage(paths: BusPaths, key: string, body: string): boolean {
  if (messageAddress(key) === undefined) {
    throw new Error(`not a message key: ${key}`);
  }
  const file = outboxFile(paths, key);
  if (exists(file) || exists(parkedFile(paths, key))) {
    return false;
  }
  ensureDir(paths.outboxDir);
  writeDurable(file, body);
  return true;
}

/** Pending messages, oldest first; [] when the outbox does not exist. `parked/` is not pending. */
export function pendingMessages(paths: BusPaths): PendingMessage[] {
  let names: string[];
  try {
    names = readdirSync(paths.outboxDir);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return [];
    }
    throw error;
  }
  const pending: { message: PendingMessage; written: bigint }[] = [];
  for (const name of names) {
    const key = keyOf(name);
    if (key === undefined) {
      continue;
    }
    const file = join(paths.outboxDir, name);
    try {
      const written = statSync(file, { bigint: true }).mtimeNs;
      pending.push({ message: { file, key, to: messageAddress(key) as string }, written });
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") {
        throw error;
      }
    }
  }
  pending.sort((a, b) =>
    a.written === b.written
      ? a.message.key.localeCompare(b.message.key)
      : a.written < b.written
        ? -1
        : 1,
  );
  return pending.map(({ message }) => message);
}

/** Remove a message Coordination Kit has stored. */
export function removeMessage(paths: BusPaths, key: string): void {
  try {
    unlinkSync(outboxFile(paths, key));
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
  fsyncDirectory(paths.outboxDir);
}

/** The pending message count for `status`; null when the outbox cannot be read. */
export function pendingCount(paths: BusPaths): number | null {
  try {
    return pendingMessages(paths).length;
  } catch {
    return null;
  }
}

/** Why Coordination Kit refused a message for good. */
export interface ParkCause {
  /** The `msg send` exit code: 2 for a usage error, 3 for a refusal. */
  readonly exit: number;
  /** The refusal's `error` code, or null when stderr carried none. */
  readonly error: string | null;
  /** A bounded first line of stderr when there is no `error` code, otherwise null. */
  readonly stderr: string | null;
  /** When the runner parked the message, UTC to the second. */
  readonly at: string;
}

/**
 * Park a refused message: durably write its refusal record, then rename the unchanged body from
 * `outbox/` into `outbox/parked/`. A crash before the rename leaves the message pending, so the
 * next send parks it again. Moving the body back into `outbox/` retries it.
 */
export function parkMessage(paths: BusPaths, key: string, cause: ParkCause): void {
  const to = messageAddress(key);
  if (to === undefined) {
    throw new Error(`not a message key: ${key}`);
  }
  ensureDir(paths.outboxParkedDir);
  writeJsonDurable(parkedCauseFile(paths, key), {
    error: cause.error,
    exit: cause.exit,
    key,
    parkedAt: cause.at,
    schema: 1,
    stderr: cause.stderr,
    to,
  });
  renameSync(outboxFile(paths, key), parkedFile(paths, key));
  fsyncDirectory(paths.outboxParkedDir);
  fsyncDirectory(paths.outboxDir);
}

/** The parked message count for `status`; 0 without `parked/`, null when it cannot be read. */
export function parkedCount(paths: BusPaths): number | null {
  try {
    return readdirSync(paths.outboxParkedDir).filter((name) => keyOf(name) !== undefined).length;
  } catch (error) {
    return errnoCode(error) === "ENOENT" ? 0 : null;
  }
}
