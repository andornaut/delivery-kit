// Docker commands and argument rules for isolated containers.
//
// Every container runs as the dedicated uid 19001, which owns nothing on the host, with
// HOME=/tmp. Every host bind mount is read-only, and no container writes to the host:
// outputs, caches and scratch live in the container's own filesystem, tmpfs or named
// volumes, and the host user copies results out with `docker cp`.
//
// Host checkouts are group-readable only (umask 007), so a container that reads one through a
// read-only bind joins the checkout's group with --group-add; uid 19001 still owns nothing.
//
// A named volume mounted at /var/tmp copies that directory's mode (1777) when the volume is
// first created, so uid 19001 can write the npm cache inside it without a root step.

import { statSync } from "node:fs";

import { assertNotInterrupted, type Exec, type ExecResult } from "../lib/exec.ts";

const CONTAINER_USER = "19001:19001";
const VOLUME_TARGET = "/var/tmp";
const NPM_CACHE = `${VOLUME_TARGET}/npm`;

export function userArgs(): string[] {
  return ["--user", CONTAINER_USER, "-e", "HOME=/tmp"];
}

/** A read-only bind mount. There is no writable form. */
export function bindMount(source: string, target: string): string[] {
  if (/[,"]/.test(source) || /[,"]/.test(target)) {
    throw new Error(`bind mount paths must not contain a comma or quote: ${source}`);
  }
  return ["--mount", `type=bind,src=${source},dst=${target},readonly`];
}

/** The per-game named volume holding the gate's npm cache. */
export function npmVolume(game: string): string {
  return `delivery-kit-npm-${game}`;
}

/** Mount a named volume at /var/tmp and point npm's cache inside it. */
export function npmCacheArgs(volume: string): string[] {
  return [
    "--mount",
    `type=volume,src=${volume},dst=${VOLUME_TARGET}`,
    "-e",
    `npm_config_cache=${NPM_CACHE}`,
  ];
}

/** Read access to a host checkout: join its group, then bind it read-only at `target`. */
export function checkoutMount(source: string, target: string): string[] {
  return ["--group-add", String(statSync(source).gid), ...bindMount(source, target)];
}

export async function docker(
  exec: Exec,
  args: readonly string[],
  logFile?: string,
  timeoutMs?: number,
): Promise<ExecResult> {
  const result = await exec({
    args,
    command: "docker",
    ...(logFile === undefined ? {} : { logFile }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  // A gate stopped by the runner's shutdown is not a gate failure; removal still runs.
  return args[0] === "rm" ? result : assertNotInterrupted(`docker ${args[0] ?? ""}`, result);
}

/** The first line of a Docker diagnostic, or the exit status when it printed none. */
export function diagnostic(result: ExecResult): string {
  const line = `${result.stderr}\n${result.stdout}`
    .split("\n")
    .map((row) => row.trim())
    .find((row) => row !== "");
  return line ?? (result.status === null ? "no exit status" : `exit ${String(result.status)}`);
}
