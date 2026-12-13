import { adapterOperator } from "../lib/delivery-adapter.ts";
import type { Layout } from "./game.ts";

/** Resolve the adapter's configured responsibility and check its current state. */
export function deliveryOperator(
  layout: Layout,
  env: NodeJS.ProcessEnv,
  appId: string,
  supervising = false,
): string | undefined {
  return layout.mode === "adapter" ? adapterOperator(layout, env, appId, supervising) : undefined;
}
