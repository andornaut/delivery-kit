// Delivery request receipts in requests/, each named by the SHA-256 of its key, because a key can
// exceed a file name.
import { createHash } from "node:crypto";

import { isRecord, SHA_PATTERN } from "../lib/values.ts";

/** A delivery request key: 1 to 256 characters from `[A-Za-z0-9._:-]`. */
export const REQUEST_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/u;

const REQUEST_STATES = ["finished", "interrupted", "pending", "rejected", "started"] as const;
type RequestState = (typeof REQUEST_STATES)[number];
const requestStates: ReadonlySet<unknown> = new Set(REQUEST_STATES);

export interface RequestRecord {
  key: string;
  state: RequestState;
  /** The exact local main SHA captured at request time. */
  head: string;
  reason?: string;
  delivery_exit?: number;
  completion?: string;
}

/** The receipt file stem for a key. */
export function receiptStem(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** Decode a durable request and bind its key to the receipt's file stem. */
export function parseRequestReceipt(text: string, stem: string): RequestRecord {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) {
    throw new Error(`invalid request receipt ${stem}`);
  }
  const { completion, delivery_exit: exit, head, key, reason, state } = value;
  if (
    typeof key !== "string" ||
    !REQUEST_KEY_PATTERN.test(key) ||
    stem !== receiptStem(key) ||
    typeof head !== "string" ||
    !SHA_PATTERN.test(head) ||
    !requestStates.has(state) ||
    (reason !== undefined && typeof reason !== "string") ||
    (completion !== undefined && typeof completion !== "string") ||
    (exit !== undefined && (typeof exit !== "number" || !Number.isSafeInteger(exit)))
  ) {
    throw new Error(`invalid request receipt ${stem}`);
  }
  return {
    head,
    key,
    state: state as RequestState,
    ...(reason === undefined ? {} : { reason }),
    ...(exit === undefined ? {} : { delivery_exit: exit as number }),
    ...(completion === undefined ? {} : { completion }),
  };
}
