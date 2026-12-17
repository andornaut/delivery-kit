// Delivery events as Coordination Kit messages. Each event goes to its app ID and every
// `delivery-workspace.json` `notify` address through the workspace's installed Coordination Kit CLI:
// `msg send --from delivery-kit --to ADDRESS --key KEY --body-file FILE`. The runner records each
// message in the bus outbox first and a background loop sends it, retrying with bounded backoff.
// Departures never wait for a send, and shutdown leaves pending messages for the next start.
// Without `coordination-kit.json`, an installed CLI or a supported version, the runner sends
// nothing and logs each event.
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";

import type { Clock } from "../lib/clock.ts";
import { isFile } from "../lib/files.ts";
import { errorMessage, isoSeconds, SHA_PATTERN } from "../lib/values.ts";
import { Completion } from "../state/completion.ts";
import {
  cleanDetail,
  eventId,
  type EventType,
  formatLine,
  makeEvent,
  messageKey,
} from "../state/events.ts";
import {
  enqueueMessage,
  pendingCount,
  type PendingMessage,
  pendingMessages,
  removeMessage,
} from "../state/outbox.ts";
import type { BusPaths } from "../state/paths.ts";

export const COORDINATION_KIT_CONFIG = "coordination-kit.json";
export const COORDINATION_KIT_CLI = "node_modules/@andornaut/coordination-kit/dist/cli.js";
export const SUPPORTED_RANGE = ">=20.0.0 <21.0.0";
const SUPPORTED_MAJOR = 20;
/** The sender address of every delivery message. */
export const SENDER = "delivery-kit";
export const RETRY_MIN_SECONDS = 5;
export const RETRY_MAX_SECONDS = 300;
const VERSION_TIMEOUT_MS = 30_000;
const SEND_TIMEOUT_MS = 60_000;
/** Agent session identity; a send never inherits it, so the store attributes it to the sender. */
const SESSION_ENV: ReadonlySet<string> = new Set(["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"]);

/** The environment of a Coordination Kit child: the runner's, without session identity. */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SESSION_ENV.has(name)));
}

/** Whether `version` is a release in the supported range. */
export function supportedVersion(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version);
  return match !== null && Number(match[1]) === SUPPORTED_MAJOR;
}

/** The usable Coordination Kit CLI, or why messaging is off. */
export type Messaging =
  { readonly cli: string; readonly version: string } | { readonly off: string };

function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.slice(0, 200) ?? "";
}

/** Check the workspace's Coordination Kit once: its configuration, CLI and version. */
export function detectCoordinationKit(env: NodeJS.ProcessEnv, root: string): Messaging {
  if (!isFile(join(root, COORDINATION_KIT_CONFIG))) {
    return { off: `${COORDINATION_KIT_CONFIG} absent` };
  }
  const cli = join(root, COORDINATION_KIT_CLI);
  if (!isFile(cli)) {
    return { off: `${COORDINATION_KIT_CLI} absent` };
  }
  const result = spawnSync(process.execPath, [cli, "--root", root, "--version", "--json"], {
    cwd: root,
    encoding: "utf8",
    env: childEnv(env),
    stdio: ["ignore", "pipe", "pipe"],
    timeout: VERSION_TIMEOUT_MS,
  });
  if (result.status !== 0) {
    const cause = result.error?.message ?? firstLine(result.stderr ?? "");
    return { off: `version check exited ${String(result.status)}: ${cause}` };
  }
  let version: unknown;
  try {
    version = (JSON.parse(result.stdout) as { version?: unknown }).version;
  } catch {
    version = undefined;
  }
  if (typeof version !== "string") {
    return { off: "version check reported no version" };
  }
  if (!supportedVersion(version)) {
    return { off: `version ${version} is outside ${SUPPORTED_RANGE}` };
  }
  return { cli, version };
}

/** How one send ended: stored, already stored under its key, stopped by shutdown, or failed. */
export type SendOutcome = "duplicate" | "interrupted" | "stored" | { readonly failed: string };

export type Send = (message: PendingMessage, signal: AbortSignal) => Promise<SendOutcome>;

/**
 * Send one message with the running Node binary and the installed CLI. Exit 0 means the store
 * holds the key. A shutdown stops waiting and leaves the child to finish on its own.
 */
export function cliSend(context: {
  readonly cli: string;
  readonly env: NodeJS.ProcessEnv;
  readonly root: string;
}): Send {
  const { cli, env, root } = context;
  return (message, signal) =>
    new Promise((resolve) => {
      if (signal.aborted) {
        resolve("interrupted");
        return;
      }
      const args = [cli, "--root", root, "msg", "send", "--from", SENDER];
      args.push("--to", message.to, "--key", message.key, "--body-file", message.file);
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
        if (status !== 0) {
          const cause = firstLine(Buffer.concat(stderr).toString("utf8"));
          settle({ failed: `exit ${String(status ?? killed)}${cause ? `: ${cause}` : ""}` });
          return;
        }
        let duplicate = false;
        try {
          duplicate =
            (JSON.parse(Buffer.concat(stdout).toString("utf8")) as { duplicate?: unknown })
              .duplicate === true;
        } catch {
          // Exit 0 is the success signal; the output only distinguishes a duplicate.
        }
        settle(duplicate ? "duplicate" : "stored");
      });
    });
}

