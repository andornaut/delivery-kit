// Everything a bus mechanism needs: the resolved game, its configuration, its state paths
// and the injectable process, clock, event and log dependencies.
import { appendFileSync } from "node:fs";
import { loadavg } from "node:os";

import { type Clock, systemClock } from "../lib/clock.ts";
import { type Exec, spawnExec } from "../lib/exec.ts";
import type { ProjectConfig } from "../lib/project-config.ts";
import { appRecipients } from "../lib/workspace.ts";
import { type EventType, type RunnerStarted, startedDetail } from "../state/events.ts";
import { type BusPaths, busPaths } from "../state/paths.ts";
import { DeliveryMessages } from "./messages.ts";

export interface Events {
  /** Check Coordination Kit at runner start and start sending pending messages. */
  open(): void;
  /** Record one event at most once per (type, key) for this runner. */
  emit(type: EventType, key: string, message: string, sha?: string): void;
  /** Record `runner.started` for this start, keyed by the runner token. */
  started(key: string, started: RunnerStarted): void;
}

/** Application configuration with its resolved schedule timezone. */
type BusConfig = ProjectConfig & {
  readonly schedule: ProjectConfig["schedule"] & { readonly timezone: string };
};

/** Resolved workspace inputs consumed by the delivery runner. */
interface DeliveryWorkspace {
  readonly root: string;
  readonly config: { readonly notify?: readonly string[]; readonly timezone: string };
}

/** Resolved application paths and display identity consumed by delivery. */
interface DeliveryApplication {
  readonly id: string;
  readonly name: string;
  readonly repo: string;
  readonly configFile: string;
  readonly busDir: string;
  readonly notify?: readonly string[];
}

export interface BusContext {
  readonly layout: DeliveryWorkspace;
  readonly game: DeliveryApplication;
  readonly config: BusConfig;
  readonly paths: BusPaths;
  readonly exec: Exec;
  readonly clock: Clock;
  readonly events: Events;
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
 * Events sent as Coordination Kit messages, or logged when messaging is off. A failure is logged
 * and never stops a departure. The detail keeps the operator-facing `<game name> bus: ` prefix.
 */
function busEvents(messages: DeliveryMessages, gameName: string): Events {
  return {
    emit(type, key, message, sha) {
      messages.emit(type, key, `${gameName} bus: ${message}`, sha);
    },
    open() {
      messages.open();
    },
    started(key, started) {
      messages.emit("runner.started", key, startedDetail(started));
    },
  };
}

function fileLog(path: string): (line: string) => void {
  return (line) => appendFileSync(path, `${line}\n`, { mode: 0o600 });
}

interface ContextOptions {
  readonly exec?: Exec;
  readonly clock?: Clock;
  /** The environment Coordination Kit children inherit, less session identity. */
  readonly env?: NodeJS.ProcessEnv;
  readonly events?: Events;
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
  return {
    base: `${config.git.remote}/${config.git.main}`,
    clock,
    config: { ...config, schedule },
    events:
      options.events ??
      busEvents(
        new DeliveryMessages({
          appId: game.id,
          clock,
          env: options.env ?? process.env,
          log,
          notify: appRecipients(layout.config, game),
          paths,
          repo: game.repo,
          root: layout.root,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        }),
        game.name,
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
