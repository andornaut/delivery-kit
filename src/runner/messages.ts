// Final results and failures as Coordination Kit messages: a result that needs no action goes to
// the event's project without a wake, a failure that does also to every `--notify` address and with a
// wake, and any other event only to the log. Each is sent through the installed Coordination Kit
// CLI of the resolved workspace, once per address: `msg send --from delivery-kit --to ADDRESS --key KEY
// --body-file FILE --format json [--fyi]`. A bare `PROJECT` address reaches the project's default role.
// The runner records each message in the bus outbox first and a background loop sends it, retrying
// with bounded backoff. A usage error (exit 2) or refusal (exit 3) is permanent: the runner parks
// that message instead.
// Deliveries never wait for a send, and shutdown leaves pending messages for the next start.
import { spawn } from "node:child_process";

import type { Clock } from "../lib/clock.ts";
import {
  childEnv,
  type CoordinationKit,
  EXIT_REFUSED,
  firstLine,
  openCoordinationKit,
  refusalOf,
} from "../lib/coordination.ts";
import type { Log } from "../lib/log.ts";
import { nextTry, Repeats } from "../lib/repeats.ts";
import { errorMessage, isoSeconds, SHA_PATTERN } from "../lib/values.ts";
import { Completion } from "../state/completion.ts";
import {
  type Audience,
  EVENT_TYPES,
  eventId,
  eventLevel,
  eventLine,
  type EventLog,
  type EventType,
  messageKey,
  messageText,
} from "../state/events.ts";
import {
  enqueueMessage,
  type ParkCause,
  parkMessage,
  type PendingMessage,
  pendingMessages,
  removeMessage,
} from "../state/outbox.ts";
import type { BusPaths } from "../state/paths.ts";

/** The sender address of every delivery message. */
const SENDER = "delivery-kit";
export const RETRY_MIN_SECONDS = 5;
const RETRY_MAX_SECONDS = 300;
const SEND_TIMEOUT_MS = 60_000;
/** The `msg send` usage-error exit; a refusal exits EXIT_REFUSED. */
const EXIT_USAGE = 2;

/** A send Coordination Kit refused for good: retrying the same key cannot succeed. */
type Refusal = Omit<ParkCause, "at">;

/**
 * How one send ended: stored, already stored under its key, stopped by shutdown, failed for now
 * (retried) or refused for good (parked).
 */
export type SendOutcome =
  | "duplicate"
  | "interrupted"
  | "stored"
  | { readonly failed: string }
  | { readonly refused: Refusal };

export type Send = (message: PendingMessage, signal: AbortSignal) => Promise<SendOutcome>;

/** A bounded, printable first line of stderr for an operator record. */
function excerpt(stderr: string): string {
  return firstLine(stderr).replace(/[^\x20-\x7e]/gu, "?");
}

/**
 * Classify a finished `msg send`. Exit 0 is stored, or a duplicate when stdout says so. Exit 2
 * (usage) and 3 (refused) are permanent. Any other exit or a signal is transient.
 */
export function sendOutcome(result: {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}): SendOutcome {
  const { signal, status, stderr, stdout } = result;
  if (status === 0) {
    try {
      const report = JSON.parse(stdout) as { duplicate?: unknown } | null;
      return report?.duplicate === true ? "duplicate" : "stored";
    } catch {
      // Exit 0 is the success signal; the output only distinguishes a duplicate.
      return "stored";
    }
  }
  if (status === EXIT_USAGE || status === EXIT_REFUSED) {
    const error = status === EXIT_REFUSED ? (refusalOf(stderr)?.code ?? null) : null;
    return {
      refused: { error, exit: status, stderr: error === null ? excerpt(stderr) || null : null },
    };
  }
  const cause = firstLine(stderr);
  return { failed: `exit ${String(status ?? signal)}${cause ? `: ${cause}` : ""}` };
}

/** The code a parked message's log line names: the refusal's `error` code, or its exit. */
function refusalLabel(refusal: Refusal): string {
  return refusal.error ?? `exit ${String(refusal.exit)}`;
}

/**
 * Send one message with the running Node binary and the installed CLI, classified by
 * `sendOutcome`. A spawn failure is transient, and so is a refusal by an unsupported Coordination
 * Kit. A shutdown stops waiting and leaves the child to finish on its own.
 */
