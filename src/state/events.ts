import { createHash } from "node:crypto";

import type { LogLevel } from "../lib/log.ts";
import { MESSAGE_ADDRESS, printable } from "../lib/values.ts";

/** Exclusive UTF-8 byte budget for an event line or a message body including its newline. */
export const LINE_LIMIT = 4096;
export const TRUNCATED = " [truncated]";

/**
 * `log` sends nothing. `project` sends only to the project without waking it.
 * `all` wakes the project and each additional `--notify` recipient.
 */
export type Audience = "all" | "project" | "log";

/** The events that end a delivery before its push succeeds. */
export type BlockedEvent =
  | "delivery_error"
  | "fetch_blocked"
  | "gate_blocked"
  | "gate_failed"
  | "main_blocked"
  | "push_blocked";

/**
 * Default audiences. Repeated failures can use a narrower audience until recovery.
 * `gate_blocked` covers both retryable infrastructure failures and refused paths.
 */
export const EVENT_TYPES = {
  attempt_captured: "log",
  ci_failure: "all",
  ci_success: "log",
  ci_superseded: "project",
  ci_timeout: "all",
  ci_unauthenticated: "all",
  delivery_error: "all",
  deploy_failure: "all",
  deploy_skipped: "project",
  deploy_success: "project",
  deploy_superseded: "project",
  fetch_blocked: "all",
  gate_blocked: "all",
  gate_failed: "all",
  gate_passed: "log",
  gate_skipped: "log",
  main_blocked: "all",
  push: "log",
  push_blocked: "all",
  request_rejected: "project",
} as const satisfies Record<BlockedEvent | (string & {}), Audience>;

export type EventType = keyof typeof EVENT_TYPES;

type SentType = {
  [Type in EventType]: (typeof EVENT_TYPES)[Type] extends "log" ? never : Type;
}[EventType];

/**
 * The first line of each message, after the project ID. COMMIT stands for the short commit SHA and PROJECT
 * for the project ID.
 */
const HEADLINES: Readonly<Record<SentType, string>> = {
  ci_failure: "CI failed for COMMIT.",
  ci_superseded: "COMMIT was pushed; a later push replaced its CI, and that delivery decides.",
  ci_timeout: "the CI result of COMMIT is unknown: the watch timed out.",
  ci_unauthenticated: "the CI result of COMMIT is unknown: GitHub refused authentication.",
  delivery_error: "the delivery stopped on an unexpected error.",
  deploy_failure: "the deployment of COMMIT failed.",
  deploy_skipped: "delivered COMMIT: CI passed, no deployment.",
  deploy_success: "delivered COMMIT: CI passed, deployed.",
  deploy_superseded: "delivered COMMIT: CI passed; a later push replaces its deployment.",
  fetch_blocked: "the delivery stopped: the remote branch could not be read.",
  gate_blocked: "the gate could not run or finish; nothing was pushed.",
  gate_failed: "the gate failed; nothing was pushed.",
  main_blocked: "the delivery stopped: the local branch could not be read.",
  push_blocked: "the push did not succeed.",
  request_rejected:
    "the request for COMMIT was dropped because the branch moved; run `delivery ship PROJECT` again " +
    "for the new commit.",
};

function isSent(type: EventType): type is SentType {
  return Object.hasOwn(HEADLINES, type);
}

/** These cases override the usual log entry without changing the event type. */
export type EventCase = "non-fast-forward" | "prepare" | "recovered" | "refused" | "requests";

interface LogEntry {
  readonly level: LogLevel;
  /** What happened; COMMIT stands for the commit. */
  readonly text: string;
  /** What tries it again or what a person has to do; DELIVERY stands for what delivers next. */
  readonly next?: string;
}

const NEXT_DELIVERY = "DELIVERY tries again";

/** The log line of each event, before its cause and its type. */
const LOG_ENTRIES: Readonly<Record<EventCase | EventType, LogEntry>> = {
  attempt_captured: { level: "debug", text: "captured COMMIT" },
  ci_failure: { level: "error", text: "CI failed for COMMIT" },
  ci_success: { level: "info", text: "CI passed for COMMIT" },
  ci_superseded: { level: "info", text: "CI superseded for COMMIT" },
  ci_timeout: {
    level: "warning",
    next: "DELIVERY resumes the watch",
    text: "CI result unknown for COMMIT",
  },
  ci_unauthenticated: {
    level: "error",
    next: "restore the gh login, then DELIVERY resumes the watch",
    text: "CI result unknown for COMMIT",
  },
  delivery_error: {
    level: "warning",
    next: NEXT_DELIVERY,
    text: "delivery stopped on an unexpected error",
  },
  deploy_failure: { level: "error", text: "deployment failed for COMMIT" },
  deploy_skipped: { level: "info", text: "delivered COMMIT without a deployment" },
  deploy_success: { level: "info", text: "deployed COMMIT" },
  deploy_superseded: { level: "info", text: "deployment superseded for COMMIT" },
  fetch_blocked: { level: "warning", next: NEXT_DELIVERY, text: "remote branch unreadable" },
  gate_blocked: {
    level: "warning",
    next: "DELIVERY gates it again",
    text: "gate gave no result for COMMIT",
  },
  gate_failed: { level: "error", text: "gate failed for COMMIT" },
  gate_passed: { level: "info", text: "gate passed for COMMIT" },
  gate_skipped: { level: "info", text: "gate skipped for COMMIT" },
  main_blocked: { level: "error", text: "local branch unreadable" },
  "non-fast-forward": {
    level: "error",
    next: "merge the remote branch into the local one",
    text: "COMMIT not pushed",
  },
  prepare: { level: "error", text: "COMMIT not pushed: its deployment could not be prepared" },
  push: { level: "info", text: "pushed COMMIT" },
  push_blocked: { level: "warning", next: NEXT_DELIVERY, text: "push failed for COMMIT" },
  recovered: { level: "info", text: "recovered the push of COMMIT" },
  refused: {
    level: "error",
    next: "a fix merged on main is required",
    text: "gate refused COMMIT",
  },
  request_rejected: { level: "info", text: "request for COMMIT dropped" },
  requests: { level: "warning", next: NEXT_DELIVERY, text: "delivery requests not handled" },
};

