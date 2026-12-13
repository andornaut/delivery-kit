// Durable operator-authorized one-off request receipts. A request departs the local main HEAD
// it captured, under the same rules as a scheduled departure; it never admits queue entries.
// Mutations hold requests/requests.lock.
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { fsyncDirectory, writeDurable } from "../../lib/durable.ts";
import type { Exec } from "../../lib/exec.ts";
import { ensureDir, errnoCode } from "../../lib/files.ts";
import { dumpsJson } from "../../lib/json.ts";
import { holdLockAsync } from "../../lib/lock.ts";
import type { BusPaths } from "../../state/paths.ts";
import {
  parseRequestReceipt,
  REQUEST_ID_PATTERN,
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

function recordPath(store: RequestStore, id: string): string {
  if (!REQUEST_ID_PATTERN.test(id)) {
    throw new RequestError("request ID must be 1-64 ASCII letters, digits, underscores or hyphens");
  }
  return join(store.paths.requestsDir, `${id}.json`);
}

function writeRecord(path: string, record: RequestRecord): string {
  const text = `${dumpsJson(record)}\n`;
  writeDurable(path, text, { mode: 0o644 });
  return text;
}

function readReceipt(path: string): { record: RequestRecord; text: string } {
  const text = readFileSync(path, "utf8");
  return { record: parseRequestReceipt(text, basename(path, ".json")), text };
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
 * Capture the current local main HEAD. Repeating an ID returns its existing receipt text. A HEAD
 * with nothing new (already pushed) or whose gate already failed is refused.
 */
export function captureRequest(store: RequestStore, id: string): Promise<string> {
  ensureDir(store.paths.dir);
  return withRequests(store, async () => {
    const path = recordPath(store, id);
    try {
      return readReceipt(path).text;
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") {
        throw error;
      }
    }
    const head = await mainHead(store.exec, store.repo, store.main);
    const skip = skipReason(store.paths, head);
    if (skip === "pushed") {
      throw new RequestError(`main ${head} is already pushed; nothing new to depart`);
    }
    if (skip === "gate-failed") {
      throw new RequestError(`the gate already failed for main ${head}; merge a fix first`);
    }
    return writeRecord(path, { head, id, state: "pending" });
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

/** The started record finished with the departure's exit, or undefined when it is not started. */
export function finishedRecord(exit: number, record: RequestRecord): RequestRecord | undefined {
  return record.state === "started"
    ? {
        ...record,
        completion: "departure flow only; consult exact-commit CI and deployment state",
        departure_exit: exit,
        state: "finished",
      }
    : undefined;
}

/** Whether a request receipt is pending; read without the lock, since claiming re-reads under it. */
export function hasPendingRequest(paths: BusPaths): boolean {
  try {
    return recordFiles(paths).some((path) => readReceipt(path).record.state === "pending");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Mark the first pending request started and return its ID. */
export function claimRequest(store: RequestStore): Promise<string | undefined> {
  return withRequests(store, () => {
    for (const path of recordFiles(store.paths).sort()) {
      const started = startedRecord(readReceipt(path).record);
      if (started !== undefined) {
        writeRecord(path, started);
        return started.id;
      }
    }
    return undefined;
  });
}

/** A request left started by a stopped runner becomes interrupted and is never resumed. */
export function recoverRequests(store: RequestStore): Promise<void> {
  return withRequests(store, () => {
    for (const path of recordFiles(store.paths).sort()) {
      const interrupted = interruptedRecord(readReceipt(path).record);
      if (interrupted !== undefined) {
        writeRecord(path, interrupted);
      }
    }
  });
}

/** Called under departure.lock with the exact main SHA selected for this departure. */
export function validateRequest(store: RequestStore, id: string, head: string): Promise<boolean> {
  return withRequests(store, () => {
    const path = recordPath(store, id);
    const rejected = rejectedRecord(head, readReceipt(path).record);
    if (rejected !== undefined) {
      writeRecord(path, rejected);
    }
    return rejected === undefined;
  });
}

export function finishRequest(store: RequestStore, id: string, exit: number): Promise<void> {
  return withRequests(store, () => {
    const path = recordPath(store, id);
    const finished = finishedRecord(exit, readReceipt(path).record);
    if (finished !== undefined) {
      writeRecord(path, finished);
    }
  });
}
