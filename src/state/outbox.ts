// The message outbox: one file per pending Coordination Kit message, holding the message body:
// `bus/outbox/<key>.txt`, or `<key>.fyi` for one sent with `--fyi`, which wakes nobody. The runner
// writes a file durably before it sends, and removes it once Coordination Kit has stored the
// message, so a send interrupted at any point is retried with the same key. Coordination Kit stores
// each key once, so a retry never duplicates a message. A message Coordination Kit refuses for good
// moves to `bus/outbox/parked/` unchanged, beside a `<key>.cause` JSON record of the refusal, and
// is never sent again automatically.
import { readdirSync, renameSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import { fsyncDirectory, removeDurable, writeDurable, writeJsonDurable } from "../lib/durable.ts";
import { ensureDir } from "../lib/files.ts";
import { errnoCode } from "../lib/values.ts";
import { messageAddress } from "./events.ts";
import type { BusPaths } from "./paths.ts";

const FYI_SUFFIX = ".fyi";
const WAKE_SUFFIX = ".txt";
/**
 * CLEANUP (added 2026-12-22): a message of Delivery Kit 28.0.0, sent with a wake. Remove once every
 * root runs 28.1.0 or later and no `outbox/` or `outbox/parked/` holds a `.json` file.
 */
const LEGACY_SUFFIX = ".json";
const SUFFIXES = [WAKE_SUFFIX, FYI_SUFFIX, LEGACY_SUFFIX];
/** The refusal record beside a parked body; no message key file name ends in it. */
const CAUSE_SUFFIX = ".cause";

/** One pending message. */
export interface PendingMessage {
  readonly key: string;
  readonly to: string;
  /** Whether it is information only, which wakes nobody. */
  readonly fyi: boolean;
  /** The body file to pass to Coordination Kit. */
  readonly file: string;
}

export function outboxFile(paths: BusPaths, key: string, fyi = false): string {
  return join(paths.outboxDir, `${key}${fyi ? FYI_SUFFIX : WAKE_SUFFIX}`);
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
  const suffix = SUFFIXES.find((candidate) => name.endsWith(candidate));
  if (suffix === undefined) {
    return undefined;
  }
  const key = name.slice(0, -suffix.length);
  return messageAddress(key) === undefined ? undefined : key;
}

/**
 * Durably record a pending message; false when one with this key is already pending, which keeps
 * the body of the first attempt, or parked, which is never sent again automatically.
 */
export function enqueueMessage(paths: BusPaths, key: string, body: string, fyi = false): boolean {
  if (messageAddress(key) === undefined) {
    throw new Error(`not a message key: ${key}`);
  }
  const names = SUFFIXES.map((suffix) => `${key}${suffix}`);
  if (
    [paths.outboxDir, paths.outboxParkedDir].some((directory) =>
      names.some((name) => exists(join(directory, name))),
    )
  ) {
    return false;
  }
  ensureDir(paths.outboxDir);
  writeDurable(outboxFile(paths, key, fyi), body);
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
      const to = messageAddress(key) as string;
      pending.push({ message: { file, fyi: name.endsWith(FYI_SUFFIX), key, to }, written });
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
export function removeMessage(message: PendingMessage): void {
  removeDurable(message.file);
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
export function parkMessage(paths: BusPaths, message: PendingMessage, cause: ParkCause): void {
  const { file, key, to } = message;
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
  renameSync(file, join(paths.outboxParkedDir, basename(file)));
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
