// The service manager of the platform that a command runs on: systemd on Linux, launchd on macOS.
import { realpathSync } from "node:fs";

import { isFile, readText } from "../lib/files.ts";
import type { Problem } from "../lib/problems.ts";
import { agentFile, agentPlist, agentSettings, launchAgent } from "./launchd.ts";
import { commandRunner, type RunnerService } from "./service.ts";
import {
  enabledUnit,
  systemdUnit,
  unitFile,
  unitOfProcess,
  unitSettings,
  unitText,
} from "./systemd.ts";

export interface Host {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}

/** `status` has little time, and works without the name. */
const NAME_TIMEOUT_MS = 1000;

/** `workspace` as macOS stores it: a caller may write another case, and the label depends on the path. */
const trueCase = (workspace: string): string => realpathSync.native(workspace);

/** The installed service of `workspace`, or null without one or on another platform. */
export function installedService({ env, platform }: Host, workspace: string): RunnerService | null {
  switch (platform) {
    case "linux":
      return systemdUnit(env, workspace);
    case "darwin":
      return launchAgent(env, trueCase(workspace));
    default:
      return null;
  }
}

/** The service that still starts a runner of `from` at login, after its workspace moved to `to`, or null. */
export function leftService({ env, platform }: Host, from: string, to: string): Problem | null {
  const code = "service-old-path";
  if (platform === "linux") {
    const name = enabledUnit(env, from);
    const enable = `systemctl --user enable "$(systemd-escape --path --template=delivery-kit@.service '${to}')"`;
    return name === null
      ? null
      : {
          code,
          message:
            `${name} still starts a runner in the old folder at login: run ` +
            `systemctl --user disable '${name}' and then ${enable}`,
        };
  }
  const path = platform === "darwin" ? agentFile(env, from) : "";
  return isFile(path)
    ? {
        code,
        message:
          "still starts a runner in the old folder at login: delete it, and install the file that " +
          `delivery-kit runner service --workspace '${to}' prints`,
        path,
      }
    : null;
}

/** The name of the service whose main process is `pid`, the runner of `workspace`; null when unknown. */
export function serviceOfRunner(
  { env, platform }: Host,
  workspace: string,
  pid: number,
): string | null {
  if (platform === "linux") {
    return unitOfProcess(pid);
  }
  if (platform !== "darwin") {
    return null;
  }
  try {
    const agent = launchAgent(env, trueCase(workspace), commandRunner(env, NAME_TIMEOUT_MS));
    return agent?.state().pid === pid ? agent.name : null;
  } catch {
    return null;
  }
}

/** The file that installs the service. systemd's is a template for every workspace, so it needs no `workspace`. */
export function serviceFile(
  platform: NodeJS.Platform,
  input: { readonly node: string; readonly path: string; readonly workspace: () => string },
): string {
  const { node, path, workspace } = input;
  switch (platform) {
    case "linux":
      return unitText({ node, path });
    case "darwin":
      return agentPlist({ node, path, workspace: trueCase(workspace()) });
    default:
      throw new Error(`there is no service for ${platform}`);
  }
}

/**
 * The installed file of the service of `workspace`, and whether it differs from the one that this Delivery
 * Kit prints, apart from the paths of Node and `PATH`. Null without a file that can be read.
 */
export function installedFile(
  { env, platform }: Host,
  workspace: string,
): { readonly outdated: boolean; readonly path: string } | null {
  if (platform !== "linux" && platform !== "darwin") {
    return null;
  }
  const mac = platform === "darwin";
  const path = mac ? agentFile(env, trueCase(workspace)) : unitFile(env, workspace);
  const text = path && readText(path);
  // A binary property list cannot be compared.
  if (!path || !text || text.startsWith("bplist")) {
    return null;
  }
  const settings = mac ? agentSettings : unitSettings;
  const printed = serviceFile(platform, {
    node: "/node",
    path: "/bin",
    workspace: () => workspace,
  });
  return { outdated: settings(text) !== settings(printed), path };
}
