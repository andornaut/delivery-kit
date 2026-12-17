// Durable user-authorized one-off delivery request receipts. A request delivers the local main
// HEAD it captured, under the same rules as a scheduled delivery; it never admits queue entries.
// Mutations hold requests/requests.lock.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { fsyncDirectory, writeDurable } from "../../lib/durable.ts";
import type { Exec } from "../../lib/exec.ts";
import { ensureDir, errnoCode } from "../../lib/files.ts";
import { dumpsJson } from "../../lib/json.ts";
import { holdLockAsync } from "../../lib/lock.ts";
import type { BusPaths } from "../../state/paths.ts";
import {
  legacyReceiptStem,
  parseRequestReceipt,
  receiptStem,
  REQUEST_KEY_PATTERN,
  type RequestRecord,
} from "../../state/request-receipts.ts";
import type { BusContext } from "../context.ts";
import { mainHead, skipReason } from "../trunk.ts";

class RequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestError";
  }
}

export interface RequestStore {
  readonly exec: Exec;
  readonly paths: BusPaths;
  /** The canonical game checkout whose main HEAD is captured. */
  readonly repo: string;
  readonly main: string;
}

export function requestStore(context: BusContext): RequestStore {
  return {
    exec: context.exec,
    main: context.config.git.main,
    paths: context.paths,
    repo: context.game.repo,
  };
}

/**
 * The receipt path for a key: the Delivery Kit 14 `<id>.json` when one exists for it, otherwise
 * the `<sha256 of key>.json` that Delivery Kit 15 writes.
 */
function recordPath(store: RequestStore, key: string): string {
  if (!REQUEST_KEY_PATTERN.test(key)) {
    throw new RequestError(
      "request key must be 1 to 256 characters from A-Z, a-z, 0-9, '.', '_', ':' and '-'",
    );
  }
  const legacy = legacyReceiptStem(key);
  if (legacy !== undefined) {
    const path = join(store.paths.requestsDir, `${legacy}.json`);
    if (existsSync(path)) {
      return path;
    }
  }
  return join(store.paths.requestsDir, `${receiptStem(key)}.json`);
}

function writeRecord(path: string, record: RequestRecord): string {
  const text = `${dumpsJson(record)}\n`;
  writeDurable(path, text, { mode: 0o644 });
  return text;
}

function readReceipt(path: string): RequestRecord {
  return parseRequestReceipt(readFileSync(path, "utf8"), basename(path, ".json"));
}

function recordFiles(paths: BusPaths): string[] {
  return readdirSync(paths.requestsDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => join(paths.requestsDir, name));
}

async function withRequests<T>(store: RequestStore, fn: () => Promise<T> | T): Promise<T> {
  ensureDir(store.paths.requestsDir);
  // Persist the requests directory entry before acknowledging any captured receipt.
  fsyncDirectory(store.paths.dir);
  const lock = await holdLockAsync(store.paths.requestsLock);
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

/**
 * Capture the current local main HEAD. Repeating a key returns its existing receipt. A HEAD with
 * nothing new (already pushed) or whose gate already failed is refused.
 */
export function captureRequest(store: RequestStore, key: string): Promise<string> {
  ensureDir(store.paths.dir);
  return withRequests(store, async () => {
    const path = recordPath(store, key);
    try {
      return `${dumpsJson(readReceipt(path))}\n`;
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") {
        throw error;
      }
    }
    const head = await mainHead(store.exec, store.repo, store.main);
    const skip = skipReason(store.paths, head);
    if (skip === "pushed") {
      throw new RequestError(`main ${head} is already pushed; nothing new to deliver`);
    }
    if (skip === "gate-failed") {
      throw new RequestError(`the gate already failed for main ${head}; merge a fix first`);
    }
    return writeRecord(path, { head, key, state: "pending" });
  });
}

/** The pending record started, or undefined when it is not pending. */
export function startedRecord(record: RequestRecord): RequestRecord | undefined {
  return record.state === "pending" ? { ...record, state: "started" } : undefined;
}

/** The started record interrupted, or undefined when it is not started. */
export function interruptedRecord(record: RequestRecord): RequestRecord | undefined {
  return record.state === "started" ? { ...record, state: "interrupted" } : undefined;
}

/** The record rejected because main moved from its captured HEAD, or undefined when it matches. */
export function rejectedRecord(head: string, record: RequestRecord): RequestRecord | undefined {
  return head === record.head
    ? undefined
    : { ...record, reason: "main moved since the request", state: "rejected" };
}

/** The started record finished with the delivery's exit, or undefined when it is not started. */
export function finishedRecord(exit: number, record: RequestRecord): RequestRecord | undefined {
  return record.state === "started"
    ? {
        ...record,
        completion: "delivery flow only; consult exact-commit CI and deployment state",
        delivery_exit: exit,
        state: "finished",
      }
    : undefined;
}

/** Whether a request receipt is pending; read without the lock, since claiming re-reads under it. */
export function hasPendingRequest(paths: BusPaths): boolean {
  try {
    return recordFiles(paths).some((path) => readReceipt(path).state === "pending");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Receipts with their paths, ordered by key. */
function receiptsByKey(paths: BusPaths): { path: string; record: RequestRecord }[] {
  return recordFiles(paths)
    .map((path) => ({ path, record: readReceipt(path) }))
    .sort((a, b) => (a.record.key < b.record.key ? -1 : a.record.key > b.record.key ? 1 : 0));
}

/** Mark the first pending request by key started and return its key. */
export function claimRequest(store: RequestStore): Promise<string | undefined> {
  return withRequests(store, () => {
    for (const { path, record } of receiptsByKey(store.paths)) {
      const started = startedRecord(record);
      if (started !== undefined) {
        writeRecord(path, started);
        return started.key;
      }
    }
    return undefined;
  });
}

/** A request left started by a stopped runner becomes interrupted and is never resumed. */
export function recoverRequests(store: RequestStore): Promise<void> {
  return withRequests(store, () => {
    for (const { path, record } of receiptsByKey(store.paths)) {
      const interrupted = interruptedRecord(record);
      if (interrupted !== undefined) {
        writeRecord(path, interrupted);
      }
    }
  });
}

/** Called under departure.lock with the exact main SHA selected for this delivery. */
export function validateRequest(store: RequestStore, key: string, head: string): Promise<boolean> {
  return withRequests(store, () => {
    const path = recordPath(store, key);
    const rejected = rejectedRecord(head, readReceipt(path));
    if (rejected !== undefined) {
      writeRecord(path, rejected);
    }
    return rejected === undefined;
  });
}

export function finishRequest(store: RequestStore, key: string, exit: number): Promise<void> {
  return withRequests(store, () => {
    const path = recordPath(store, key);
    const finished = finishedRecord(exit, readReceipt(path));
    if (finished !== undefined) {
      writeRecord(path, finished);
    }
  });
}
