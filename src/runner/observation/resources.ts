// Reporting-only resource information. Worktrees, branches and containers
// are never removed here.
import { appendFileSync } from "node:fs";
import { loadavg, uptime } from "node:os";

import { GATE_LABEL } from "../../gate/gate.ts";
import { zonedParts } from "../../lib/time.ts";
import { errorMessage } from "../../lib/values.ts";
import type { BusContext } from "../context.ts";

/** `%Y-%m-%d %H:%M:%S %Z` in `timezone`. */
export function clockLine(timezone: string, epoch: number): string {
  const p = zonedParts(timezone, epoch);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${pad(p.minute)}:${pad(p.second)} ${p.zone}`;
}

/** uptime(1)'s up-time and load averages, read from node:os rather than a child process. */
export function uptimeLine(seconds: number, loads: readonly number[]): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const up = `${days > 0 ? `${days} day${days === 1 ? "" : "s"}, ` : ""}${hours}:${String(minutes).padStart(2, "0")}`;
  return `up ${up},  load average: ${loads.map((load) => load.toFixed(2)).join(", ")}`;
}

async function resourceReport(
  context: Pick<
    BusContext,
    "clock" | "config" | "exec" | "game" | "loadAverage" | "log" | "timezone"
  >,
): Promise<string> {
  const lines = [
    clockLine(context.timezone, context.clock.now()),
    // The one-minute value is the load departures compare, including a test override.
    uptimeLine(uptime(), [context.loadAverage(), ...loadavg().slice(1)]),
  ];
  const containers = await context
    .exec({
      args: [
        "ps",
        "--filter",
        `label=${GATE_LABEL}=${context.game.id}`,
        "--format",
        "{{.Names}} {{.Status}}",
      ],
      command: "docker",
    })
    .catch((error: unknown) => errorMessage(error));
  if (typeof containers === "string" || containers.status !== 0) {
    const cause =
      typeof containers === "string"
        ? containers
        : containers.stderr.trim().split("\n")[0] || `exit ${String(containers.status)}`;
    context.log(`bus: resource sample lists no gate containers: docker ps failed (${cause})`);
  } else {
    lines.push(...containers.stdout.split("\n").filter((line) => line !== ""));
  }
  return `${lines.join("\n")}\n`;
}

/** The runner's 1800 s reporting-only sampler, appending to resources.log until stopped. */
export async function sampleResources(context: BusContext, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      // The sampler is sequential by design.
      // eslint-disable-next-line no-await-in-loop
      appendFileSync(context.paths.resourcesLog, await resourceReport(context), { mode: 0o600 });
    } catch (error) {
      context.log(`bus: resource sample failed: ${String(error)}`);
    }
    // eslint-disable-next-line no-await-in-loop
    await context.clock.sleep(1800, signal);
  }
}