interface MessagesOptions {
  readonly appId: string;
  readonly paths: BusPaths;
  /** The app checkout, for the work range. */
  readonly repo: string;
  /** The workspace root holding `coordination-kit.json` and the installed CLI. */
  readonly root: string;
  /** Workspace-wide recipients in addition to the app itself. */
  readonly notify: readonly string[];
  readonly clock: Clock;
  readonly env: NodeJS.ProcessEnv;
  readonly log: (line: string) => void;
  /** The resident's shutdown signal; the send loop runs only with one. */
  readonly signal?: AbortSignal;
  readonly detect?: () => Messaging;
  readonly send?: (cli: string) => Send;
}

/** The runner's delivery events: logged, then sent as Coordination Kit messages when available. */
export class DeliveryMessages {
  readonly #options: MessagesOptions;
  readonly #ids = new Set<string>();
  readonly #completion: Completion;
  #messaging: Messaging | undefined;
  #dirty = false;
  #wake: (() => void) | undefined;
  /** The send loop, while one runs; shutdown never awaits it. */
  delivering: Promise<void> | undefined;

  constructor(options: MessagesOptions) {
    this.#options = options;
    this.#completion = new Completion(options);
  }

  /** The app and each notify address, once each. */
  recipients(): string[] {
    return [...new Set([this.#options.appId, ...this.#options.notify])];
  }

  /** Check Coordination Kit once, at runner start, and start the send loop when it is usable. */
  open(): void {
    if (this.#messaging !== undefined) {
      return;
    }
    const { env, log, paths, root, signal } = this.#options;
    const messaging = (this.#options.detect ?? (() => detectCoordinationKit(env, root)))();
    this.#messaging = messaging;
    if ("off" in messaging) {
      log(`bus: Coordination Kit messaging off (${messaging.off}); events are logged only`);
      const pending = pendingCount(paths);
      if (pending !== 0) {
        log(`bus: ${String(pending)} pending messages stay in the outbox until messaging is on`);
      }
      return;
    }
    log(
      `bus: Coordination Kit ${messaging.version} messaging on; recipients ${this.recipients().join(", ")}`,
    );
    if (signal !== undefined) {
      const send = (this.#options.send ?? ((cli) => cliSend({ cli, env, root })))(messaging.cli);
      this.delivering = this.#deliver(send, signal).catch((error: unknown) => {
        log(`bus: message delivery stopped (${errorMessage(error)}); operator review required`);
      });
    }
  }

  /** Record one event at most once per (type, key) for this runner; false when it was not. */
  emit(type: EventType, key: string, detail: string, sha?: string | null): boolean {
    const { appId, clock, log, paths } = this.#options;
    try {
      this.open();
      const id = eventId(appId, type, key);
      if (this.#ids.has(id)) {
        return false;
      }
      const commit = sha ?? (SHA_PATTERN.test(key) ? key : null);
      const event = makeEvent(
        {
          appId,
          at: isoSeconds(clock.now() * 1000),
          detail: cleanDetail(detail),
          sha: commit,
          work: this.#completion.work(type, commit),
        },
        type,
        key,
      );
      this.#ids.add(id);
      this.#completion.record(event);
      const body = formatLine(event);
      if (this.#messaging === undefined || "off" in this.#messaging) {
        log(`bus: event not sent: ${body.trimEnd()}`);
        return true;
      }
      log(`bus: event ${body.trimEnd()}`);
      for (const to of this.recipients()) {
        enqueueMessage(paths, messageKey(id, to), body);
      }
      this.#dirty = true;
      this.#wake?.();
      return true;
    } catch (error) {
      log(
        `bus: event ${type} ${key} not recorded (${errorMessage(error)}); operator review required`,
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
    while (!signal.aborted) {
      this.#dirty = false;
      let pending: PendingMessage[];
      try {
        pending = pendingMessages(paths);
      } catch (error) {
        log(`bus: outbox unreadable (${errorMessage(error)}); retrying`);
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
        if (typeof outcome === "object") {
          const delay = Math.min(
            retry === undefined ? RETRY_MIN_SECONDS : retry.delay * 2,
            RETRY_MAX_SECONDS,
          );
          retries.set(message.key, { at: clock.now() + delay, delay });
          log(
            `bus: message ${message.key} to ${message.to} not sent (${outcome.failed}); retrying in ${String(delay)} s`,
          );
          continue;
        }
        retries.delete(message.key);
        try {
          removeMessage(paths, message.key);
        } catch (error) {
          log(`bus: stored message ${message.key} not removed (${errorMessage(error)})`);
        }
        log(
          `bus: message ${message.key} to ${message.to} ${outcome === "duplicate" ? "already stored" : "sent"}`,
        );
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
