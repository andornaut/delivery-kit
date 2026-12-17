// The runner's per-minute observer: the pre-pass refresh and scheduled-slot reports. It never
// replays a missed slot.
import { minuteSlots, untilMinuteAfter } from "../../lib/time.ts";
import type { BusContext } from "../context.ts";
import { deliveryRunnerReady } from "../session.ts";
import { readSlotState, reportScheduledTick, slotDetail } from "./scheduled-status.ts";

/** One observer pass: scheduled-slot reports for each departure slot since the last pass. */
function observe(context: BusContext, after: number, now: number): void {
  const { config } = context;
  if (config.reports.scheduledTicks) {
    const minutes = config.schedule.departures.map((departure) => Number.parseInt(departure, 10));
    for (const slot of minuteSlots(config.schedule.timezone, minutes, after, now)) {
      reportScheduledTick(context, slot, slotDetail(readSlotState(context.paths), slot));
    }
  }
}

/**
 * One observer pass per minute, each after `beforePass`. Each wakeup is at the start of the minute
 * after the previous pass's reading, so a pass that runs past a minute boundary still observes
 * that minute.
 */
export async function observer(
  context: BusContext,
  signal: AbortSignal,
  beforePass: () => void,
  allowPass: () => boolean = () => true,
  markPass: (active: boolean) => void = () => {},
): Promise<void> {
  let previous = context.clock.now();
  while (!signal.aborted) {
    const now = context.clock.now();
    if (allowPass()) {
      markPass(true);
      try {
        deliveryRunnerReady(context);
        beforePass();
        try {
          observe(context, previous, now);
        } catch (error) {
          context.log(`bus: observer: ${String(error)}`);
        }
      } finally {
        markPass(false);
      }
    }
    previous = now;
    // eslint-disable-next-line no-await-in-loop
    await context.clock.sleep(untilMinuteAfter(now, context.clock.now()), signal);
  }
}
