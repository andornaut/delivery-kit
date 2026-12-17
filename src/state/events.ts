// The delivery event schema 1: the table that maps every event type the runner emits to its family
// and status, the event ID, and the JSON body each Coordination Kit message carries. Every schema
// detail lives here so a contract change touches one module.
import { createHash } from "node:crypto";

import { MESSAGE_ADDRESS } from "../lib/values.ts";

const EVENT_SCHEMA = 1;
/** Each body, its newline included, is fewer than this many bytes. */
export const LINE_LIMIT = 4096;
export const TRUNCATED = " [truncated]";

const SHA40 = /^[0-9a-f]{40}$/u;

type EventKind = "attempt" | "ci" | "deploy" | "gate" | "push" | "runner";
type EventStatus = "blocked" | "failed" | "ok" | "skipped" | "timeout";

interface EventFamily {
  readonly kind: EventKind;
  readonly status: EventStatus | null;
}

/** The departure stage a `blocked-<stage>` event names. */
export type BlockedStage =
  "departure" | "fetch" | "full-gate" | "gate" | "install" | "load" | "main" | "push";

/**
 * Every event type the runner appends, with its family and status. `blocked-full-gate` and
 * `blocked-install` are failed gates (the SHA is never gated again); `blocked-gate` is a gate that
 * could not run; `blocked-departure` is an unexpected error that ended one departure. A null status
 * is progress or a notice, not an outcome.
 */
export const EVENT_TYPES = {
  attempt: { kind: "attempt", status: null },
  "attempt-captured": { kind: "attempt", status: null },
  "blocked-departure": { kind: "attempt", status: "blocked" },
  "blocked-fetch": { kind: "attempt", status: "blocked" },
  "blocked-full-gate": { kind: "gate", status: "failed" },
  "blocked-gate": { kind: "gate", status: "blocked" },
  "blocked-install": { kind: "gate", status: "failed" },
  "blocked-load": { kind: "attempt", status: "blocked" },
  "blocked-main": { kind: "attempt", status: "blocked" },
  "blocked-push": { kind: "push", status: "blocked" },
  ci_auth_failed: { kind: "ci", status: "blocked" },
  ci_failure: { kind: "ci", status: "failed" },
  ci_pending: { kind: "ci", status: null },
  ci_success: { kind: "ci", status: "ok" },
  ci_timeout: { kind: "ci", status: "timeout" },
  deploy_disabled: { kind: "deploy", status: "skipped" },
  deploy_failure: { kind: "deploy", status: "failed" },
  deploy_skipped: { kind: "deploy", status: "skipped" },
  deploy_success: { kind: "deploy", status: "ok" },
  gate_passed: { kind: "gate", status: "ok" },
  gate_skipped: { kind: "gate", status: "skipped" },
  push: { kind: "push", status: "ok" },
  "runner.started": { kind: "runner", status: null },
  "scheduled-delivery-status": { kind: "runner", status: null },
} as const satisfies Record<`blocked-${BlockedStage}` | (string & {}), EventFamily>;

export type EventType = keyof typeof EVENT_TYPES;

/** A deploy event that can complete its commit carries the `work` array. */
export function completesDeploy(family: EventFamily): boolean {
  return family.kind === "deploy" && (family.status === "ok" || family.status === "skipped");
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
    sha: fields.sha === undefined ? (SHA40.test(key) ? key : null) : fields.sha,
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
 * The event as one newline-terminated JSON line under LINE_LIMIT bytes: a message body. A detail that does not fit is
 * cut at a character boundary and marked with TRUNCATED; the other fields are never cut.
 */
export function formatLine(event: RunnerEvent): string {
  const line = `${JSON.stringify(event)}\n`;
  if (Buffer.byteLength(line, "utf8") < LINE_LIMIT) {
    return line;
  }
  const characters = Array.from(event.detail);
  const fits = (count: number): string | undefined => {
    const detail = `${characters.slice(0, count).join("")}${TRUNCATED}`;
    const candidate = `${JSON.stringify({ ...event, detail })}\n`;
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
