// Delivery Kit's JSON writer: compact JSON with object keys in sorted order at every depth, except
// that `schema` leads, so output lines and receipts are deterministic.
import { isRecord } from "./values.ts";

function keyOrder(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  if (left === "schema" || right === "schema") {
    return left === "schema" ? -1 : 1;
  }
  return left < right ? -1 : 1;
}

export function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, nested: unknown) =>
    isRecord(nested)
      ? Object.fromEntries(
          Object.keys(nested)
            .sort(keyOrder)
            .map((key) => [key, nested[key]]),
        )
      : nested,
  );
}