/** What the log line of an event adds to its table entry. */
export interface EventLog {
  /** The table entry, by default that of the type. */
  readonly case?: EventCase | EventType;
  readonly cause?: string;
  /** The level instead of that of the entry, for a repeated failure. */
  readonly level?: LogLevel;
  /** What comes next, instead of that of the entry. */
  readonly next?: string;
}

export function eventLevel(entry: EventCase | EventType): LogLevel {
  return LOG_ENTRIES[entry].level;
}

/**
 * The one log line of an event: what happened, its cause, what comes next and the type. `nextDelivery` is
 * what delivers next.
 */
export function eventLine(
  nextDelivery: string,
  type: EventType,
  commit: string | null,
  log: EventLog,
): string {
  const entry = LOG_ENTRIES[log.case ?? type];
  const text = entry.text.replace("COMMIT", commit ?? "a commit");
  const next = log.next ?? entry.next?.replace("DELIVERY", () => nextDelivery);
  return fitted(
    // As the log shows it, so that the limit holds for the written line.
    (log.cause ?? "").replaceAll(/\r?\n/gu, "\\n"),
    (cause) =>
      `${text}${cause === "" ? "" : `: ${cause}`}${next === undefined ? "" : `; ${next}`} (${type})`,
  );
}

/** Whether an event completes its commit; the runner emits both only after CI passes. */
export function completesCommit(type: string): boolean {
  return type === "deploy_success" || type === "deploy_skipped";
}

/** At most one event per (project, type, key). */
export function eventId(projectId: string, type: string, key: string): string {
  return createHash("sha256").update(`${projectId}\n${type}\n${key}`, "utf8").digest("hex");
}

export interface RunnerEvent {
  readonly projectId: string;
  readonly type: EventType;
  readonly sha: string | null;
  readonly detail: string;
  readonly work: readonly string[] | null;
}

/**
 * The Coordination Kit message key for one (event, recipient) pair: the event ID, a colon and the
 * address with its `/` replaced by `.`. Coordination Kit derives the message ID from the sender
 * and key, so each recipient needs its own key. The key stays within `[A-Za-z0-9._:-]` and at most
 * 194 characters.
 */
export function messageKey(id: string, address: string): string {
  return `${id}:${address.replace("/", ".")}`;
}

/** The recipient a message key names, or undefined when it is not a message key. */
export function messageAddress(key: string): string | undefined {
  const match = /^[0-9a-f]{64}:([a-z0-9._-]+)$/u.exec(key);
  const address = match?.[1]?.replace(".", "/");
  return address !== undefined && MESSAGE_ADDRESS.test(address) ? address : undefined;
}

/**
 * Trim only the detail, by whole code points. The fixed text and any work IDs must
 * leave room for the truncation marker.
 */
function fitted(detail: string, render: (detail: string) => string): string {
  const fits = (text: string): boolean => Buffer.byteLength(text, "utf8") < LINE_LIMIT;
  const whole = render(detail);
  if (fits(whole)) {
    return whole;
  }
  const characters = Array.from(detail);
  const cut = (count: number): string =>
    render(`${characters.slice(0, count).join("")}${TRUNCATED}`);
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(cut(middle))) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return cut(low);
}

/**
 * The event as the text of a message: what happened, the detail with any remedy, the work it
 * completes, and whether it needs no action. Undefined for an event that is only logged.
 */
export function messageText(event: RunnerEvent): string | undefined {
  const { type } = event;
  if (!isSent(type)) {
    return undefined;
  }
  const headline = HEADLINES[type]
    .replace("COMMIT", event.sha?.slice(0, 12) ?? "the commit")
    .replace("PROJECT", event.projectId);
  const quiet = EVENT_TYPES[type] === "project" && type !== "request_rejected";
  const after = [
    ...(event.work === null || event.work.length === 0
      ? []
      : [`Work done: ${event.work.join(", ")}.`]),
    ...(quiet ? ["No action needed."] : []),
  ];
  return fitted(printable(event.detail), (detail) =>
    [`${event.projectId}: ${headline}`, detail, ...after, ""].join("\n"),
  );
}

/** A work file under docs/work/: `docs/work/<id>.md`. */
export const WORK_FILE = /^docs\/work\/([a-z][a-z0-9]*-\d+)\.md$/u;

/** The front matter `status` of a work file, or undefined when it has none. */
export function workStatus(text: string): string | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
  const status = match?.[1]?.match(/^status:[ \t]*(.*?)[ \t]*$/mu)?.[1];
  return status?.replace(/^(["'])(.*)\1$/u, "$2");
}
