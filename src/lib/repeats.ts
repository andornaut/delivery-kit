// Failures that are tried again: the first of a run and each new cause stand out in the log, the
// repeats are routine, and the end of the run says how many there were.
import type { Log, LogLevel } from "./log.ts";
import { duration } from "./time.ts";

export class Repeats {
  readonly #log: Log;
  readonly #runs = new Map<string, { readonly cause: string; readonly count: number }>();

  constructor(log: Log) {
    this.#log = log;
  }

  /** Count a failure in `run`. Its level: `first`, or debug when the last one had the same cause. */
  level(run: string, cause: string, first: LogLevel = "warning"): LogLevel {
    const last = this.#runs.get(run);
    this.#runs.set(run, { cause, count: (last?.count ?? 0) + 1 });
    return last?.cause === cause ? "debug" : first;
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
