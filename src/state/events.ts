// The delivery event schema 1: the table that maps every event type the runner emits to its family,
// status and audience, the event ID, the JSON line the runner logs and the text each Coordination Kit
// message carries. Every schema detail lives here so a contract change touches one module.
import { createHash } from "node:crypto";

import { MESSAGE_ADDRESS, SHA_PATTERN } from "../lib/values.ts";

const EVENT_SCHEMA = 1;
/** Each log line and message body, its newline included, is fewer than this many bytes. */
export const LINE_LIMIT = 4096;
export const TRUNCATED = " [truncated]";

type EventKind = "attempt" | "ci" | "deploy" | "gate" | "push" | "runner";
type EventStatus = "blocked" | "failed" | "ok" | "skipped" | "timeout";

/**
 * Who gets an event as a message, besides its runner log line: nobody (`log`); the app, without a
 * wake, for a result that needs no action (`app`); or the app and every `--notify` address, with a
 * wake, for a failure that does (`all`).
 */
export type Audience = "all" | "app" | "log";

interface EventFamily {
  readonly kind: EventKind;
  readonly status: EventStatus | null;
  readonly to: Audience;
}

/** The departure stage a `blocked-<stage>` event names. */
export type BlockedStage = "departure" | "fetch" | "full-gate" | "gate" | "load" | "main" | "push";

/**
 * Every event type the runner logs, with its family, status and audience. `blocked-full-gate` is a failed
 * gate (the SHA is never gated again); `blocked-gate` is a gate that could not run;
 * `blocked-departure` is an unexpected error that ended one departure. A null status is progress or
 * a notice, not an outcome.
 */
export const EVENT_TYPES = {
  attempt: { kind: "attempt", status: null, to: "log" },
  "attempt-captured": { kind: "attempt", status: null, to: "log" },
  "blocked-departure": { kind: "attempt", status: "blocked", to: "all" },
  "blocked-fetch": { kind: "attempt", status: "blocked", to: "all" },
  "blocked-full-gate": { kind: "gate", status: "failed", to: "all" },
  "blocked-gate": { kind: "gate", status: "blocked", to: "all" },
  "blocked-load": { kind: "attempt", status: "blocked", to: "app" },
  "blocked-main": { kind: "attempt", status: "blocked", to: "all" },
  "blocked-push": { kind: "push", status: "blocked", to: "all" },
  ci_auth_failed: { kind: "ci", status: "blocked", to: "all" },
  ci_failure: { kind: "ci", status: "failed", to: "all" },
  ci_pending: { kind: "ci", status: null, to: "log" },
  ci_success: { kind: "ci", status: "ok", to: "log" },
  ci_superseded: { kind: "ci", status: "skipped", to: "app" },
  ci_timeout: { kind: "ci", status: "timeout", to: "all" },
  deploy_failure: { kind: "deploy", status: "failed", to: "all" },
  deploy_skipped: { kind: "deploy", status: "skipped", to: "app" },
  deploy_success: { kind: "deploy", status: "ok", to: "app" },
  deploy_superseded: { kind: "deploy", status: "skipped", to: "app" },
  gate_passed: { kind: "gate", status: "ok", to: "log" },
  gate_skipped: { kind: "gate", status: "skipped", to: "log" },
  push: { kind: "push", status: "ok", to: "log" },
  "runner.started": { kind: "runner", status: null, to: "log" },
} as const satisfies Record<`blocked-${BlockedStage}` | (string & {}), EventFamily>;

export type EventType = keyof typeof EVENT_TYPES;

/** The event types sent as messages. */
type SentType = {
  [Type in EventType]: (typeof EVENT_TYPES)[Type]["to"] extends "log" ? never : Type;
}[EventType];

/** The first line of each message, after the app ID; COMMIT stands for the short commit SHA. */
const HEADLINES: Readonly<Record<SentType, string>> = {
  "blocked-departure": "the delivery stopped on an unexpected error.",
  "blocked-fetch": "the delivery stopped: the remote branch could not be read.",
  "blocked-full-gate": "the gate failed; nothing was pushed.",
  "blocked-gate": "the gate could not run or finish; nothing was pushed.",
  "blocked-load": "the delivery was skipped because the machine is busy.",
  "blocked-main": "the delivery stopped: the local branch could not be read.",
  "blocked-push": "the push did not succeed.",
  ci_auth_failed: "the CI result of COMMIT is unknown: GitHub refused authentication.",
  ci_failure: "CI failed for COMMIT.",
  ci_superseded: "COMMIT was pushed; a later push replaced its CI, and that delivery decides.",
  ci_timeout: "the CI result of COMMIT is unknown: the watch timed out.",
  deploy_failure: "the deployment of COMMIT failed.",
  deploy_skipped: "delivered COMMIT: CI passed, no deployment.",
  deploy_success: "delivered COMMIT: CI passed, deployed.",
  deploy_superseded: "delivered COMMIT: CI passed; a later push replaces its deployment.",
};

