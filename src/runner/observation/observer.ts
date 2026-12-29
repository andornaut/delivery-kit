import { untilMinuteAfter } from "../../lib/time.ts";
import type { BusContext } from "../context.ts";
import { deliveryRunnerReady } from "../session.ts";

/**
 * Measure from the start of the pass. If it crosses a minute boundary, start the next
 * pass immediately without replaying every missed minute.
 */
export async function observer(
  context: BusContext,
  signal: AbortSignal,
  beforePass: () => void,
): Promise<void> {
  while (!signal.aborted) {
    const now = context.clock.now();
    deliveryRunnerReady(context);
    beforePass();
    // eslint-disable-next-line no-await-in-loop
    await context.clock.sleep(untilMinuteAfter(now, context.clock.now()), signal);
  }
}
