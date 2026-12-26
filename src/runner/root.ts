// The root runner: one process per Coordination Kit root. It holds the root's runner.lock
// in `<root>/.delivery-kit/`, records its identity there, and hosts one project runner
// (runner/run.ts) per delivery project in-process, each with its own bus, locks, receipts, control,
// outbox and messages. A project whose configuration fails to load, or whose runner stops, is logged
// and leaves the other projects running; once no project runner is left, the root runner stops too. The
// project set is read once, at startup.
import { realpathSync } from "node:fs";
import { availableParallelism } from "node:os";

import { VERSION } from "../compatibility.ts";
import { ensureDir } from "../lib/files.ts";
import { type DeliveryProject, loadProject, type ProjectLocation } from "../lib/project.ts";
import type { ProjectConfig } from "../lib/project-config.ts";
import { errorMessage } from "../lib/values.ts";
import { recordIdentity } from "../state/identity.ts";
import type { BusPaths } from "../state/paths.ts";
import { loadedIdentity, toolRootOf } from "../state/pin.ts";
import { type BusContext, fileLog } from "./context.ts";
import { holdSingleton, runRunner } from "./run.ts";

/** Every project runner stopped, or none started, without a shutdown request. */
export class RootStopped extends Error {
  constructor(failures: readonly { readonly id: string; readonly error: unknown }[]) {
    const detail = failures.map(({ error, id }) => `${id}: ${errorMessage(error)}`).join("; ");
    super(`no delivery project is running${detail === "" ? "" : `: ${detail}`}`);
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
   * The CPU count an omitted loadLimit doubles, read when the projects load; defaults to
   * os.availableParallelism().
   */
  readonly cpus?: () => number;
}

/** Each project runner's context, built from its loaded configuration. */
export type ProjectContext = (
  project: DeliveryProject,
  config: ProjectConfig,
  startCi: (sha: string) => void,
  signal: AbortSignal,
) => BusContext;

/**
 * Hold the root lock, record the root identity, then run every delivery project until aborted. Throws
 * RootStopped when no project runner is left before the abort.
 */
export async function runRoot(
  options: RootOptions,
  paths: BusPaths,
  projects: readonly ProjectLocation[],
  makeContext: ProjectContext,
): Promise<void> {
  ensureDir(paths.dir);
  const log = options.log ?? fileLog(paths.runnerLog);
  const lock = holdSingleton(paths, "a runner is already active for this Coordination Kit root");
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
    const ids = projects.map((project) => project.id).join(", ") || "none";
    log(`bus: root runner ${VERSION} started; delivery projects: ${ids}`);
    const failures: { id: string; error: unknown }[] = [];
    const cpus = (options.cpus ?? availableParallelism)();
    const running = projects.flatMap((location) => {
      let loadedProject: ReturnType<typeof loadProject>;
      try {
        loadedProject = loadProject(cpus, location);
      } catch (error) {
        log(`bus: ${location.id}: not started: ${errorMessage(error)}`);
        failures.push({ error, id: location.id });
        return [];
      }
      const { config, project } = loadedProject;
      return [
        runRunner({ cliPath, signal: options.signal }, (startCi, signal) =>
          makeContext(project, config, startCi, signal),
        ).then(
          () => log(`bus: ${project.id}: stopped`),
          (error: unknown) => {
            log(`bus: ${project.id}: runner stopped: ${errorMessage(error)}`);
            failures.push({ error, id: project.id });
          },
        ),
      ];
    });
    await Promise.all(running);
    if (!options.signal.aborted) {
      throw new RootStopped(failures);
    }
  } finally {
    lock.release();
  }
}
