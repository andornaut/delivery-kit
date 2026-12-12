// Everything a bus mechanism needs: the resolved game, its configuration, its state paths
// and the injectable process, clock, event, coordinator seam and log dependencies.
import { appendFileSync } from "node:fs";
import { loadavg } from "node:os";

import { type Clock, systemClock } from "../lib/clock.ts";
import { type Exec, spawnExec } from "../lib/exec.ts";
import type { ProjectConfig } from "../lib/project-config.ts";
import { type Coordinator, CoordinatorCli, type CoordinatorDispatch } from "../seam/coordinator.ts";
import { EventLog } from "../state/eventlog.ts";
import { type EventType, type RunnerStarted, startedDetail } from "../state/events.ts";
import { type BusPaths, busPaths } from "../state/paths.ts";

export interface Events {
  /** Prepare the log at runner start: torn-tail repair, dedupe rebuild, legacy outbox import. */
  open(): void;
  /** Append one event at most once per (type, key) and request an ingest. */
  emit(type: EventType, key: string, message: string, sha?: string): void;
  /** Append `runner.started` for this start, keyed by the runner token. */
  started(key: string, started: RunnerStarted): void;
  /** Request a `coordination-kit events ingest`. */
  ingest(): void;
}

/** A game's configuration with the schedule timezone resolved from config.json when omitted. */
type BusConfig = ProjectConfig & {
  readonly schedule: ProjectConfig["schedule"] & { readonly timezone: string };
};

/** Resolved workspace inputs consumed by the delivery runner. */
interface DeliveryWorkspace {
  readonly root: string;
  readonly mode: "legacy" | "app" | "standalone" | "delivery" | "adapter";
  readonly adapterPath?: string;
  readonly legacyWire?: boolean;
  readonly config: {
    readonly timezone: string;
    readonly wakeMinutes: readonly number[];
  };
}

/** Resolved application paths and display identity consumed by delivery. */
interface DeliveryApplication {
  readonly id: string;
  readonly name: string;
  readonly repo: string;
  readonly configFile: string;
  readonly busDir: string;
}

export interface BusContext {
  readonly layout: DeliveryWorkspace;
  readonly game: DeliveryApplication;
  readonly config: BusConfig;
  readonly paths: BusPaths;
  readonly exec: Exec;
  readonly clock: Clock;
  readonly events: Events;
  /** The coordinator-installed coordination-kit CLI: scheduled reviews and event delivery. */
  readonly coordinator: Coordinator;
  /** One runner log line; the runner appends it to bus/runner.log. */
  readonly log: (line: string) => void;
  /** `<remote>/<main>`, the integration base. */
  readonly base: string;
  /** Load average source, injectable for tests. */
  readonly loadAverage: () => number;
  /** The resident's shutdown signal for independently grouped transports. */
  readonly signal?: AbortSignal;
  /** Start the in-runner CI watch for a pushed SHA. */
  readonly startCi: (sha: string) => void;
}

/**
 * Events appended to bus/events.jsonl and ingested by the coordinator CLI. A failed append is
 * logged and never stops a departure; every appended event requests an ingest. The detail keeps
 * the operator-facing `<game name> bus: ` prefix.
 */
function busEvents(
  log: EventLog,
  options: { readonly coordinator: Coordinator; readonly gameName: string },
): Events {
  return {
    emit(type, key, message, sha) {
      if (log.append(type, key, `${options.gameName} bus: ${message}`, sha)) {
        this.ingest();
      }
    },
    ingest() {
      options.coordinator.ingest();
    },
    open() {
      log.open();
    },
    started(key, started) {
      if (log.append("runner.started", key, startedDetail(started))) {
        this.ingest();
      }
    },
  };
}

function fileLog(path: string): (line: string) => void {
  return (line) => appendFileSync(path, `${line}\n`, { mode: 0o600 });
}

const NO_COORDINATOR: Coordinator = {
  async drain() {},
  ingest() {},
  async probe() {
    return undefined;
  },
  async review() {
    return { claimed: false, why: "no coordinator configured" };
  },
  stop() {},
};

interface ContextOptions {
  readonly exec?: Exec;
  readonly clock?: Clock;
  readonly events?: Events;
  readonly coordinator?: Coordinator;
  readonly coordinatorDispatch?: CoordinatorDispatch;
  /** The seam's spawn deadline; tests shorten it. */
  readonly seamTimeoutMs?: number;
  readonly log?: (line: string) => void;
  readonly loadAverage?: () => number;
  readonly startCi?: (sha: string) => void;
  readonly signal?: AbortSignal;
}

export function busContext(
  options: ContextOptions,
  layout: DeliveryWorkspace,
  game: DeliveryApplication,
  config: ProjectConfig,
): BusContext {
  const paths = busPaths(game.busDir);
  const log = options.log ?? fileLog(paths.runnerLog);
  const schedule = {
    ...config.schedule,
    timezone: config.schedule.timezone ?? layout.config.timezone,
  };
  const clock = options.clock ?? systemClock;
  const appMode =
    layout.mode === "app" ||
    layout.mode === "delivery" ||
    (layout.mode === "adapter" && layout.legacyWire !== true);
  const coordinator =
    options.coordinator ??
    (layout.mode === "delivery"
      ? NO_COORDINATOR
      : new CoordinatorCli({
          appMode,
          ...(layout.adapterPath === undefined ? {} : { cliPath: layout.adapterPath }),
          ...(options.coordinatorDispatch === undefined
            ? {}
            : { dispatch: options.coordinatorDispatch }),
          game: game.id,
          log,
          now: () => clock.now(),
          root: layout.root,
          seamFile: paths.seam,
          timezone: layout.config.timezone,
          ...(options.seamTimeoutMs === undefined ? {} : { timeoutMs: options.seamTimeoutMs }),
        }));
  return {
    base: `${config.git.remote}/${config.git.main}`,
    clock,
    config: { ...config, schedule },
    coordinator,
    events:
      options.events ??
      busEvents(
        new EventLog({
          appMode,
          game: game.id,
          log,
          now: () => clock.now(),
          paths,
          repo: game.repo,
        }),
        { coordinator, gameName: game.name },
      ),
    exec: options.exec ?? spawnExec,
    game,
    layout,
    loadAverage: options.loadAverage ?? defaultLoad,
    log,
    paths,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    startCi: options.startCi ?? ((sha) => log(`bus: no CI watcher in this process for ${sha}`)),
  };
}

// The one-minute load average from /proc/loadavg.
function defaultLoad(): number {
  return loadavg()[0] ?? 0;
}
