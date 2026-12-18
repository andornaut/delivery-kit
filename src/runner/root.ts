// The root runner: one process per Coordination Kit root. It holds the root's runner.lock and
// loop.lock in `<root>/.delivery-kit/`, records its identity there, and hosts one app runner
// (runner/run.ts) per delivery app in-process, each with its own bus, locks, receipts, control,
// outbox and messages. An app whose configuration fails to load, or whose runner stops, is logged
// and leaves the other apps running; once no app runner is left, the root runner stops too. The
// app set is read once, at startup.
import { realpathSync } from "node:fs";
import { availableParallelism } from "node:os";

import { VERSION } from "../compatibility.ts";
import { type AppLocation, type DeliveryApp, loadApp } from "../lib/app.ts";
import { ensureDir } from "../lib/files.ts";
import type { ProjectConfig } from "../lib/project-config.ts";
import { errorMessage } from "../lib/values.ts";
import { recordIdentity } from "../state/identity.ts";
import { migrateLegacyBus } from "../state/migration.ts";
import type { BusPaths } from "../state/paths.ts";
import { loadedIdentity, toolRootOf } from "../state/pin.ts";
import { type BusContext, fileLog } from "./context.ts";
import { holdSingleton, RunnerRefused, runRunner } from "./run.ts";

/** Every app runner stopped, or none started, without a shutdown request. */
export class RootStopped extends Error {
  /** Every app was refused (a held lock, an unmigrated bus), not misconfigured. */
  readonly refused: boolean;

  constructor(failures: readonly { readonly id: string; readonly error: unknown }[]) {
    const detail = failures.map(({ error, id }) => `${id}: ${errorMessage(error)}`).join("; ");
    super(`no delivery app is running${detail === "" ? "" : `: ${detail}`}`);
    this.refused =
      failures.length > 0 && failures.every(({ error }) => error instanceof RunnerRefused);
  }
}

interface RootOptions {
  readonly signal: AbortSignal;
  /** The loaded bundle, recorded in runner.json; defaults to the running script. */
  readonly cliPath?: string;
  /** One root runner log line; defaults to appending to runner.log in the root state. */
  readonly log?: (line: string) => void;
  /** The `--notify` addresses, recorded in runner.json. */
  readonly notify?: readonly string[];
  /**
   * The CPU count an omitted loadLimit doubles, read when the apps load; defaults to
   * os.availableParallelism().
   */
  readonly cpus?: () => number;
}

/** Each app runner's context, built from its loaded configuration. */
export type AppContext = (
  app: DeliveryApp,
  config: ProjectConfig,
  startCi: (sha: string) => void,
  signal: AbortSignal,
) => BusContext;

/**
 * Hold the root locks, record the root identity, then run every delivery app until aborted. Throws
 * RootStopped when no app runner is left before the abort.
 */
export async function runRoot(
  options: RootOptions,
  paths: BusPaths,
  apps: readonly AppLocation[],
  makeContext: AppContext,
): Promise<void> {
  ensureDir(paths.dir);
  const log = options.log ?? fileLog(paths.runnerLog);
  const locks = holdSingleton(paths, "a runner is already active for this Coordination Kit root");
  try {
    const cliPath = options.cliPath ?? realpathSync(process.argv[1] ?? "");
    const loaded = loadedIdentity(VERSION, cliPath);
    try {
      recordIdentity(paths, {
        cliPath,
        cliSha256: loaded.cliSha256,
        config: null,
        notify: options.notify ?? [],
        pid: process.pid,
        sourceCommit: loaded.sourceCommit,
        toolRoot: toolRootOf(cliPath),
        version: VERSION,
      });
    } catch (error) {
      log(
        `bus: root runner record unavailable: ${errorMessage(error)}; status reports it unattested`,
      );
    }
    log(
      `bus: root runner ${VERSION} started; delivery apps: ${apps.map((app) => app.id).join(", ") || "none"}`,
    );
    // CLEANUP (added 2026-12-17): remove once every Delivery Kit root has started an 18.x runner,
    // which rewrites older control and request records here before any app runner reads them.
    for (const location of apps) {
      const { migrated, problems } = migrateLegacyBus(
        () => new Date().toISOString(),
        location.state,
      );
      for (const path of migrated) {
        log(`bus: ${location.id}: migrated ${path}`);
      }
      for (const problem of problems) {
        log(`bus: ${location.id}: ${problem}`);
      }
    }
    const failures: { id: string; error: unknown }[] = [];
    const cpus = (options.cpus ?? availableParallelism)();
    const running = apps.flatMap((location) => {
      let loadedApp: ReturnType<typeof loadApp>;
      try {
        loadedApp = loadApp(cpus, location);
      } catch (error) {
        log(`bus: ${location.id}: not started: ${errorMessage(error)}`);
        failures.push({ error, id: location.id });
        return [];
      }
      const { app, config } = loadedApp;
      return [
        runRunner({ cliPath, signal: options.signal }, (startCi, signal) =>
          makeContext(app, config, startCi, signal),
        ).then(
          () => log(`bus: ${app.id}: stopped`),
          (error: unknown) => {
            log(`bus: ${app.id}: runner stopped: ${errorMessage(error)}`);
            failures.push({ error, id: app.id });
          },
        ),
      ];
    });
    await Promise.all(running);
    if (!options.signal.aborted) {
      throw new RootStopped(failures);
    }
  } finally {
    for (const lock of locks.reverse()) {
      lock.release();
    }
  }
}
