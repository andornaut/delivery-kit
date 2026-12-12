// Delivery Kit package identity and supported external coordinator CLI ranges.

export const PACKAGE = "@andornaut/delivery-kit";
/**
 * The coordinator-installed coordination-kit CLI releases whose review and event results this
 * runner accepts. A result from a CLI outside it defers reviews and event delivery.
 */
export const COORDINATOR_CLI_RANGE = ">=3.0.0 <12.0.0";
export const APP_COORDINATOR_CLI_RANGE = ">=7.8.0 <13.0.0";

declare const __DK_VERSION__: string;
/** The delivery-kit version the build embedded; source runs report "0.0.0-source". */
export const VERSION = typeof __DK_VERSION__ === "string" ? __DK_VERSION__ : "0.0.0-source";
/** Retain the status field for readers of older runner versions. */
export function coordinationKitReport(): { readonly bundled: null; readonly supported: string } {
  return { bundled: null, supported: APP_COORDINATOR_CLI_RANGE };
}

type Release = readonly [number, number, number];

/** A plain MAJOR.MINOR.PATCH release; prereleases and build metadata are not releases. */
function release(version: string): Release | null {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compare(left: Release, right: Release): number {
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

/** Whether a plain release satisfies every space-separated `<`, `<=`, `>`, `>=` or `=` comparator. */
export function satisfies(range: string, version: string): boolean {
  const target = release(version);
  if (target === null) {
    return false;
  }
  return range
    .trim()
    .split(/\s+/)
    .every((comparator) => {
      const match = /^(<=|>=|<|>|=)?(.+)$/.exec(comparator);
      const bound = release(match?.[2] ?? "");
      if (match === null || bound === null) {
        throw new Error(`unsupported range comparator: ${comparator}`);
      }
      const order = compare(target, bound);
      switch (match[1] ?? "=") {
        case "<":
          return order < 0;
        case "<=":
          return order <= 0;
        case ">":
          return order > 0;
        case ">=":
          return order >= 0;
        default:
          return order === 0;
      }
    });
}
