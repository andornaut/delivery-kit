import { isRecord, SHA_PATTERN } from "../lib/values.ts";

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const REQUEST_STATES = ["finished", "interrupted", "pending", "rejected", "started"] as const;
type RequestState = (typeof REQUEST_STATES)[number];
const requestStates: ReadonlySet<unknown> = new Set(REQUEST_STATES);

export interface RequestRecord {
  id: string;
  state: RequestState;
  /** The exact local main SHA captured at request time. */
  head: string;
  reason?: string;
  departure_exit?: number;
  completion?: string;
}

/** Decode a durable request and bind its ID to the receipt filename. */
export function parseRequestReceipt(text: string, expectedId: string): RequestRecord {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) {
    throw new Error(`invalid request receipt ${expectedId}`);
  }
  const { completion, departure_exit, head, id, reason, state } = value;
  if (
    id !== expectedId ||
    !REQUEST_ID_PATTERN.test(expectedId) ||
    typeof head !== "string" ||
    !SHA_PATTERN.test(head) ||
    !requestStates.has(state) ||
    (reason !== undefined && typeof reason !== "string") ||
    (completion !== undefined && typeof completion !== "string") ||
    (departure_exit !== undefined &&
      (typeof departure_exit !== "number" || !Number.isSafeInteger(departure_exit)))
  ) {
    throw new Error(`invalid request receipt ${expectedId}`);
  }
  return value as Record<string, unknown> & RequestRecord;
}
