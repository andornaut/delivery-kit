import { isRecord, SHA_PATTERN } from "../lib/values.ts";

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

type RequestState = "finished" | "interrupted" | "pending" | "rejected" | "started";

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
    (state !== "pending" &&
      state !== "started" &&
      state !== "finished" &&
      state !== "rejected" &&
      state !== "interrupted") ||
    (reason !== undefined && typeof reason !== "string") ||
    (completion !== undefined && typeof completion !== "string") ||
    (departure_exit !== undefined &&
      (typeof departure_exit !== "number" || !Number.isSafeInteger(departure_exit)))
  ) {
    throw new Error(`invalid request receipt ${expectedId}`);
  }
  return {
    ...value,
    head,
    id,
    state,
    ...(reason === undefined ? {} : { reason }),
    ...(departure_exit === undefined ? {} : { departure_exit }),
    ...(completion === undefined ? {} : { completion }),
  };
}
