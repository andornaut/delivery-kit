import { realpathSync } from "node:fs";
import { join } from "node:path";

import { appLayout, loadLayout } from "./commands/game.ts";
import { currentResidentLayout } from "./commands/run.ts";
import { APP_COORDINATOR_CLI_RANGE } from "./compatibility.ts";
import { sleepMs } from "./lib/clock.ts";
import { loadProjectConfig } from "./lib/project-config.ts";
import {
  authorizeSelectedDelivery,
  dispatchDeliverySuccessor,
  runDeliverySuccessor,
  type SuccessorOwner,
} from "./lib/role-admission.ts";
import { busContext } from "./runner/context.ts";
import { type ResidentIdentity, runRunner } from "./runner/run.ts";
import type { CoordinatorDispatch } from "./seam/coordinator.ts";
import { busPaths } from "./state/paths.ts";
import { statusReport } from "./status/status.ts";

export {
  DELIVERY_ADMISSION_PIN,
  deliveryKitBuildSha256,
  runDeliverySuccessor,
  withDeliveryAdmission,
} from "./lib/role-admission.ts";

interface ResidentReadback {
  readonly drained: boolean;
  readonly idle: boolean;
  readonly idleBlockers: readonly string[];
  readonly reporterBlockers: readonly string[];
}

interface SelectedResident {
  readonly pid: number;
  readonly token: string;
  readonly stateDir: string;
  readonly installation: ResidentIdentity["installation"];
  readonly readback: () => ResidentReadback;
  readonly drain: (timeoutMs: number) => Promise<ResidentReadback>;
}

interface SelectedResidentOptions {
  readonly app: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  readonly onStarted: (resident: SelectedResident) => void;
}

/** Run one selected resident in the owner's dedicated process until shutdown. */
export async function runSelectedDeliveryResident(
  workspaceRoot: string,
  packageRoot: string,
  owner: SuccessorOwner,
  options: SelectedResidentOptions,
): Promise<void> {
  const workspace = realpathSync(workspaceRoot);
  const cliPath = join(realpathSync(packageRoot), "dist/cli.js");
  const layout = loadLayout(workspace, options.env);
  if (layout.mode !== "adapter" || layout.legacyWire) {
    throw new Error("Selected residence requires an app workspace adapter");
  }
  const game = appLayout(layout, options.app);
  const config = loadProjectConfig(game.configFile);
  const paths = busPaths(game.busDir);
  const authorize = async (): Promise<void> => {
    currentResidentLayout(layout, options.env, game);
    await authorizeSelectedDelivery(workspace, packageRoot, owner, game.appId, options.env);
  };
  await authorize();
  await runDeliverySuccessor(workspace, packageRoot, owner, ["--version", "--json"], (result) => {
    if (result.code !== 0) {
      throw new Error("Selected resident companion probe refused startup");
    }
  });
  options.signal.throwIfAborted();
  let identity: ResidentIdentity | undefined;
  let callbacks = 0;
  let lifecycle: "running" | "draining" | "drained" = "running";

  const dispatch: CoordinatorDispatch = async (args, signal, consume) => {
    const resident = identity;
    if (resident === undefined || lifecycle === "drained") {
      throw new Error("Selected resident is unavailable for callbacks");
    }
    callbacks += 1;
    try {
      return await dispatchDeliverySuccessor(
        workspace,
        packageRoot,
        owner,
        args,
        consume,
        () => {
          resident.assertCurrent();
        },
        signal,
      );
    } finally {
      callbacks -= 1;
    }
  };

  await runRunner(
    {
      allowDeparture: () => lifecycle === "running",
      allowObservation: () => lifecycle !== "drained",
      authorizeDeparture: authorize,
      cliPath,
      onStarted: (resident) => {
        identity = resident;
        const readback = (): ResidentReadback => {
          resident.assertCurrent();
          const state = statusReport(paths, game.repo, APP_COORDINATOR_CLI_RANGE, true, workspace);
          const settled = resident.settled() && callbacks === 0;
          return {
            drained: state.drained && settled,
            idle: state.idle && settled,
            idleBlockers: state.idle_blockers,
            reporterBlockers: state.reporter_blockers,
          };
        };
        const drain = async (timeoutMs: number): Promise<ResidentReadback> => {
          if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
            throw new Error("Selected resident drain needs a positive timeout");
          }
          if (lifecycle === "drained") {
            return readback();
          }
          if (lifecycle === "draining") {
            throw new Error("Selected resident drain is already active");
          }
          options.signal.throwIfAborted();
          lifecycle = "draining";
          const deadline = performance.now() + timeoutMs;
          try {
            resident.assertCurrent();
            await authorize();
            for (;;) {
              options.signal.throwIfAborted();
              const remaining = deadline - performance.now();
              if (remaining <= 0) {
                throw new Error("Selected resident did not drain before the deadline");
              }
              const state = readback();
              if (state.idle && state.drained) {
                // The synchronous draining transition above excludes another drain caller.
                // eslint-disable-next-line require-atomic-updates
                lifecycle = "drained";
                return state;
              }
              // eslint-disable-next-line no-await-in-loop
              await sleepMs(Math.min(250, remaining));
            }
          } finally {
            if (lifecycle === "draining") {
              lifecycle = "running";
            }
          }
        };
        options.onStarted({
          drain,
          installation: resident.installation,
          pid: resident.pid,
          readback,
          stateDir: resident.stateDir,
          token: resident.token,
        });
      },
      signal: options.signal,
    },
    (startCi, signal) =>
      busContext({ coordinatorDispatch: dispatch, signal, startCi }, layout, game, config),
  );
}
