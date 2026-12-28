// Failures that are tried again: the first of a run and each new cause stand out in the log, the
// repeats are routine, and the end of the run says how many there were.
import type { Log, LogLevel } from "./log.ts";
import { duration } from "./time.ts";

/**
 * What differs each time in the text of one cause: how long a connection took, which address of a host
 * it tried, and the random part of the name of a temporary file.
 */
const VARYING =
  /\b\d+ ms\b|\b\d+(?:\.\d+){3}\b|(?<![\w:])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])|\.[0-9a-f]{12}\.tmp\b/giu;

export class Repeats {
  readonly #log: Log;
  readonly #runs = new Map<string, { readonly cause: string; readonly count: number }>();

  constructor(log: Log) {
    this.#log = log;
  }

  /** Count a failure in `run`. Its level: `first`, or debug when the last one had the same cause. */
  level(run: string, cause: string, first: LogLevel = "warning"): LogLevel {
    const last = this.#runs.get(run);
    const same = cause.replace(VARYING, "");
    this.#runs.set(run, { cause: same, count: (last?.count ?? 0) + 1 });
    return last?.cause === same ? "debug" : first;
  }

  /** End `run`, if one is going on; logged when `what`, which works again, is given. */
  end(run: string, what?: string): void {
    const last = this.#runs.get(run);
    this.#runs.delete(run);
    if (last !== undefined && what !== undefined) {
      const failures = last.count === 1 ? "1 failure" : `${String(last.count)} failures`;
      this.#log(`${what} works again after ${failures}`);
    }
  }
}

/** When a failure is tried again. */
export function nextTry(seconds: number): string {
  return `next try in ${duration(seconds)}`;
}
