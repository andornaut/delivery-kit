// Durable user-authorized one-off delivery request receipts. A request delivers the local main
// HEAD it captured, under the same rules as a scheduled delivery.
// Mutations hold requests/requests.lock.
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

import { fsyncDirectory, writeDurable } from "../../lib/durable.ts";
import { assertNotInterrupted, type Exec } from "../../lib/exec.ts";
import { ensureDir } from "../../lib/files.ts";
import { sortedJson } from "../../lib/json.ts";
import { holdLockAsync, lockHeld } from "../../lib/lock.ts";
import { Refusal } from "../../lib/problems.ts";
import { errnoCode, errorMessage } from "../../lib/values.ts";
import { type BusPaths, gateFailedFile } from "../../state/paths.ts";
import { readPushIntent } from "../../state/push-intent.ts";
import { parseRequestReceipt, type RequestRecord } from "../../state/request-receipts.ts";
import { skipReason } from "../../state/skip.ts";
import type { BusContext } from "../context.ts";
import { mainHead } from "../trunk.ts";

export interface RequestStore {
  readonly projectId: string;
  readonly exec: Exec;
  readonly paths: BusPaths;
  /** The canonical project checkout whose main HEAD is captured. */
  readonly repo: string;
  readonly main: string;
  readonly remote: string;
}

export function requestStore(context: BusContext): RequestStore {
  return {
    exec: context.exec,
    main: context.config.git.main,
    paths: context.paths,
    projectId: context.project.id,
    remote: context.config.git.remote,
    repo: context.project.repo,
  };
}

/** The receipt path for a commit. */
function recordPath(store: RequestStore, sha: string): string {
  return join(store.paths.requestsDir, `${sha}.json`);
}

function writeRecord(path: string, record: RequestRecord): string {
  const text = `${sortedJson(record)}\n`;
  writeDurable(path, text, { mode: 0o644 });
  return text;
}

/** The receipt at `path`. The error of an invalid one names the file, which nothing replaces. */
function readReceipt(path: string): RequestRecord {
  const text = readFileSync(path, "utf8");
  try {
    return parseRequestReceipt(text, basename(path, ".json"));
  } catch (error) {
    throw new Error(`${path}: ${errorMessage(error)}; repair or delete it`, { cause: error });
  }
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
 * Whether a receipt still leads to a delivery. One left started by a runner that is gone does not:
 * the next runner start marks it interrupted.
 */
function inProgress(store: RequestStore, { state }: RequestRecord): boolean {
  return state === "pending" || (state === "started" && lockHeld(store.paths.runnerLock));
}

/**
 * Whether `head` was pushed; the remote-tracking branch covers a push made without Delivery Kit.
 * After an interrupted push the answer is no, since only a delivery finishes recording that push.
 */
async function alreadyPushed(store: RequestStore, head: string): Promise<boolean> {
  if (readPushIntent(store.paths) !== undefined) {
    return false;
  }
  if (skipReason(store.paths, head) === "pushed") {
    return true;
  }
  const branch = `refs/remotes/${store.remote}/${store.main}`;
  const args = ["-C", store.repo, "merge-base", "--is-ancestor", head, branch];
  const found = await store.exec({ args, command: "git" });
  return assertNotInterrupted("git merge-base", found).status === 0;
}

/**
 * Request the delivery of the delivered branch's local HEAD and return its receipt. A request in
 * progress for that commit is joined; one that ended without shipping it becomes pending again. A
 * new request removes the commit's gate-failed record, so its gate runs again. A HEAD that is already
 * pushed is refused with `head-pushed`.
 */
export function captureRequest(store: RequestStore): Promise<string> {
  ensureDir(store.paths.dir);
  return withRequests(store, async () => {
    const head = await mainHead(store.exec, store.repo, store.main);
    if (await alreadyPushed(store, head)) {
      const reason = `main ${head} is already pushed; nothing new to deliver`;
      throw new Refusal("head-pushed", reason, { project: store.projectId, sha: head });
    }
    const path = recordPath(store, head);
    try {
      const record = readReceipt(path);
      if (inProgress(store, record)) {
        return `${sortedJson(record)}\n`;
      }
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") {
        throw error;
      }
    }
    rmSync(gateFailedFile(store.paths, head), { force: true });
    return writeRecord(path, { head, state: "pending" });
  });
}

interface Receipts {
  readonly records: readonly { readonly path: string; readonly record: RequestRecord }[];
  /** The first read error. Other receipts remain eligible for processing. */
  readonly error: unknown;
}

function receipts(paths: BusPaths): Receipts {
  const records: { path: string; record: RequestRecord }[] = [];
  let first: unknown;
  for (const path of recordFiles(paths)) {
    try {
      records.push({ path, record: readReceipt(path) });
    } catch (error) {
      first ??= error;
    }
  }
  return { error: first, records };
}

/**
 * Whether a request receipt is pending, and the error of one that cannot be read; read without the lock,
 * since claiming re-reads under it.
 */
export function pendingRequests(paths: BusPaths): {
  readonly error: unknown;
  readonly pending: boolean;
} {
  try {
    const { error, records } = receipts(paths);
    return { error, pending: records.some(({ record }) => record.state === "pending") };
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return { error: undefined, pending: false };
    }
    throw error;
  }
}

/**
 * Mark a pending request started and return its SHA. Their order does not matter: only a request
 * for the current HEAD is delivered.
 */
export function claimRequest(store: RequestStore): Promise<string | undefined> {
  return withRequests(store, () => {
    for (const { path, record } of receipts(store.paths).records) {
      if (record.state === "pending") {
        writeRecord(path, { ...record, state: "started" });
        return record.head;
      }
    }
    return undefined;
  });
}

/** A request left started by a stopped runner becomes interrupted and is never resumed. */
export function recoverRequests(store: RequestStore): Promise<void> {
  return withRequests(store, () => {
    for (const { path, record } of receipts(store.paths).records) {
      if (record.state === "started") {
        writeRecord(path, { ...record, state: "interrupted" });
      }
    }
  });
}

/** Reject the request for `sha`, which is no longer the delivered branch's HEAD. */
export function rejectRequest(store: RequestStore, sha: string): Promise<void> {
  return withRequests(store, () => {
    const path = recordPath(store, sha);
    const record = readReceipt(path);
    writeRecord(path, { ...record, reason: "main moved since the request", state: "rejected" });
  });
}

export function finishRequest(store: RequestStore, sha: string, exit: number): Promise<void> {
  return withRequests(store, () => {
    const path = recordPath(store, sha);
    const record = readReceipt(path);
    if (record.state === "started") {
      writeRecord(path, {
        ...record,
        delivery_exit: exit,
        state: "finished",
      });
    }
  });
}
