// The delivery runner for one app, hosted in the root runner (runner/root.ts): the app's bus locks,
// identity, the serialized scheduled and requested departure loop, the 60 s observer and the
// in-runner CI watches. Events become Coordination Kit messages
// (runner/messages.ts), whose send loop shutdown never waits for. No timer outlives the process.
import { realpathSync } from "node:fs";

import { VERSION } from "../compatibility.ts";
import { ensureDir } from "../lib/files.ts";
import { holdLock, LockBusy, type LockHandle } from "../lib/lock.ts";
import { errorMessage } from "../lib/values.ts";
import { recordIdentity } from "../state/identity.ts";
import type { BusPaths } from "../state/paths.ts";
import { loadedIdentity, toolRootOf } from "../state/pin.ts";
import type { BusContext } from "./context.ts";
import { departureLoop } from "./departure/loop.ts";
import { observer } from "./observation/observer.ts";
import { CiTasks } from "./post-push/ci-tasks.ts";
import { dailyRetention } from "./retention.ts";
import { bindDeliveryRunner, settleDeliveryRunner, unbindDeliveryRunner } from "./session.ts";

export class RunnerRefused extends Error {}

interface RunnerOptions {
  /** The loaded bundle, recorded in runner.json; defaults to the running script. */
  readonly cliPath?: string;
  readonly signal: AbortSignal;
}

/** Hold runner.lock and loop.lock; a held lock throws RunnerRefused with `active`. */
export function holdSingleton(paths: BusPaths, active: string): LockHandle[] {
  const held: LockHandle[] = [];
  const take = (path: string, message: string): void => {
    try {
      held.push(holdLock(path, { nonBlocking: true }));
    } catch (error) {
      if (error instanceof LockBusy) {
        throw new RunnerRefused(message);
      }
      throw error;
    }
  };
  try {
    // Opened without truncation, so a refused duplicate start leaves the holder's token intact.
    take(paths.runnerLock, active);
    take(paths.loopLock, "another scheduled loop is already running");
  } catch (error) {
    for (const lock of held) {
      lock.release();
    }
    throw error;
  }
  return held;
}

/** Hold the singleton locks, write the runner record, then run until aborted. */
export async function runRunner(
  options: RunnerOptions,
  makeContext: (startCi: (sha: string) => void, signal: AbortSignal) => BusContext,
): Promise<void> {
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal]);
  const tasks = new CiTasks(signal);
  const context: BusContext = makeContext((sha) => tasks.start(context, sha), signal);
  const cliPath = options.cliPath ?? realpathSync(process.argv[1] ?? "");
  const toolRoot = toolRootOf(cliPath);
  const loaded = loadedIdentity(VERSION, cliPath);
  ensureDir(context.paths.dir);
  const locks = holdSingleton(context.paths, "a runner is already active");
  let failed = false;
  try {
    // Before any event: check Coordination Kit once and resume pending messages.
    context.events.open();
    let runnerToken: string | undefined;
    try {
      const identity = recordIdentity(context.paths, {
        cliPath,
        cliSha256: loaded.cliSha256,
        config: context.app.configFile,
        pid: process.pid,
        sourceCommit: loaded.sourceCommit,
        toolRoot,
        version: VERSION,
      });
      runnerToken = typeof identity.token === "string" ? identity.token : undefined;
    } catch (error) {
      context.log(
        `bus: runner record unavailable: ${errorMessage(error)}; status reports it unattested`,
      );
    }
    bindDeliveryRunner(context, runnerToken);
    tasks.resume(context);
    context.events.started(runnerToken ?? `${process.pid}:${context.clock.now()}`, {
      cliSha256: loaded.cliSha256,
      deliveryKitVersion: VERSION,
      token: runnerToken ?? null,
    });
    const prune = dailyRetention(context);
    const background = [
      observer(context, signal, () => {
        tasks.refresh(context);
        tasks.observeDeployment(context);
        tasks.recheck(context);
        prune();
      }),
    ];
    let backgroundFailure: PromiseRejectedResult | undefined;
    try {
      await departureLoop(context, signal);
    } finally {
      stop.abort();
      const drained = await Promise.allSettled([...background, tasks.drain()]);
      backgroundFailure = drained.find((result) => result.status === "rejected");
    }
    if (backgroundFailure !== undefined) {
      throw backgroundFailure.reason;
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    stop.abort();
    settleDeliveryRunner(context, failed ? "failed" : "stopped");
    unbindDeliveryRunner(context);
    for (const lock of locks.reverse()) {
      lock.release();
    }
  }
}
