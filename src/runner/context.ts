// Everything a bus mechanism needs: the resolved project, its configuration, its state paths
// and the injectable process, clock, event and log dependencies.
import { appendFileSync } from "node:fs";
import { loadavg } from "node:os";

import { type Clock, systemClock } from "../lib/clock.ts";
import type { CoordinationKit } from "../lib/coordination.ts";
import { type Exec, spawnExec } from "../lib/exec.ts";
import type { DeliveryProject } from "../lib/project.ts";
import type { ProjectConfig } from "../lib/project-config.ts";
import { systemTimeZone } from "../lib/time.ts";
import { errorMessage } from "../lib/values.ts";
import {
  type Audience,
  type EventType,
  type RunnerStarted,
  startedDetail,
} from "../state/events.ts";
import { type BusPaths, busPaths } from "../state/paths.ts";
import { DeliveryMessages } from "./messages.ts";

export interface Events {
  /** Start sending pending messages at runner start. */
  open(): void;
  /**
   * Record one event at most once per (type, key) for this runner, for the audience of its type
   * unless `audience` is given; false when it was not recorded.
   */
  emit(type: EventType, key: string, detail: string, sha?: string, audience?: Audience): boolean;
  /** Record `runner_started` for this start, keyed by the runner token. */
  started(key: string, started: RunnerStarted): void;
}

/** The Coordination Kit that sends delivery messages, and the recipients after the project. */
export interface MessageRouting {
  readonly kit: CoordinationKit;
  readonly notify: readonly string[];
}

export interface BusContext {
  readonly project: DeliveryProject;
  readonly config: ProjectConfig;
  readonly paths: BusPaths;
  readonly exec: Exec;
  readonly clock: Clock;
  readonly events: Events;
  /** One runner log line; the runner appends it to bus/runner.log. */
  readonly log: (line: string) => void;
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
 * Events logged and, by audience, sent as Coordination Kit messages. A failure is logged and never
 * stops a delivery.
 */
function busEvents(messages: DeliveryMessages): Events {
  return {
    emit(type, key, detail, sha, audience) {
      return messages.emit(type, key, detail, sha, audience);
    },
    open() {
      messages.open();
    },
    started(key, started) {
      messages.emit("runner_started", key, startedDetail(started));
    },
  };
}

/**
 * Append each line to the log at `path`. A line that cannot be written, as on a full disk, goes to
 * stderr instead of stopping the runner.
 */
export function fileLog(path: string): (line: string) => void {
  return (line) => {
    try {
      appendFileSync(path, `${line}\n`, { mode: 0o600 });
    } catch (error) {
      // console.error, unlike process.stderr.write, ignores a failed write.
      console.error(`bus: ${path} not written (${errorMessage(error)}): ${line}`);
    }
  };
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
  project: DeliveryProject,
  config: ProjectConfig,
): BusContext {
  const paths = busPaths(project.busDir);
  const log = options.log ?? fileLog(paths.runnerLog);
  const clock = options.clock ?? systemClock;
  return {
    clock,
    config,
    events:
      options.events ??
      busEvents(
        new DeliveryMessages({
          clock,
          env: options.env ?? process.env,
          kit: routing.kit,
          log,
          notify: routing.notify,
          paths,
          projectId: project.id,
          repo: project.repo,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        }),
      ),
    exec: options.exec ?? spawnExec,
    loadAverage: options.loadAverage ?? defaultLoad,
    log,
    paths,
    project,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    startCi: options.startCi ?? ((sha) => log(`bus: no CI watcher in this process for ${sha}`)),
    timezone: options.timezone ?? systemTimeZone(),
  };
}

// The one-minute load average from /proc/loadavg.
function defaultLoad(): number {
  return loadavg()[0] ?? 0;
}
