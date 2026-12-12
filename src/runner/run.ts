// The resident runner for one game: singleton locks, identity, the serialized scheduled and
// requested departure loop, the 60 s observer, the 1800 s resource sampler and the
// in-runner CI watches. Events are appended to bus/events.jsonl (state/eventlog.ts); scheduled
// reviews and event ingest go through the coordinator CLI seam (seam/coordinator.ts). No timer
// outlives the process.
import { realpathSync } from "node:fs";
import { dirname } from "node:path";

import { VERSION } from "../compatibility.ts";
import { ensureDir, readText } from "../lib/files.ts";
import { holdLock, LockBusy, type LockHandle } from "../lib/lock.ts";
import { readIdentity, recordIdentity } from "../state/identity.ts";
import { legacyOutboxIssue } from "../state/paths.ts";
import {
  deliveryInstallation,
  loadedIdentity,
  type PinIdentity,
  pinMismatch,
  recordPin,
} from "../state/pin.ts";
import type { BusContext } from "./context.ts";
import { departureLoop } from "./departure/loop.ts";
import { observer } from "./observation/observer.ts";
import { sampleResources } from "./observation/resources.ts";
import { CiTasks } from "./post-push/ci-tasks.ts";
import { bindDeliveryRunner, settleDeliveryRunner, unbindDeliveryRunner } from "./session.ts";

/** Compare the loaded package with the installed one; log each mismatch, report each new one. */
function pinGuard(context: BusContext, loaded: PinIdentity): () => void {
  let reported: string | undefined;
  return () => {
    const mismatch = pinMismatch(
      loaded,
      deliveryInstallation(context.layout.root, context.game.repo).identity,
    );
    if (mismatch === undefined) {
      return;
    }
    context.log(mismatch.logLine);
    if (reported !== mismatch.key) {
      reported = mismatch.key;
      context.events.emit("pin-mismatch", mismatch.key, mismatch.detail);
    }
  };
}

export class RunnerRefused extends Error {}

interface RunnerOptions {
  /** Recheck app-mode authority before claiming a request or admitting a scheduled slot. */
  readonly authorizeDeparture?: () => void | Promise<void>;
  /** Synchronous incarnation fence, checked immediately before admission. */
  readonly allowDeparture?: () => boolean;
  /** The loaded bundle, for the pin guard; defaults to the running script. */
  readonly cliPath?: string;
  /** Stop new observation passes after the host seals an idle drain. */
  readonly allowObservation?: () => boolean;
  /** Bind an in-process host to the exact resident after writing its identity and pin. */
  readonly onStarted?: (resident: ResidentIdentity) => void;
  readonly signal: AbortSignal;
}

export interface ResidentIdentity {
  readonly pid: number;
  readonly token: string;
  readonly stateDir: string;
  readonly installation: PinIdentity;
  readonly settled: () => boolean;
  /** Refuse entry or receipt if this incarnation no longer owns the resident. */
  readonly assertCurrent: () => void;
}

function holdSingleton(context: BusContext): LockHandle[] {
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
    take(context.paths.runnerLock, "a runner is already active");
    take(context.paths.loopLock, "another scheduled loop is already running");
  } catch (error) {
    for (const lock of held) {
      lock.release();
    }
    throw error;
  }
  return held;
}

