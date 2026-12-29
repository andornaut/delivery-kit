// The contract harness can step virtual time by changing the clock file or appending
// offsets. With maxRealSleep, even a long sleep notices the change at the next slice.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { type Clock, sleepMs } from "./clock.ts";

const TEST_CLOCK_VARIABLE = "DELIVERY_KIT_TEST_CLOCK";

interface ClockFile {
  readonly epoch: number;
  readonly realStartMs: number;
  readonly speed: number;
  readonly maxRealSleep?: number;
}

function offsets(path: string): number {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .reduce((sum, line) => sum + Number(line), 0);
  } catch {
    return 0;
  }
}

function readClockFile(file: string): ClockFile {
  const value = JSON.parse(readFileSync(file, "utf8")) as ClockFile;
  const valid =
    [value.epoch, value.realStartMs, value.speed].every(Number.isFinite) &&
    value.speed > 0 &&
    (value.maxRealSleep === undefined ||
      (Number.isFinite(value.maxRealSleep) && value.maxRealSleep > 0));
  if (!valid) {
    throw new Error(
      [
        `${TEST_CLOCK_VARIABLE}: ${file} must hold finite epoch, realStartMs and speed,`,
        "and a positive maxRealSleep if set",
      ].join(" "),
    );
  }
  return value;
}

export function testClock(env: NodeJS.ProcessEnv): Clock | undefined {
  const file = env[TEST_CLOCK_VARIABLE];
  if (file === undefined || file === "") {
    return undefined;
  }
  let current = readClockFile(file);
  const offsetsFile = join(dirname(file), "clock-offsets");
  const refresh = (): ClockFile => {
    try {
      current = readClockFile(file);
    } catch {
      // Keep the last valid settings if the harness is rewriting the clock file.
    }
    return current;
  };
  const exact = (): number => {
    const value = refresh();
    return (
      value.epoch + offsets(offsetsFile) + ((Date.now() - value.realStartMs) * value.speed) / 1000
    );
  };
  return {
    now: () => Math.floor(exact()),
    sleep: async (seconds, signal) => {
      const target = exact() + Math.max(0, seconds);
      for (;;) {
        const remaining = target - exact();
        if (remaining <= 0 || signal?.aborted === true) {
          return;
        }
        const { maxRealSleep, speed } = current;
        const slice = (remaining * 1000) / speed;
        // eslint-disable-next-line no-await-in-loop
        await sleepMs(
          maxRealSleep === undefined ? slice : Math.min(slice, maxRealSleep * 1000),
          signal,
        );
      }
    },
  };
}

/** Context options for the test override: `clock` when it is set. */
export function testOptions(env: NodeJS.ProcessEnv): { readonly clock?: Clock } {
  const clock = testClock(env);
  return clock === undefined ? {} : { clock };
}
