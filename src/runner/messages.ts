// Final results and failures as Coordination Kit messages: a result that needs no action goes to
// the event's project without a wake, a failure that does also to every `--notify` address and with a
// wake, and any other event only to the log. Each is sent through the installed Coordination Kit
// CLI of the resolved root, once per address: `msg send --from delivery-kit --to ADDRESS --key KEY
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
import { errorMessage, isoSeconds, SHA_PATTERN } from "../lib/values.ts";
import { Completion } from "../state/completion.ts";
import {
  type Audience,
  cleanDetail,
  EVENT_TYPES,
  eventId,
  eventLevel,
  type EventType,
  formatLine,
  makeEvent,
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
export const RETRY_MAX_SECONDS = 300;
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
  readonly root: string;
}): Send {
  const { cli, env, root } = context;
  /**
   * A refusal by a Coordination Kit that this runner does not support, installed since it started
   * or half installed, says nothing about the message, so it is transient.
   */
  const classified = (outcome: SendOutcome): SendOutcome => {
    if (typeof outcome === "object" && "refused" in outcome) {
      try {
        openCoordinationKit(env, root);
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
      const args = [cli, "--root", root, "msg", "send", "--from", SENDER, "--to", message.to];
      args.push("--key", message.key, "--body-file", message.file, "--format", "json");
      if (message.fyi) {
        args.push("--fyi");
      }
      const child = spawn(process.execPath, args, {
        cwd: root,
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

interface MessagesOptions {
  readonly projectId: string;
  readonly paths: BusPaths;
  /** The project checkout, for the work range. */
  readonly repo: string;
  /** The Coordination Kit whose CLI sends each message. */
  readonly kit: CoordinationKit;
  /** Recipients of failures in addition to the project itself. */
  readonly notify: readonly string[];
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
  readonly #ids = new Set<string>();
  readonly #completion: Completion;
  #opened = false;
  #dirty = false;
  #wake: (() => void) | undefined;
  /** The send loop, while one runs; shutdown never awaits it. */
  delivering: Promise<void> | undefined;

  constructor(options: MessagesOptions) {
    this.#options = options;
    this.#completion = new Completion(options);
  }

  /** The addresses an audience names, once each. */
  recipients(audience: Audience): string[] {
    const { notify, projectId } = this.#options;
    if (audience === "log") {
      return [];
    }
    return audience === "project" ? [projectId] : [...new Set([projectId, ...notify])];
  }

  /** Start the send loop once, at runner start. */
  open(): void {
    if (this.#opened) {
      return;
    }
    this.#opened = true;
    const { env, kit, log, signal } = this.#options;
    const failures = this.recipients("all").join(", ");
    log(`bus: Coordination Kit ${kit.version} messaging on; failures go to ${failures}`);
    if (signal !== undefined) {
      const send = (this.#options.send ?? ((cli) => cliSend({ cli, env, root: kit.root })))(
        kit.cli,
      );
      this.delivering = this.#deliver(send, signal).catch((error: unknown) => {
        log(
          `bus: message delivery stopped (${errorMessage(error)}); operator review required`,
          "error",
        );
      });
    }
  }

  /**
   * Record one event at most once per (type, key) for this runner, sent to `audience`; false when
   * it was not.
   */
  emit(
    type: EventType,
    key: string,
    detail: string,
    sha?: string | null,
    audience: Audience = EVENT_TYPES[type].to,
  ): boolean {
    const { clock, log, paths, projectId } = this.#options;
    try {
      this.open();
      const id = eventId(projectId, type, key);
      if (this.#ids.has(id)) {
        return false;
      }
      const commit = sha ?? (SHA_PATTERN.test(key) ? key : null);
      const event = makeEvent(
        {
          at: isoSeconds(clock.now() * 1000),
          detail: cleanDetail(detail),
          projectId,
          sha: commit,
          work: this.#completion.work(type, commit),
        },
        type,
        key,
      );
      log(`bus: event ${formatLine(event).trimEnd()}`, eventLevel(type));
      const body = messageText(type, event);
      if (body !== undefined) {
        for (const to of this.recipients(audience)) {
          enqueueMessage(paths, messageKey(id, to), body, audience === "project");
        }
      }
      // Only a fully queued event counts as sent; a failed enqueue leaves the next emit to retry.
      this.#ids.add(id);
      this.#completion.record(event);
      this.#dirty = true;
      this.#wake?.();
      return true;
    } catch (error) {
      log(
        `bus: event ${type} ${key} not recorded (${errorMessage(error)}); operator review required`,
        "error",
      );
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

  /** Send pending messages until shutdown, retrying each failed key with bounded backoff. */
  async #deliver(send: Send, signal: AbortSignal): Promise<void> {
    const { clock, log, paths } = this.#options;
    const retries = new Map<string, { readonly at: number; readonly delay: number }>();
    const backoff = (key: string): number => {
      const retry = retries.get(key);
      const delay = Math.min(
        retry === undefined ? RETRY_MIN_SECONDS : retry.delay * 2,
        RETRY_MAX_SECONDS,
      );
      retries.set(key, { at: clock.now() + delay, delay });
      return delay;
    };
    /** Remove, park or back off one message, as its send ended. */
    const settle = (
      message: PendingMessage,
      outcome: Exclude<SendOutcome, "interrupted">,
    ): void => {
      const head = `bus: message ${message.key} to ${message.to}`;
      if (typeof outcome === "object" && "failed" in outcome) {
        const delay = backoff(message.key);
        log(`${head} not sent (${outcome.failed}); retrying in ${String(delay)} s`, "warning");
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
          const delay = backoff(message.key);
          log(
            `${head} refused (${label}) but not parked (${errorMessage(error)}); retrying in ${String(delay)} s`,
            "warning",
          );
          return;
        }
        retries.delete(message.key);
        log(`${head} parked: ${label}`, "error");
        return;
      }
      retries.delete(message.key);
      try {
        removeMessage(message);
      } catch (error) {
        log(`bus: stored message ${message.key} not removed (${errorMessage(error)})`, "warning");
      }
      log(`${head} ${outcome === "duplicate" ? "already stored" : "sent"}`);
    };
    while (!signal.aborted) {
      this.#dirty = false;
      let pending: PendingMessage[];
      try {
        pending = pendingMessages(paths);
      } catch (error) {
        log(`bus: outbox unreadable (${errorMessage(error)}); retrying`, "warning");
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
        settle(message, outcome);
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
