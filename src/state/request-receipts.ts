// Delivery request receipts in requests/, one per requested commit, each named `<sha>.json`.
import { isRecord, SHA_PATTERN } from "../lib/values.ts";

const REQUEST_STATES = ["finished", "interrupted", "pending", "rejected", "started"] as const;
type RequestState = (typeof REQUEST_STATES)[number];
const requestStates: ReadonlySet<unknown> = new Set(REQUEST_STATES);

export interface RequestRecord {
  state: RequestState;
  /** The exact local main SHA captured at request time; it identifies the request. */
  head: string;
  reason?: string;
  delivery_exit?: number;
}

/** Decode a durable request and bind its SHA to the receipt's file stem. */
export function parseRequestReceipt(text: string, stem: string): RequestRecord {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Reported below.
  }
  if (!isRecord(value)) {
    throw new Error(`invalid request receipt ${stem}`);
  }
  const { delivery_exit: exit, head, reason, state } = value;
  if (
    typeof head !== "string" ||
    !SHA_PATTERN.test(head) ||
    stem !== head ||
    !requestStates.has(state) ||
    (reason !== undefined && typeof reason !== "string") ||
    (exit !== undefined && (typeof exit !== "number" || !Number.isSafeInteger(exit)))
  ) {
    throw new Error(`invalid request receipt ${stem}`);
  }
  return {
    head,
    state: state as RequestState,
    ...(reason === undefined ? {} : { reason }),
    ...(exit === undefined ? {} : { delivery_exit: exit as number }),
  };
}
