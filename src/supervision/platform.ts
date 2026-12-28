// The service manager of the platform that a command runs on: systemd on Linux, launchd on macOS.
import { realpathSync } from "node:fs";

import { readText } from "../lib/files.ts";
import { agentFile, agentPlist, agentSettings, launchAgent } from "./launchd.ts";
import { commandRunner, type RunnerService } from "./service.ts";
import { systemdUnit, unitFile, unitOfProcess, unitSettings, unitText } from "./systemd.ts";

export interface Host {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}

/** `status` has little time, and works without the name. */
const NAME_TIMEOUT_MS = 1000;

/** `root` as macOS stores it: a caller may write another case, and the label depends on the path. */
const trueCase = (root: string): string => realpathSync.native(root);

/** The installed service of `root`, or null without one or on another platform. */
export function installedService({ env, platform }: Host, root: string): RunnerService | null {
  switch (platform) {
    case "linux":
      return systemdUnit(env, root);
    case "darwin":
      return launchAgent(env, trueCase(root));
    default:
      return null;
  }
}

/** The name of the service whose main process is `pid`, the runner of `root`; null when unknown. */
export function serviceOfRunner({ env, platform }: Host, root: string, pid: number): string | null {
  if (platform === "linux") {
    return unitOfProcess(pid);
  }
  if (platform !== "darwin") {
    return null;
  }
  try {
    const agent = launchAgent(env, trueCase(root), commandRunner(env, NAME_TIMEOUT_MS));
    return agent?.state().pid === pid ? agent.name : null;
  } catch {
    return null;
  }
}

/** The file that installs the service. systemd's is a template for every root, so it needs no `root`. */
export function serviceFile(
  platform: NodeJS.Platform,
  input: { readonly node: string; readonly path: string; readonly root: () => string },
): string {
  const { node, path, root } = input;
  switch (platform) {
    case "linux":
      return unitText({ node, path });
    case "darwin":
      return agentPlist({ node, path, root: trueCase(root()) });
    default:
      throw new Error(`there is no service for ${platform}`);
  }
}

/**
 * The installed file of the service of `root`, and whether it differs from the one that this Delivery
 * Kit prints, apart from the paths of Node and `PATH`. Null without a file that can be read.
 */
export function installedFile(
  { env, platform }: Host,
  root: string,
): { readonly outdated: boolean; readonly path: string } | null {
  if (platform !== "linux" && platform !== "darwin") {
    return null;
  }
  const mac = platform === "darwin";
  const path = mac ? agentFile(env, trueCase(root)) : unitFile(env, root);
  const text = path && readText(path);
  // A binary property list cannot be compared.
  if (!path || !text || text.startsWith("bplist")) {
    return null;
  }
  const settings = mac ? agentSettings : unitSettings;
  const printed = serviceFile(platform, { node: "/node", path: "/bin", root: () => root });
  return { outdated: settings(text) !== settings(printed), path };
}
