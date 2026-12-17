// The runner's per-minute observer: the pre-pass refresh of CI watches and pending deployments.
import { untilMinuteAfter } from "../../lib/time.ts";
import type { BusContext } from "../context.ts";
import { deliveryRunnerReady } from "../session.ts";

/**
 * One observer pass per minute, each running `beforePass`. Each wakeup is at the start of the
 * minute after the previous pass's reading, so a pass that runs past a minute boundary does not
 * skip the next one.
 */
export async function observer(
  context: BusContext,
  signal: AbortSignal,
  beforePass: () => void,
  allowPass: () => boolean = () => true,
  markPass: (active: boolean) => void = () => {},
): Promise<void> {
  while (!signal.aborted) {
    const now = context.clock.now();
    if (allowPass()) {
      markPass(true);
      try {
        deliveryRunnerReady(context);
        beforePass();
      } finally {
        markPass(false);
      }
    }
    // eslint-disable-next-line no-await-in-loop
    await context.clock.sleep(untilMinuteAfter(now, context.clock.now()), signal);
  }
}