export function cliSend(context: {
  readonly cli: string;
  readonly env: NodeJS.ProcessEnv;
  readonly workspace: string;
}): Send {
  const { cli, env, workspace } = context;
  /**
   * A refusal by a Coordination Kit that this runner does not support, installed since it started
   * or half installed, says nothing about the message, so it is transient.
   */
  const classified = (outcome: SendOutcome): SendOutcome => {
    if (typeof outcome === "object" && "refused" in outcome) {
      try {
        openCoordinationKit(env, workspace);
      } catch (error) {
        return { failed: errorMessage(error) };
      }
    }
    return outcome;
  };
  return (message, signal) =>
    new Promise((resolve) => {
      if (signal.aborted) {
        resolve("interrupted");
        return;
      }
      const args = [
        cli,
        "--workspace",
        workspace,
        "msg",
        "send",
        "--from",
        SENDER,
        "--to",
        message.to,
      ];
      args.push("--key", message.key, "--body-file", message.file, "--format", "json");
      if (message.fyi) {
        args.push("--fyi");
      }
      const child = spawn(process.execPath, args, {
        cwd: workspace,
        env: childEnv(env),
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      let settled = false;
      const timer = setTimeout(() => child.kill("SIGKILL"), SEND_TIMEOUT_MS);
      const settle = (outcome: SendOutcome): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
          resolve(outcome);
        }
      };
      const abort = (): void => {
        settle("interrupted");
        child.unref();
        child.stdout.destroy();
        child.stderr.destroy();
      };
      signal.addEventListener("abort", abort, { once: true });
      child.once("error", (error) => settle({ failed: error.message }));
      child.once("close", (status, killed) => {
        if (settled) {
          return;
        }
        settle(
          classified(
            sendOutcome({
              signal: killed,
              status,
              stderr: Buffer.concat(stderr).toString("utf8"),
              stdout: Buffer.concat(stdout).toString("utf8"),
            }),
          ),
        );
      });
    });
}

/** The addresses that get a failure, once each. */
export function failureRecipients(projectId: string, notify: readonly string[]): string[] {
  return [...new Set([projectId, ...notify])];
}

/** What an event is about, besides its type, key and message detail. */
export interface EventAbout {
  /** The commit, by default the key when that is one. */
  readonly sha?: string | undefined;
  /** By default that of the type. */
  readonly audience?: Audience | undefined;
  /** What the log line says. */
  readonly log?: EventLog;
}

type Retries = Map<string, { readonly at: number; readonly delay: number }>;

interface MessagesOptions {
  readonly projectId: string;
  readonly paths: BusPaths;
  /** The project checkout, for the work range. */
  readonly repo: string;
  /** The Coordination Kit whose CLI sends each message. */
  readonly kit: CoordinationKit;
  /** Recipients of failures in addition to the project itself. */
  readonly notify: readonly string[];
  /** What delivers next, for the log line of an event that it tries again. */
  readonly nextDelivery: string;
  readonly clock: Clock;
  readonly env: NodeJS.ProcessEnv;
  readonly log: Log;
  /** The resident's shutdown signal; the send loop runs only with one. */
  readonly signal?: AbortSignal;
  readonly send?: (cli: string) => Send;
}

/** The runner's delivery events: logged, and sent as Coordination Kit messages by audience. */
export class DeliveryMessages {
  readonly #options: MessagesOptions;
  /** The events logged, and those whose messages are queued too. */
  readonly #logged = new Set<string>();
  readonly #queued = new Set<string>();
  readonly #completion: Completion;
  readonly #repeats: Repeats;
  #opened = false;
  #dirty = false;
  #wake: (() => void) | undefined;
  /** The send loop, while one runs; shutdown never awaits it. */
  delivering: Promise<void> | undefined;

  constructor(options: MessagesOptions) {
    this.#options = options;
    this.#completion = new Completion(options);
    this.#repeats = new Repeats(options.log);
  }

