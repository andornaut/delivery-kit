import { cronOf } from "../../lib/cron.ts";
import { Interrupted } from "../../lib/exec.ts";
import { ensureDir, truncate, writeLines } from "../../lib/files.ts";
import { stamp, untilNext } from "../../lib/time.ts";
import type { BusContext } from "../context.ts";
import { beginDeliveryWork, endAlerts, endDeliveryWork } from "../session.ts";
import { reportDepartureError } from "./attempt.ts";
import { depart } from "./depart.ts";
import {
  claimRequest,
  finishRequest,
  hasPendingRequest,
  recoverRequests,
  type RequestStore,
  requestStore,
} from "./requests.ts";

/**
 * Where the departure loop stands against the next scheduled delivery: `early` before it, `due`
 * within its first minute, `missed` once that minute has passed. A missed slot is never replayed.
 */
export function scheduledStep(now: number, next: number): "due" | "early" | "missed" {
  if (now < next) {
    return "early";
  }
  return now - next >= 60 ? "missed" : "due";
}

/** Claim and depart the next pending request; false when none was claimed. */
async function serveRequest(
  context: BusContext,
  store: RequestStore,
  now: number,
  signal: AbortSignal,
): Promise<boolean> {
  const { paths } = context;
  const admission = beginDeliveryWork(context, "checking", null);
  let request: string | undefined;
  try {
    // Reserve before claiming: a pause cannot consume a pending receipt.
    request = admission === undefined ? undefined : await claimRequest(store);
  } finally {
    if (request === undefined && admission !== undefined) {
      endDeliveryWork(context, admission);
    }
  }
  if (request === undefined) {
    return false;
  }
  try {
    writeLines(paths.activeDeparture, String(now));
    let result: number;
    try {
      result = await depart(context, { admission, requestKey: request, signal });
    } catch (error) {
      if (!(error instanceof Interrupted)) {
        throw error;
      }
      // A shutdown leaves the receipt started; recoverRequests marks it interrupted.
      if (signal.aborted) {
        return true;
      }
      result = 1;
    }
    await finishRequest(store, request, result);
  } finally {
    if (admission !== undefined) {
      endDeliveryWork(context, admission);
    }
    truncate(paths.activeDeparture);
  }
  return true;
}

/** Depart for the scheduled slot at `now`; an error that escapes the departure is reported. */
async function serveSlot(context: BusContext, now: number, signal: AbortSignal): Promise<void> {
  const { activeDeparture } = context.paths;
  try {
    writeLines(activeDeparture, String(now));
    try {
      await depart(context, { signal });
    } finally {
      truncate(activeDeparture);
    }
  } catch (error) {
    reportDepartureError(context, String(now), error);
  }
}

/**
 * Serialized scheduled and requested departures until `signal` aborts. An unexpected error in one
 * departure is reported for it and the schedule continues. After an unexpected request error,
 * requests wait for the next slot, or 60 seconds in one-off-only mode.
 */
export async function departureLoop(context: BusContext, signal: AbortSignal): Promise<void> {
  const { config, paths } = context;
  const cron = config.cron === undefined ? undefined : cronOf(config.cron);
  const { timezone } = context;
  const store = requestStore(context);
  ensureDir(paths.dir);
  truncate(paths.activeDeparture);
  try {
    const nextSlot = (now: number) =>
      cron === undefined ? Infinity : now + untilNext(timezone, cron, now);
    let next = nextSlot(context.clock.now());
    // Logged after the first clock reading: the contract harness waits for this line.
    context.log(
      cron === undefined
        ? `bus: one-off only, deployment route ${config.deploy?.mode ?? "none"}`
        : `bus: scheduled ${cron.text} (${timezone}), deployment route ${config.deploy?.mode ?? "none"}; ` +
            `next delivery at ${stamp(timezone, next)}`,
    );
    // Back off after unexpected request errors.
    let requestsFrom = 0;
    let recovered = false;
    while (!signal.aborted) {
      let now = context.clock.now();
      const step = scheduledStep(now, next);
      if (step === "early") {
        let served = false;
        if (now >= requestsFrom) {
          try {
            if (!recovered) {
              // eslint-disable-next-line no-await-in-loop
              await recoverRequests(store);
              recovered = true;
            }
            served =
              hasPendingRequest(paths) &&
              !signal.aborted &&
              // eslint-disable-next-line no-await-in-loop
              (await serveRequest(context, store, now, signal));
            endAlerts(context, "requests");
          } catch (error) {
            reportDepartureError(context, String(now), error, "requests");
            requestsFrom = cron === undefined ? context.clock.now() + 60 : next;
          }
        }
        if (served) {
          now = context.clock.now();
          if (now >= next) {
            next = nextSlot(now);
          }
          continue;
        }
        // eslint-disable-next-line no-await-in-loop
        await context.clock.sleep(Math.min(next - now, 5), signal);
        continue;
      }
      // An active operation may cross deadlines. Never replay a missed scheduled slot.
      if (step === "missed") {
        next = nextSlot(now);
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      await serveSlot(context, now, signal);
      next = nextSlot(context.clock.now());
    }
  } finally {
    truncate(paths.activeDeparture);
  }
}
