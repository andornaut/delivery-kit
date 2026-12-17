// Everything a bus mechanism needs: the resolved game, its configuration, its state paths
// and the injectable process, clock, event and log dependencies.
import { appendFileSync } from "node:fs";
import { loadavg } from "node:os";

import { type Clock, systemClock } from "../lib/clock.ts";
import type { CoordinationKit } from "../lib/coordination.ts";
import { type Exec, spawnExec } from "../lib/exec.ts";
import type { ProjectConfig } from "../lib/project-config.ts";
import { systemTimeZone } from "../lib/time.ts";
import { type EventType, type RunnerStarted, startedDetail } from "../state/events.ts";
import { type BusPaths, busPaths } from "../state/paths.ts";
import { DeliveryMessages } from "./messages.ts";

export interface Events {
  /** Start sending pending messages at runner start. */
  open(): void;
  /** Record one event at most once per (type, key) for this runner. */
  emit(type: EventType, key: string, message: string, sha?: string): void;
  /** Record `runner.started` for this start, keyed by the runner token. */
  started(key: string, started: RunnerStarted): void;
}

/** Resolved application paths and display identity consumed by delivery. */
interface DeliveryApplication {
  readonly id: string;
  readonly name: string;
  readonly repo: string;
  readonly configFile: string;
  readonly busDir: string;
}

/** The Coordination Kit that sends delivery messages, and the recipients after the app. */
export interface MessageRouting {
  readonly kit: CoordinationKit;
  readonly notify: readonly string[];
}

export interface BusContext {
  readonly game: DeliveryApplication;
  readonly config: ProjectConfig;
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
  /** The IANA time zone of scheduled minutes and log stamps: the system time zone. */
  readonly timezone: string;
  /** The resident's shutdown signal for independently grouped transports. */
  readonly signal?: AbortSignal;
  /** Start the in-runner CI watch for a pushed SHA. */
  readonly startCi: (sha: string) => void;
}

/**
 * Events sent as Coordination Kit messages. A failure is logged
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

export function fileLog(path: string): (line: string) => void {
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
  readonly timezone?: string;
}

export function busContext(
  options: ContextOptions,
  routing: MessageRouting,
  game: DeliveryApplication,
  config: ProjectConfig,
): BusContext {
  const paths = busPaths(game.busDir);
  const log = options.log ?? fileLog(paths.runnerLog);
  const clock = options.clock ?? systemClock;
  return {
    base: `${config.git.remote}/${config.git.main}`,
    clock,
    config,
    events:
      options.events ??
      busEvents(
        new DeliveryMessages({
          appId: game.id,
          clock,
          env: options.env ?? process.env,
          kit: routing.kit,
          log,
          notify: routing.notify,
          paths,
          repo: game.repo,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        }),
        game.name,
      ),
    exec: options.exec ?? spawnExec,
    game,
    loadAverage: options.loadAverage ?? defaultLoad,
    log,
    paths,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    startCi: options.startCi ?? ((sha) => log(`bus: no CI watcher in this process for ${sha}`)),
    timezone: options.timezone ?? systemTimeZone(),
  };
}

// The one-minute load average from /proc/loadavg.
function defaultLoad(): number {
  return loadavg()[0] ?? 0;
}
