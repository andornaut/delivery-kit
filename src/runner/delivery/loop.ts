import { cronOf } from "../../lib/cron.ts";
import { Interrupted } from "../../lib/exec.ts";
import { ensureDir, truncate, writeLines } from "../../lib/files.ts";
import { stamp, untilNext } from "../../lib/time.ts";
import type { BusContext } from "../context.ts";
import { beginDeliveryWork, endAlerts, endDeliveryWork } from "../session.ts";
import { reportDeliveryError, REQUEST_RETRY_SECONDS } from "./attempt.ts";
import { deliver } from "./deliver.ts";
import {
  claimRequest,
  finishRequest,
  pendingRequests,
  recoverRequests,
  type RequestStore,
  requestStore,
} from "./requests.ts";

/**
 * Where the delivery loop stands against the next scheduled delivery: `early` before it, `due`
 * within its first minute, `missed` once that minute has passed. A missed slot is never replayed.
 */
export function scheduledStep(now: number, next: number): "due" | "early" | "missed" {
  if (now < next) {
    return "early";
  }
  return now - next >= 60 ? "missed" : "due";
}

/** When request receipts that failed are tried again: at the next slot, or a minute later without one. */
function retryFrom(context: BusContext, next: number): number {
  return next === Infinity ? context.clock.now() + REQUEST_RETRY_SECONDS : next;
}

/** Claim and deliver the next pending request; false when none was claimed. */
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
    writeLines(paths.activeDelivery, String(now));
    let result: number;
    try {
      result = await deliver(context, { admission, requested: request, signal });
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
    truncate(paths.activeDelivery);
  }
  return true;
}

/** Deliver for the scheduled slot at `now`; an error that escapes the delivery is reported. */
async function serveSlot(context: BusContext, now: number, signal: AbortSignal): Promise<void> {
  const { activeDelivery } = context.paths;
  try {
    writeLines(activeDelivery, String(now));
    try {
      await deliver(context, { signal });
    } finally {
      truncate(activeDelivery);
    }
  } catch (error) {
    reportDeliveryError(context, String(now), error);
  }
}

/**
 * Serialized scheduled and requested deliveries until `signal` aborts. An unexpected error in one
 * delivery is reported for it and the schedule continues. After an unexpected request error,
 * requests wait for the next slot, or 60 seconds in one-off-only mode.
 */
export async function deliveryLoop(context: BusContext, signal: AbortSignal): Promise<void> {
  const { config, paths } = context;
  const cron = config.cron === undefined ? undefined : cronOf(config.cron);
  const { timezone } = context;
  const store = requestStore(context);
  ensureDir(paths.dir);
  truncate(paths.activeDelivery);
  try {
    const nextSlot = (now: number) =>
      cron === undefined ? Infinity : now + untilNext(timezone, cron, now);
    let next = nextSlot(context.clock.now());
    // Logged after the first clock reading: the contract harness waits for this line.
    const mode =
      cron === undefined ? "one-off deliveries only" : `next delivery ${stamp(timezone, next)}`;
    context.log(
      `started: ${mode}, deployment ${config.deploy?.mode ?? "none"}, ` +
        `failures go to ${context.failuresTo.join(", ")}`,
    );
    // Back off after unexpected request errors.
    let requestsFrom = 0;
    let brokenFrom = 0;
    let recovered = false;
    while (!signal.aborted) {
      let now = context.clock.now();
      const step = scheduledStep(now, next);
      if (step === "early") {
        let served = false;
        if (now >= requestsFrom) {
          try {
            const retry = now >= brokenFrom;
            if (!recovered && retry) {
              // eslint-disable-next-line no-await-in-loop
              await recoverRequests(store);
            }
            const { error, pending } = pendingRequests(paths);
            // A receipt that cannot be read yet may have been left started.
            recovered ||= retry && error === undefined;
            if (error !== undefined && retry) {
              // The other requests go on.
              reportDeliveryError(context, String(now), error, "requests");
              brokenFrom = retryFrom(context, next);
            }
            served =
              pending &&
              !signal.aborted &&
              // eslint-disable-next-line no-await-in-loop
              (await serveRequest(context, store, now, signal));
            if (error === undefined) {
              endAlerts(context, "requests");
            }
          } catch (error) {
            reportDeliveryError(context, String(now), error, "requests");
            requestsFrom = retryFrom(context, next);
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
    truncate(paths.activeDelivery);
  }
}
