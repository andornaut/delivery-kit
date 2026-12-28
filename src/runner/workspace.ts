// The workspace runner: one process per workspace. It holds the workspace's runner.lock
// in `<workspace>/.delivery-kit/`, records its identity there, and hosts one project runner
// (runner/run.ts) per delivery project in-process, each with its own bus, locks, receipts, control,
// outbox and messages. A project whose configuration fails to load, or whose runner stops, is logged
// and leaves the other projects running; once no project runner is left, the workspace runner stops too. The
// project set is read once, at startup.
import { realpathSync } from "node:fs";

import { VERSION } from "../compatibility.ts";
import { ensureDir } from "../lib/files.ts";
import { fileLog, type Log } from "../lib/log.ts";
import { nameOf } from "../lib/problems.ts";
import { type DeliveryProject, loadProject, type ProjectLocation } from "../lib/project.ts";
import type { ProjectConfig } from "../lib/project-config.ts";
import { errorMessage } from "../lib/values.ts";
import { recordIdentity } from "../state/identity.ts";
import type { BusPaths } from "../state/paths.ts";
import { loadedIdentity, toolRootOf } from "../state/pin.ts";
import type { BusContext } from "./context.ts";
import { holdSingleton, RunnerRefused, runRunner } from "./run.ts";

/** Every project runner stopped, or none started, without a shutdown request. */
export class WorkspaceStopped extends Error {
  constructor(failures: readonly { readonly id: string; readonly error: unknown }[]) {
    const detail = failures.map(({ error, id }) => `${id}: ${errorMessage(error)}`).join("; ");
    super(`no delivery project is running${detail === "" ? "" : `: ${detail}`}`);
  }
}

interface WorkspaceOptions {
  /** The folder of the workspace, which the log names. */
  readonly workspace: string;
  /** The shutdown signal; its reason names the process signal that asked for it. */
  readonly signal: AbortSignal;
  /** The loaded bundle, recorded in runner.json; defaults to the running script. */
  readonly cliPath?: string;
  /** The workspace runner's log, about one project if given; defaults to runner.log in the workspace state. */
  readonly log?: (project?: string) => Log;
  /** The `--notify` addresses, recorded in runner.json. */
  readonly notify?: readonly string[];
}

/** Each project runner's context, built from its loaded configuration. */
type ProjectContext = (
  project: DeliveryProject,
  config: ProjectConfig,
  startCi: (sha: string) => void,
  signal: AbortSignal,
) => BusContext;

/**
 * Hold the workspace lock, record the workspace identity, then run every delivery project until aborted. Throws
 * WorkspaceStopped when no project runner is left before the abort.
 */
export async function runWorkspace(
  options: WorkspaceOptions,
  paths: BusPaths,
  projects: readonly ProjectLocation[],
  makeContext: ProjectContext,
): Promise<void> {
  ensureDir(paths.dir);
  const logOf = options.log ?? ((project) => fileLog(paths.runnerLog, project));
  const log = logOf();
  const stopping = (): void => log(`stopping: ${String(options.signal.reason)}`);
  const lock = holdSingleton(paths, "a runner is already active");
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
        `runner record not written: ${errorMessage(error)}; status reports the runner as unattested`,
        "warning",
      );
    }
    const ids = projects.map((project) => project.id).join(", ");
    log(
      `started ${VERSION} for ${nameOf(options.workspace)}: ${ids === "" ? "no projects" : `projects ${ids}`}`,
    );
    if (options.signal.aborted) {
      stopping();
    } else {
      options.signal.addEventListener("abort", stopping, { once: true });
    }
    const failures: { id: string; error: unknown }[] = [];
    const running = projects.flatMap((location) => {
      let loadedProject: ReturnType<typeof loadProject>;
      try {
        loadedProject = loadProject(location);
      } catch (error) {
        logOf(location.id)(`not started: ${errorMessage(error)}`, "error");
        failures.push({ error, id: location.id });
        return [];
      }
      const { config, project } = loadedProject;
      return [
        runRunner({ cliPath, signal: options.signal }, (startCi, signal) =>
          makeContext(project, config, startCi, signal),
        ).catch((error: unknown) => {
          const what = error instanceof RunnerRefused ? "not started" : "stopped";
          logOf(project.id)(`${what}: ${errorMessage(error)}`, "error");
          failures.push({ error, id: project.id });
        }),
      ];
    });
    await Promise.all(running);
    if (!options.signal.aborted) {
      log("stopped: no delivery project is running", "error");
      throw new WorkspaceStopped(failures);
    }
    log("stopped");
  } finally {
    options.signal.removeEventListener("abort", stopping);
    lock.release();
  }
}
