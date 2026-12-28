// The delivery runner for one project, hosted in the root runner (runner/root.ts): the project's runner
// lock, identity, the serialized scheduled and requested delivery loop, the 60 s observer and the
// in-runner CI watches. Events are logged, and final results and failures become Coordination Kit
// messages (runner/messages.ts), whose send loop shutdown never waits for. No timer outlives the
// process.
import { VERSION } from "../compatibility.ts";
import { ensureDir } from "../lib/files.ts";
import { holdLock, LockBusy, type LockHandle } from "../lib/lock.ts";
import { errorMessage } from "../lib/values.ts";
import { recordIdentity } from "../state/identity.ts";
import type { BusPaths } from "../state/paths.ts";
import { loadedIdentity, toolRootOf } from "../state/pin.ts";
import type { BusContext } from "./context.ts";
import { deliveryLoop } from "./delivery/loop.ts";
import { observer } from "./observation/observer.ts";
import { CiTasks } from "./post-push/ci-tasks.ts";
import { dailyRetention } from "./retention.ts";
import { bindDeliveryRunner, settleDeliveryRunner, unbindDeliveryRunner } from "./session.ts";

export class RunnerRefused extends Error {}

interface RunnerOptions {
  /** The loaded bundle, recorded in runner.json. */
  readonly cliPath: string;
  readonly signal: AbortSignal;
}

/** Hold runner.lock, which admits one runner; a held lock throws RunnerRefused with `active`. */
export function holdSingleton(paths: BusPaths, active: string): LockHandle {
  try {
    // Opened without truncation, so a refused duplicate start leaves the holder's token intact.
    return holdLock(paths.runnerLock, { nonBlocking: true });
  } catch (error) {
    if (error instanceof LockBusy) {
      throw new RunnerRefused(active);
    }
    throw error;
  }
}

/** Hold runner.lock, write the runner record, then run until aborted. */
export async function runRunner(
  options: RunnerOptions,
  makeContext: (startCi: (sha: string) => void, signal: AbortSignal) => BusContext,
): Promise<void> {
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal]);
  const tasks = new CiTasks(signal);
  const context: BusContext = makeContext((sha) => tasks.start(context, sha), signal);
  const { cliPath } = options;
  const toolRoot = toolRootOf(cliPath);
  const loaded = loadedIdentity(VERSION, cliPath);
  ensureDir(context.paths.dir);
  const lock = holdSingleton(context.paths, "a runner is already active");
  let failed = false;
  try {
    // Before any event: start the send loop, which resumes pending messages.
    context.events.open();
    let runnerToken: string | undefined;
    try {
      const identity = recordIdentity(context.paths, {
        cliPath,
        cliSha256: loaded.cliSha256,
        config: context.project.configFile,
        pid: process.pid,
        sourceCommit: loaded.sourceCommit,
        toolRoot,
        version: VERSION,
      });
      runnerToken = typeof identity.token === "string" ? identity.token : undefined;
    } catch (error) {
      context.log(
        `bus: runner record unavailable: ${errorMessage(error)}; status reports it unattested`,
        "warning",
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
      await deliveryLoop(context, signal);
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
    lock.release();
  }
}
