// CLEANUP (added 2026-12-17): remove once every Delivery Kit root has started an 18.x runner,
// which rewrites each app's older control and request records in place. Then delete this module,
// its test and the calls in runner/root.ts, commands/control.ts and commands/deliver.ts.
//
// The root runner calls this for every app under its root locks, before any app runner claims or
// reads the bus; pause, resume and deliver call it for their app before they read the bus. Each
// rewrite is atomic and repeatable; a record that cannot be rewritten is left in place and
// reported, and status keeps reporting it as invalid or unreadable.
import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";

import type { Io } from "../lib/cli.ts";
import {
  fsyncDirectory,
  readJsonIfExists,
  writeDurable,
  writeJsonDurable,
} from "../lib/durable.ts";
import { dumpsJson } from "../lib/json.ts";
import { withLock } from "../lib/lock.ts";
import { errorMessage, isRecord } from "../lib/values.ts";
import { validateDeliveryControl } from "./control.ts";
import { busPaths } from "./paths.ts";
import { parseRequestReceipt, receiptStem } from "./request-receipts.ts";

/** What one app's migration rewrote, and what it left in place with the reason. */
export interface MigrationResult {
  readonly migrated: string[];
  readonly problems: string[];
}

const LOCK_TIMEOUT_SECONDS = 30;
const CURRENT_STEM = /^[0-9a-f]{64}$/u;

/** The control record when its desired record names a requester. */
function namesRequester(path: string): Record<string, unknown> | undefined {
  const value = readJsonIfExists(path);
  return isRecord(value) && isRecord(value.desired) && value.desired.requester != null
    ? value
    : undefined;
}

/**
 * Clear a desired record's requester, as the desired-state writer would record it. Takes no lock,
 * and so creates no lock file, unless there is a requester to clear.
 */
function migrateControl(now: () => string, busDir: string, result: MigrationResult): void {
  const paths = busPaths(busDir);
  if (namesRequester(paths.deliveryControl) === undefined) {
    return;
  }
  withLock(
    paths.controlLock,
    () => {
      const value = namesRequester(paths.deliveryControl);
      if (value === undefined || !isRecord(value.desired)) {
        return;
      }
      const revision = Number(value.revision) + 1;
      const next = validateDeliveryControl(
        { dir: busDir },
        {
          ...value,
          desired: { ...value.desired, requester: null, revision, updatedAt: now() },
          revision,
        },
      );
      writeJsonDurable(paths.deliveryControl, next);
      result.migrated.push(paths.deliveryControl);
    },
    { timeoutSeconds: LOCK_TIMEOUT_SECONDS },
  );
}

/**
 * The current receipt text for a receipt named by its request ID, which is also its key. The
 * record holds either `id` and `departure_exit`, or already the current `key` and `delivery_exit`
 * with the key equal to that ID.
 */
function currentReceipt(text: string, id: string): string {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value) || "id" in value === "key" in value) {
    throw new Error("not a receipt named by its request ID");
  }
  if ("key" in value) {
    if (value.key !== id || "departure_exit" in value) {
      throw new Error("not a receipt named by its request ID");
    }
    return `${dumpsJson(parseRequestReceipt(text, receiptStem(id)))}\n`;
  }
  if (value.id !== id || "delivery_exit" in value) {
    throw new Error("not a receipt named by its request ID");
  }
  const { departure_exit: exit, id: key, ...rest } = value;
  const current = { ...rest, key, ...(exit === undefined ? {} : { delivery_exit: exit }) };
  return `${dumpsJson(parseRequestReceipt(JSON.stringify(current), receiptStem(id)))}\n`;
}

/** Rename one receipt to its key's SHA-256 with `key` and `delivery_exit`; state is unchanged. */
function migrateReceipt(requestsDir: string, path: string, result: MigrationResult): void {
  const id = basename(path, ".json");
  const text = currentReceipt(readFileSync(path, "utf8"), id);
  const target = join(requestsDir, `${receiptStem(id)}.json`);
  if (existsSync(target)) {
    if (readFileSync(target, "utf8") !== text) {
      throw new Error(`${target} already holds a different receipt`);
    }
  } else {
    writeDurable(target, text, { mode: 0o644 });
  }
  unlinkSync(path);
  fsyncDirectory(requestsDir);
  result.migrated.push(path);
}

/** Receipt files not named by a SHA-256. */
function olderReceipts(requestsDir: string): string[] {
  return existsSync(requestsDir)
    ? readdirSync(requestsDir).filter(
        (name) => name.endsWith(".json") && !CURRENT_STEM.test(name.slice(0, -5)),
      )
    : [];
}

/** Takes no lock, and so creates no lock file, unless there is a receipt to rewrite. */
function migrateReceipts(busDir: string, result: MigrationResult): void {
  const paths = busPaths(busDir);
  if (olderReceipts(paths.requestsDir).length === 0) {
    return;
  }
  withLock(
    paths.requestsLock,
    () => {
      for (const name of olderReceipts(paths.requestsDir)) {
        const path = join(paths.requestsDir, name);
        try {
          migrateReceipt(paths.requestsDir, path, result);
        } catch (error) {
          result.problems.push(`${path}: not migrated: ${errorMessage(error)}`);
        }
      }
    },
    { timeoutSeconds: LOCK_TIMEOUT_SECONDS },
  );
}

/** Rewrite one app bus's older control and request records into the current format. */
export function migrateLegacyBus(now: () => string, busDir: string): MigrationResult {
  const result: MigrationResult = { migrated: [], problems: [] };
  try {
    migrateControl(now, busDir, result);
  } catch (error) {
    result.problems.push(
      `${busPaths(busDir).deliveryControl}: not migrated: ${errorMessage(error)}`,
    );
  }
  try {
    migrateReceipts(busDir, result);
  } catch (error) {
    result.problems.push(`${busPaths(busDir).requestsDir}: not migrated: ${errorMessage(error)}`);
  }
  return result;
}

/** Rewrite one app bus before a command reads it, printing each problem as a warning on stderr. */
export function migrateBeforeCommand(io: Io, busDir: string): void {
  for (const problem of migrateLegacyBus(() => new Date().toISOString(), busDir).problems) {
    io.err(`delivery-kit: warning: ${problem}\n`);
  }
}