  /** The addresses an audience names, once each. */
  #recipients(audience: Audience): string[] {
    const { notify, projectId } = this.#options;
    if (audience === "log") {
      return [];
    }
    return audience === "project" ? [projectId] : failureRecipients(projectId, notify);
  }

  /** Start the send loop once, at runner start. */
  open(): void {
    if (this.#opened) {
      return;
    }
    this.#opened = true;
    const { env, kit, log, signal } = this.#options;
    if (signal !== undefined) {
      const send = (
        this.#options.send ?? ((cli) => cliSend({ cli, env, workspace: kit.workspace }))
      )(kit.cli);
      this.delivering = this.#deliver(send, signal).catch((error: unknown) => {
        log(
          `sending messages stopped: ${errorMessage(error)}; they wait until the runner is replaced`,
          "error",
        );
      });
    }
  }

  /**
   * Log one event and queue its messages, at most once per (type, key) for this runner; false when
   * it was not recorded.
   */
  emit(type: EventType, key: string, detail: string, about: EventAbout = {}): boolean {
    const { audience = EVENT_TYPES[type], log: line = {} } = about;
    const { log, nextDelivery, paths, projectId } = this.#options;
    const id = eventId(projectId, type, key);
    const run = `queue ${id}`;
    const what = `message about ${type}`;
    try {
      this.open();
      if (this.#queued.has(id)) {
        return false;
      }
      const sha = about.sha ?? (SHA_PATTERN.test(key) ? key : null);
      if (!this.#logged.has(id)) {
        log(eventLine(nextDelivery, type, sha, line), line.level ?? eventLevel(line.case ?? type));
        this.#logged.add(id);
      }
      const body = messageText({
        detail,
        projectId,
        sha,
        type,
        work: this.#completion.work(type, sha),
      });
      if (body !== undefined) {
        for (const to of this.#recipients(audience)) {
          enqueueMessage(paths, messageKey(id, to), body, audience === "project");
        }
      }
      // Only a fully queued event counts as sent; a failed enqueue leaves the next emit to retry.
      this.#queued.add(id);
      this.#repeats.end(run, `queuing the ${what}`);
      this.#completion.record({ sha, type });
      this.#dirty = true;
      this.#wake?.();
      return true;
    } catch (error) {
      const cause = errorMessage(error);
      log(`${what} not queued: ${cause}`, this.#repeats.level(run, cause, "error"));
      return false;
    }
  }

  /** Wait for a new message, the earliest retry or shutdown. */
  async #idle(signal: AbortSignal, seconds: number | undefined): Promise<void> {
    if (this.#dirty || signal.aborted) {
      return;
    }
    const woken = new AbortController();
    const until = AbortSignal.any([signal, woken.signal]);
    this.#wake = () => woken.abort();
    try {
      if (seconds === undefined) {
        await new Promise<void>((resolve) => {
          until.addEventListener("abort", () => resolve(), { once: true });
        });
      } else {
        await this.#options.clock.sleep(seconds, until);
      }
    } finally {
      this.#wake = undefined;
    }
  }

  /** Remove, park or back off one message, as its send ended. */
  #settle(
    retries: Retries,
    message: PendingMessage,
    outcome: Exclude<SendOutcome, "interrupted">,
  ): void {
    const { clock, log, paths } = this.#options;
    const repeats = this.#repeats;
    const backoff = (): number => {
      const retry = retries.get(message.key);
      const delay = Math.min(
        retry === undefined ? RETRY_MIN_SECONDS : retry.delay * 2,
        RETRY_MAX_SECONDS,
      );
      retries.set(message.key, { at: clock.now() + delay, delay });
      return delay;
    };
    const head = `message ${message.key} to ${message.to}`;
    const removal = `remove ${message.key}`;
    if (typeof outcome === "object" && "failed" in outcome) {
      const wait = nextTry(backoff());
      log(
        `${head} not sent: ${outcome.failed}; ${wait}`,
        repeats.level(message.key, outcome.failed),
      );
      return;
    }
    if (typeof outcome === "object") {
      const label = refusalLabel(outcome.refused);
      try {
        parkMessage(paths, message, {
          ...outcome.refused,
          at: isoSeconds(clock.now() * 1000),
        });
      } catch (error) {
        const cause = `refused with ${label} but not parked: ${errorMessage(error)}`;
        const wait = nextTry(backoff());
        log(`${head} ${cause}; ${wait}`, repeats.level(message.key, cause));
        return;
      }
      retries.delete(message.key);
      repeats.end(message.key);
      log(`${head} parked: ${label}`, "error");
      return;
    }
    retries.delete(message.key);
    repeats.end(message.key, `sending ${head}`);
    log(`${head} ${outcome === "duplicate" ? "already stored" : "sent"}`, "debug");
    try {
      removeMessage(message);
      repeats.end(removal, `removing ${head} from the outbox`);
    } catch (error) {
      const cause = errorMessage(error);
      log(
        `${head} not removed from the outbox: ${cause}; the next message tries again`,
        repeats.level(removal, cause),
      );
    }
  }

  /** Send pending messages until shutdown, retrying each failed key with bounded backoff. */
  async #deliver(send: Send, signal: AbortSignal): Promise<void> {
    const { clock, log, paths } = this.#options;
    const repeats = this.#repeats;
    const retries: Retries = new Map();
    while (!signal.aborted) {
      this.#dirty = false;
      let pending: PendingMessage[];
      try {
        pending = pendingMessages(paths);
        repeats.end("outbox", "reading the outbox");
      } catch (error) {
        const cause = errorMessage(error);
        log(
          `outbox unreadable: ${cause}; ${nextTry(RETRY_MAX_SECONDS)}`,
          repeats.level("outbox", cause),
        );
        // eslint-disable-next-line no-await-in-loop
        await this.#idle(signal, RETRY_MAX_SECONDS);
        continue;
      }
      for (const message of pending) {
        const retry = retries.get(message.key);
        if (retry !== undefined && retry.at > clock.now()) {
          continue;
        }
        // eslint-disable-next-line no-await-in-loop
        const outcome = await send(message, signal);
        if (outcome === "interrupted" || signal.aborted) {
          return;
        }
        this.#settle(retries, message, outcome);
      }
      const keys = new Set(pending.map((message) => message.key));
      let next: number | undefined;
      for (const [key, retry] of retries) {
        if (!keys.has(key)) {
          retries.delete(key);
        } else if (next === undefined || retry.at < next) {
          next = retry.at;
        }
      }
      // eslint-disable-next-line no-await-in-loop
      await this.#idle(signal, next === undefined ? undefined : Math.max(0, next - clock.now()));
    }
  }
}
