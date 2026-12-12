import { adapterOperator } from "../lib/delivery-adapter.ts";
import type { Layout } from "./game.ts";

/** A coordinated app always requires the consumer adapter's authorization. */
export function deliveryOperator(
  layout: Layout,
  env: NodeJS.ProcessEnv,
  appId: string,
  supervising = false,
): string | undefined {
  return layout.mode === "adapter" ? adapterOperator(layout, env, appId, supervising) : undefined;
}
