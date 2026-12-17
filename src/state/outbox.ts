// The message outbox: one file per pending Coordination Kit message, `bus/outbox/<key>.json`,
// holding the message body. The runner writes a file durably before it sends, and removes it once
// Coordination Kit has stored the message, so a send interrupted at any point is retried with the
// same key. Coordination Kit stores each key once, so a retry never duplicates a message.
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { fsyncDirectory, writeDurable } from "../lib/durable.ts";
import { ensureDir, errnoCode } from "../lib/files.ts";
import { messageAddress } from "./events.ts";
import type { BusPaths } from "./paths.ts";

const SUFFIX = ".json";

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
 * the body of the first attempt.
 */
export function enqueueMessage(paths: BusPaths, key: string, body: string): boolean {
  if (messageAddress(key) === undefined) {
    throw new Error(`not a message key: ${key}`);
  }
  const file = outboxFile(paths, key);
  try {
    statSync(file);
    return false;
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") {
      throw error;
    }
  }
  ensureDir(paths.outboxDir);
  writeDurable(file, body);
  return true;
}

/** Pending messages, oldest first; [] when the outbox does not exist. */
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