function isSent(type: EventType): type is SentType {
  return Object.hasOwn(HEADLINES, type);
}

/** Whether an event completes its commit; the runner emits both only after CI passes. */
export function completesCommit(type: string): boolean {
  return type === "deploy_success" || type === "deploy_skipped";
}

/** At most one event per (app, type, key). */
export function eventId(appId: string, type: string, key: string): string {
  return createHash("sha256").update(`${appId}\n${type}\n${key}`, "utf8").digest("hex");
}

export interface RunnerEvent {
  readonly schema: typeof EVENT_SCHEMA;
  readonly id: string;
  readonly appId: string;
  readonly kind: EventKind;
  readonly type: string;
  readonly key: string;
  readonly at: string;
  readonly sha: string | null;
  readonly status: EventStatus | null;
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
  const match = /^[0-9a-f]{64}:([a-z0-9.-]+)$/u.exec(key);
  const address = match?.[1]?.replace(".", "/");
  return address !== undefined && MESSAGE_ADDRESS.test(address) ? address : undefined;
}

/** Build an event, deriving `sha` from a commit key when omitted. */
export function makeEvent(
  fields: {
    readonly appId: string;
    readonly at: string;
    readonly detail: string;
    readonly sha?: string | null;
    readonly work?: readonly string[] | null;
  },
  type: EventType,
  key: string,
): RunnerEvent {
  const family = EVENT_TYPES[type];
  // The line's field order follows the contract's listing.
  /* eslint-disable sort-keys */
  return {
    schema: EVENT_SCHEMA,
    id: eventId(fields.appId, type, key),
    appId: fields.appId,
    kind: family.kind,
    type,
    key,
    at: fields.at,
    sha: fields.sha === undefined ? (SHA_PATTERN.test(key) ? key : null) : fields.sha,
    status: family.status,
    detail: fields.detail,
    work: fields.work ?? null,
  };
  /* eslint-enable sort-keys */
}

/** Control characters, including newlines, become spaces. */
export function cleanDetail(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/gu, " ");
}

/**
 * What `render` makes of the event's detail, under LINE_LIMIT bytes. A detail that does not fit is
 * cut at a character boundary and marked with TRUNCATED; the rest is never cut.
 */
function fitted(event: RunnerEvent, render: (detail: string) => string): string {
  const whole = render(event.detail);
  if (Buffer.byteLength(whole, "utf8") < LINE_LIMIT) {
    return whole;
  }
  const characters = Array.from(event.detail);
  const fits = (count: number): string | undefined => {
    const candidate = render(`${characters.slice(0, count).join("")}${TRUNCATED}`);
    return Buffer.byteLength(candidate, "utf8") < LINE_LIMIT ? candidate : undefined;
  };
  if (fits(0) === undefined) {
    throw new Error(`event ${event.type} ${event.key} exceeds ${LINE_LIMIT} bytes without detail`);
  }
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle) === undefined) {
      high = middle - 1;
    } else {
      low = middle;
    }
  }
  return fits(low) as string;
}

/** The event as one newline-terminated JSON line: its runner log record. */
export function formatLine(event: RunnerEvent): string {
  return fitted(event, (detail) => `${JSON.stringify({ ...event, detail })}\n`);
}

/**
 * The event as the text of a message: what happened, the detail with any remedy, the work it
 * completes, and whether it needs no action. Undefined for an event that is only logged.
 */
export function messageText(type: EventType, event: RunnerEvent): string | undefined {
  if (!isSent(type)) {
    return undefined;
  }
  const headline = HEADLINES[type].replace("COMMIT", event.sha?.slice(0, 12) ?? "the commit");
  const after = [
    ...(event.work === null || event.work.length === 0
      ? []
      : [`Work done: ${event.work.join(", ")}.`]),
    ...(EVENT_TYPES[type].to === "app" ? ["No action needed."] : []),
  ];
  return fitted(event, (detail) =>
    [`${event.appId}: ${headline}`, detail, ...after, ""].join("\n"),
  );
}

/** The `runner.started` detail, a JSON string. */
export interface RunnerStarted {
  readonly token: string | null;
  readonly deliveryKitVersion: string;
  readonly cliSha256: string | null;
}

export function startedDetail(started: RunnerStarted): string {
  return JSON.stringify({
    cliSha256: started.cliSha256,
    deliveryKitVersion: started.deliveryKitVersion,
    token: started.token,
  });
}

/** A work file under docs/work/: `docs/work/<id>.md`. */
export const WORK_FILE = /^docs\/work\/([a-z][a-z0-9]*-\d+)\.md$/u;

/** The front matter `status` of a work file, or undefined when it has none. */
export function workStatus(text: string): string | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
  const status = match?.[1]?.match(/^status:[ \t]*(.*?)[ \t]*$/mu)?.[1];
  return status?.replace(/^(["'])(.*)\1$/u, "$2");
}
