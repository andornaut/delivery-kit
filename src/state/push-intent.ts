// The push intent: the push a departure is about to make, written durably before it pushes and
// removed once the push and its outcome are recorded. A leftover intent is reconciled by the next
// departure against the remote main.
import { readJsonIfExists, removeDurable, writeJsonDurable } from "../lib/durable.ts";
import { isRecord, SHA_PATTERN } from "../lib/values.ts";
import type { BusPaths } from "./paths.ts";

export interface PushIntent {
  readonly schema: 1;
  readonly sha: string;
  /** The departure's event key. */
  readonly key: string;
  /** False for a docs-only push, which skips the gate. */
  readonly gated: boolean;
  /** Whether the pushed range needs a deployment. */
  readonly deploy: boolean;
}

export function writePushIntent(paths: BusPaths, intent: Omit<PushIntent, "schema">): void {
  writeJsonDurable(paths.pushIntent, { schema: 1, ...intent });
}

/** The recorded intent, undefined when there is none, or "invalid" when it is unusable. */
export function readPushIntent(paths: BusPaths): PushIntent | "invalid" | undefined {
  let value: unknown;
  try {
    value = readJsonIfExists(paths.pushIntent);
  } catch {
    return "invalid";
  }
  if (value === undefined) {
    return undefined;
  }
  return isRecord(value) &&
    value.schema === 1 &&
    typeof value.sha === "string" &&
    SHA_PATTERN.test(value.sha) &&
    typeof value.key === "string" &&
    typeof value.gated === "boolean" &&
    typeof value.deploy === "boolean"
    ? (value as unknown as PushIntent)
    : "invalid";
}

export function clearPushIntent(paths: BusPaths): void {
  removeDurable(paths.pushIntent);
}
