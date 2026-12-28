// The Coordination Kit installation Delivery Kit requires: its root, its CLI and the project checkouts
// its `session list` reports. Delivery Kit addresses projects by ID and never by path.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { join, resolve } from "node:path";

import { primaryPath } from "./checkout.ts";
import { isFile } from "./files.ts";
import { Refusal } from "./problems.ts";
import { errorMessage, isRecord } from "./values.ts";

export const COORDINATION_KIT_CLI = "node_modules/@andornaut/coordination-kit/dist/cli.js";
/**
 * The Coordination Kit interface Delivery Kit works with. Coordination Kit changes the number when
 * its interface changes incompatibly.
 */
const COORDINATION_INTERFACE = 5;
const TIMEOUT_MS = 30_000;
/** The Coordination Kit CLI exit for a refusal, with a JSON `{"error": CODE}` stderr line. */
export const EXIT_REFUSED = 3;
const ERROR_CODE = /^[a-z0-9][a-z0-9-]{0,63}$/u;
/** Agent session identity; a child never inherits it, so the store attributes it to the sender. */
const SESSION_ENV: ReadonlySet<string> = new Set([
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
  "COORDINATION_KIT_VIBE_ADDRESS",
  "PI_ROAM_SESSION_ID",
  "PI_SESSION_ID",
  "VIBE_SESSION",
]);

/** The environment of a Coordination Kit child: the caller's, without session identity. */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SESSION_ENV.has(name)));
}

/** Why an installed Coordination Kit is unsupported, or undefined when it is supported. */
export function unsupported(version: string, contract: unknown): string | undefined {
  return contract === COORDINATION_INTERFACE
    ? undefined
    : `Coordination Kit ${version} has interface ${JSON.stringify(contract) ?? "none"}, ` +
        `not ${String(COORDINATION_INTERFACE)}; install a Delivery Kit release that supports it`;
}

/**
 * The Coordination Kit root: `--root`, else a nonempty `COORDINATION_KIT_ROOT`, else the working
 * directory. A directory in a linked worktree means the same directory of the primary checkout.
 */
export function coordinationRoot(
  env: NodeJS.ProcessEnv,
  cwd: string,
  explicit: string | undefined,
): string {
  return primaryPath(resolve(cwd, explicit ?? (env.COORDINATION_KIT_ROOT || ".")));
}

/** A usable Coordination Kit installation. */
export interface CoordinationKit {
  readonly root: string;
  readonly cli: string;
  readonly version: string;
}

/** The first line of trimmed `text`, bounded to 200 characters. */
export function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.slice(0, 200) ?? "";
}

function runCli(
  env: NodeJS.ProcessEnv,
  kit: { readonly cli: string; readonly root: string },
  args: readonly string[],
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [kit.cli, "--root", kit.root, ...args], {
    cwd: kit.root,
    encoding: "utf8",
    env: childEnv(env),
    stdio: ["ignore", "pipe", "pipe"],
    timeout: TIMEOUT_MS,
  });
}

function failure(command: string, result: SpawnSyncReturns<string>): Error {
  const cause = result.error?.message ?? firstLine(result.stderr);
  return new Error(`Coordination Kit ${command} exited ${String(result.status)}: ${cause}`);
}

/**
 * The installed CLI at `root`, checked with `--version --format json`. A missing CLI
 * (`kit-missing`) and an unsupported interface (`kit-unsupported`) throw a Refusal; a
 * CLI that does not run throws an Error.
 */
export function openCoordinationKit(env: NodeJS.ProcessEnv, root: string): CoordinationKit {
  const cli = join(root, COORDINATION_KIT_CLI);
  if (!isFile(cli)) {
    throw new Refusal("kit-missing", `Coordination Kit is not installed: ${cli} is missing`);
  }
  const result = runCli(env, { cli, root }, ["--version", "--format", "json"]);
  if (result.status !== 0) {
    throw failure("version check", result);
  }
  let report: { interface?: unknown; version?: unknown } | null;
  try {
    report = JSON.parse(result.stdout) as typeof report;
  } catch {
    report = null;
  }
  const version = report?.version;
  if (typeof version !== "string") {
    throw new Refusal("kit-unsupported", `Coordination Kit at ${cli} reports no version as JSON`);
  }
  const reason = unsupported(version, report?.interface);
  if (reason !== undefined) {
    throw new Refusal("kit-unsupported", reason);
  }
  return { cli, root, version };
}

/**
 * A Coordination Kit refusal from its stderr: the last line that is `{"error": CODE}` with a
 * well-formed code, and its `reason` if any; or undefined.
 */
export function refusalOf(
  stderr: string,
): { readonly code: string; readonly reason: string | undefined } | undefined {
  for (const line of stderr.trim().split("\n").reverse()) {
    try {
      const { error, reason } =
        (JSON.parse(line) as { error?: unknown; reason?: unknown } | null) ?? {};
      if (typeof error === "string" && ERROR_CODE.test(error)) {
        return { code: error, reason: typeof reason === "string" ? reason : undefined };
      }
    } catch {
      // Not the JSON refusal line.
    }
  }
  return undefined;
}

/** One project `session list` reports: its ID and checkout, or null without one. */
export interface ListedProject {
  readonly project: string;
  readonly path: string | null;
}

/** What Delivery Kit reads from `session list`: the real root path, its projects and role addresses. */
export interface ProjectListing {
  readonly root: string;
  readonly projects: readonly ListedProject[];
  /** The address of each role; empty when Coordination Kit reports none. */
  readonly roles: readonly string[];
}

/**
 * The root's `session list`, with each project path resolved against the reported `root` when relative.
 * A Coordination Kit refusal such as `config-missing` throws a Refusal with its code and reason;
 * any other failure throws an Error.
 */
export function listProjects(env: NodeJS.ProcessEnv, kit: CoordinationKit): ProjectListing {
  const result = runCli(env, kit, ["session", "list", "--format", "json"]);
  if (result.status === EXIT_REFUSED) {
    const refused = refusalOf(result.stderr);
    throw new Refusal(
      refused?.code ?? "kit-refused",
      refused === undefined
        ? "Coordination Kit session list refused without a code"
        : refused.reason,
    );
  }
  if (result.status !== 0) {
    throw failure("session list", result);
  }
  let listed: unknown;
  try {
    listed = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`Coordination Kit session list printed no JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  if (
    !isRecord(listed) ||
    typeof listed.root !== "string" ||
    listed.root === "" ||
    !Array.isArray(listed.projects)
  ) {
    throw new Error("Coordination Kit session list reported no root and projects");
  }
  const root = listed.root;
  const projects = listed.projects.filter(isRecord).flatMap((entry): ListedProject[] => {
    if (typeof entry.project !== "string") {
      return [];
    }
    const path = typeof entry.path === "string" && entry.path !== "" ? entry.path : null;
    return [{ path: path === null ? null : resolve(root, path), project: entry.project }];
  });
  const roles = (Array.isArray(listed.roles) ? listed.roles : [])
    .filter(isRecord)
    .flatMap(({ address }) => (typeof address === "string" ? [address] : []));
  return { projects, roles, root: resolve(root) };
}