/** Hold the singleton locks, record identity and pin, then run until aborted. */
export async function runRunner(
  options: RunnerOptions,
  makeContext: (startCi: (sha: string) => void, signal: AbortSignal) => BusContext,
): Promise<void> {
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal]);
  const tasks = new CiTasks(signal);
  const context: BusContext = makeContext((sha) => tasks.start(context, sha), signal);
  const legacy = legacyOutboxIssue(context.paths);
  if (legacy !== undefined) {
    throw new RunnerRefused(legacy.detail);
  }
  const cliPath = options.cliPath ?? realpathSync(process.argv[1] ?? "");
  const toolRoot = dirname(dirname(cliPath));
  const installation = deliveryInstallation(context.layout.root, context.game.repo);
  const startup = loadedIdentity(context.game.repo, VERSION, cliPath);
  const loaded = installation.archive
    ? { ...startup, integrity: installation.identity.integrity }
    : startup;
  if (
    installation.archive &&
    (realpathSync(cliPath) !== installation.cliPath ||
      loaded.cliSha256 === null ||
      loaded.sourceCommit !== installation.identity.sourceCommit ||
      pinMismatch(loaded, installation.identity) !== undefined)
  ) {
    throw new RunnerRefused("loaded Delivery Kit does not match the selected workspace archive");
  }
  ensureDir(context.paths.dir);
  const locks = holdSingleton(context);
  let failed = false;
  let residentActive = true;
  let observing = false;
  let probing = true;
  try {
    // Before any append: torn-tail repair and dedupe rebuild.
    context.events.open();
    let runnerToken: string | undefined;
    try {
      const identity = recordIdentity(context.paths, {
        cliSha256: loaded.cliSha256,
        config: context.game.configFile,
        pid: process.pid,
        sourceCommit: loaded.sourceCommit,
        toolRoot,
        version: VERSION,
      });
      runnerToken = typeof identity.token === "string" ? identity.token : undefined;
    } catch (error) {
      context.log(
        `bus: runner identity record unavailable; status reports it unattested (${String(error)})`,
      );
    }
    bindDeliveryRunner(context, runnerToken);
    recordPin(
      context.paths.runnerJson,
      { cliPath, pid: process.pid, startedAt: context.clock.now() },
      loaded,
    );
    if (options.onStarted !== undefined) {
      if (runnerToken === undefined || signal.aborted) {
        throw new RunnerRefused("cannot bind the resident without a current runner identity");
      }
      const token = runnerToken;
      const assertCurrent = (): void => {
        const identity = readIdentity(context.paths);
        if (
          !residentActive ||
          identity === null ||
          identity === "unreadable" ||
          identity.pid !== process.pid ||
          identity.state_dir !== context.paths.dir ||
          identity.token !== token ||
          identity.cli_sha256 !== loaded.cliSha256 ||
          readText(context.paths.runnerLock)?.trim() !== token
        ) {
          throw new RunnerRefused("resident identity no longer matches this incarnation");
        }
      };
      assertCurrent();
      options.onStarted({
        assertCurrent,
        installation: loaded,
        pid: process.pid,
        settled: () => !observing && !probing && tasks.idle,
        stateDir: context.paths.dir,
        token,
      });
    }
    const guard = pinGuard(context, loaded);
    tasks.resume(context);
    // The seam never delays startup or a departure: the probe logs the CLI identity early, and
    // runner.started carries it once the probe settles.
    signal.addEventListener("abort", () => context.coordinator.stop(), { once: true });
    const startedKey = runnerToken ?? `${process.pid}:${context.clock.now()}`;
    const background = [
      context.coordinator
        .probe(signal)
        .then((cli) =>
          context.events.started(startedKey, {
            cliSha256: loaded.cliSha256,
            coordinationKitVersion: cli?.version ?? null,
            deliveryKitVersion: VERSION,
            distSha256: cli?.distSha256 ?? null,
            token: runnerToken ?? null,
          }),
        )
        .finally(() => {
          probing = false;
        }),
      sampleResources(context, signal),
      observer(
        context,
        signal,
        () => {
          tasks.refresh(context);
          tasks.observeDeployment(context);
        },
        options.allowObservation,
        (active) => {
          observing = active;
        },
      ),
    ];
    let backgroundFailure: PromiseRejectedResult | undefined;
    try {
      await departureLoop(
        context,
        guard,
        async () => {
          await options.authorizeDeparture?.();
          const current = deliveryInstallation(context.layout.root, context.game.repo);
          if (
            (installation.archive || current.archive) &&
            (!current.archive ||
              current.cliPath !== installation.cliPath ||
              current.identity.sourceCommit !== loaded.sourceCommit ||
              pinMismatch(loaded, current.identity) !== undefined)
          ) {
            throw new RunnerRefused("workspace archive selection changed; replace the idle runner");
          }
        },
        signal,
        options.allowDeparture,
      );
    } finally {
      stop.abort();
      context.coordinator.stop();
      const drained = await Promise.allSettled([
        ...background,
        tasks.drain(),
        context.coordinator.drain(),
      ]);
      backgroundFailure = drained.find((result) => result.status === "rejected");
    }
    if (backgroundFailure !== undefined) {
      throw backgroundFailure.reason;
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    residentActive = false;
    stop.abort();
    settleDeliveryRunner(context, failed ? "failed" : "stopped");
    unbindDeliveryRunner(context);
    for (const lock of locks.reverse()) {
      lock.release();
    }
  }
}
