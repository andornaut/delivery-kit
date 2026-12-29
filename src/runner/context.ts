import { type Clock, systemClock } from "../lib/clock.ts";
import type { CoordinationKit } from "../lib/coordination.ts";
import { type Exec, spawnExec } from "../lib/exec.ts";
import { fileLog, type Log } from "../lib/log.ts";
import type { DeliveryProject } from "../lib/project.ts";
import type { ProjectConfig } from "../lib/project-config.ts";
import { Repeats } from "../lib/repeats.ts";
import { systemTimeZone } from "../lib/time.ts";
import type { EventType } from "../state/events.ts";
import { type BusPaths, busPaths } from "../state/paths.ts";
import { DeliveryMessages, type EventAbout, failureRecipients } from "./messages.ts";

export interface Events {
  /** Start sending pending messages at runner start. */
  open(): void;
  /**
   * True for a newly recorded event, not confirmation that its messages reached anyone.
   * A queue failure leaves the event eligible for retry.
   */
  emit(type: EventType, key: string, detail: string, about?: EventAbout): boolean;
}

/** The Coordination Kit that sends delivery messages, and the recipients after the project. */
interface MessageRouting {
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
  readonly log: Log;
  /** Repeated failures with the same cause drop to debug level. */
  readonly repeats: Repeats;
  /** Whether the workspace still lists the project at its checkout. Throws when it cannot tell. */
  readonly listed: () => boolean;
  /** The addresses that get failures. */
  readonly failuresTo: readonly string[];
  /** What delivers next, as the subject of a sentence: the schedule, or without one only a request. */
  readonly nextDelivery: string;
  /** The IANA time zone of scheduled minutes and report stamps: the system time zone. */
  readonly timezone: string;
  /** The resident's shutdown signal for independently grouped transports. */
  readonly signal?: AbortSignal;
  /** Start the in-runner CI watch for a pushed SHA. */
  readonly startCi: (sha: string) => void;
}

interface ContextOptions {
  readonly listed: () => boolean;
  readonly exec?: Exec;
  readonly clock?: Clock;
  /** The environment Coordination Kit children inherit, less session identity. */
  readonly env?: NodeJS.ProcessEnv;
  readonly events?: Events;
  /** Defaults to appending to runner.log in the bus. */
  readonly log?: Log;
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
  const log = options.log ?? fileLog(paths.runnerLog, project.id);
  const clock = options.clock ?? systemClock;
  const nextDelivery =
    config.cron === undefined ? `\`delivery ship ${project.id}\`` : "the next delivery";
  return {
    clock,
    config,
    events:
      options.events ??
      new DeliveryMessages({
        clock,
        env: options.env ?? process.env,
        kit: routing.kit,
        log,
        nextDelivery,
        notify: routing.notify,
        paths,
        projectId: project.id,
        repo: project.repo,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }),
    exec: options.exec ?? spawnExec,
    failuresTo: failureRecipients(project.id, routing.notify),
    listed: options.listed,
    log,
    nextDelivery,
    paths,
    project,
    repeats: new Repeats(log),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    startCi:
      options.startCi ??
      ((sha) => log(`CI of ${sha} not watched: this process has no CI watcher`, "warning")),
    timezone: options.timezone ?? systemTimeZone(),
  };
}
