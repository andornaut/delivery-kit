// The Coordination Kit installation Delivery Kit requires: its root, its CLI and the app checkouts
// its `role list` reports. Delivery Kit addresses apps by ID and never by path.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { join, resolve } from "node:path";

import { isFile } from "./files.ts";
import { errorMessage, isRecord } from "./values.ts";

export const COORDINATION_KIT_CLI = "node_modules/@andornaut/coordination-kit/dist/cli.js";
export const SUPPORTED_RANGE = ">=20.3.0 <21.0.0";
const SUPPORTED_MAJOR = 20;
/** The first minor release that reports each app's display name in `role list`. */
const SUPPORTED_MINOR = 3;
const TIMEOUT_MS = 30_000;
/** The Coordination Kit CLI exit for a refusal, with a JSON `{"error": CODE}` stderr line. */
export const EXIT_REFUSED = 3;
const ERROR_CODE = /^[a-z0-9][a-z0-9-]{0,63}$/u;
/** Agent session identity; a child never inherits it, so the store attributes it to the sender. */
const SESSION_ENV: ReadonlySet<string> = new Set(["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"]);

/** The environment of a Coordination Kit child: the caller's, without session identity. */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SESSION_ENV.has(name)));
}

/** Whether `version` is a release in the supported range. */
export function supportedVersion(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version);
  return (
    match !== null && Number(match[1]) === SUPPORTED_MAJOR && Number(match[2]) >= SUPPORTED_MINOR
  );
}

/**
 * The Coordination Kit root, as the coordination-kit CLI resolves it: `--root`, else a nonempty
 * `COORDINATION_KIT_ROOT`, else the working directory.
 */
export function coordinationRoot(
  env: NodeJS.ProcessEnv,
  cwd: string,
  explicit: string | undefined,
): string {
  return resolve(cwd, explicit ?? (env.COORDINATION_KIT_ROOT || "."));
}

/** A usable Coordination Kit installation. */
export interface CoordinationKit {
  readonly root: string;
  readonly cli: string;
  readonly version: string;
}

/**
 * A refusal with a kebab-case error code, such as `app-unknown`. A Delivery Kit refusal gives a
 * `reason`; a Coordination Kit refusal passes its code through without one.
 */
export class CoordinationRefusal extends Error {
  readonly code: string;
  readonly reason: string | undefined;

  constructor(code: string, message: string, reason?: string) {
    super(message);
    this.code = code;
    this.reason = reason;
  }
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

/** The installed CLI at `root`, checked with `--version --json`. Throws when it is unusable. */
export function openCoordinationKit(env: NodeJS.ProcessEnv, root: string): CoordinationKit {
  const cli = join(root, COORDINATION_KIT_CLI);
  if (!isFile(cli)) {
    throw new Error(`Coordination Kit is not installed: ${cli} is missing`);
  }
  const result = runCli(env, { cli, root }, ["--version", "--json"]);
  if (result.status !== 0) {
    throw failure("version check", result);
  }
  let version: unknown;
  try {
    version = (JSON.parse(result.stdout) as { version?: unknown }).version;
  } catch {
    version = undefined;
  }
  if (typeof version !== "string") {
    throw new Error("Coordination Kit version check reported no version");
  }
  if (!supportedVersion(version)) {
    throw new Error(`Coordination Kit ${version} is outside ${SUPPORTED_RANGE}`);
  }
  return { cli, root, version };
}

/**
 * The `error` code of a Coordination Kit refusal's stderr: the last line that is
 * `{"error": CODE}` with a well-formed code, or undefined.
 */
export function refusalCode(stderr: string): string | undefined {
  for (const line of stderr.trim().split("\n").reverse()) {
    try {
      const error = (JSON.parse(line) as { error?: unknown } | null)?.error;
      if (typeof error === "string" && ERROR_CODE.test(error)) {
        return error;
      }
    } catch {
      // Not the JSON refusal line.
    }
  }
  return undefined;
}

/** One app `role list` reports: its ID, display name and checkout, or null without one. */
export interface ListedApp {
  readonly app: string;
  /** The display name in operator-facing event details; the app ID when none is reported. */
  readonly name: string;
  readonly path: string | null;
}

/** What Delivery Kit reads from `role list`: the real root path and its apps. */
export interface RoleListing {
  readonly root: string;
  readonly apps: readonly ListedApp[];
}

/**
 * The root's `role list`, with each app path resolved against the reported `root` when relative.
 * A Coordination Kit refusal such as `config-missing` throws a CoordinationRefusal; any other
 * failure throws an Error.
 */
export function roleList(env: NodeJS.ProcessEnv, kit: CoordinationKit): RoleListing {
  const result = runCli(env, kit, ["role", "list"]);
  if (result.status === EXIT_REFUSED) {
    const code = refusalCode(result.stderr) ?? "refused";
    throw new CoordinationRefusal(code, `Coordination Kit role list refused: ${code}`);
  }
  if (result.status !== 0) {
    throw failure("role list", result);
  }
  let listed: unknown;
  try {
    listed = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`Coordination Kit role list printed no JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  if (
    !isRecord(listed) ||
    typeof listed.root !== "string" ||
    listed.root === "" ||
    !Array.isArray(listed.apps)
  ) {
    throw new Error("Coordination Kit role list reported no root and apps");
  }
  const root = listed.root;
  const apps = listed.apps.filter(isRecord).flatMap((entry): ListedApp[] => {
    if (typeof entry.app !== "string") {
      return [];
    }
    const path = typeof entry.path === "string" && entry.path !== "" ? entry.path : null;
    const name = typeof entry.name === "string" && entry.name !== "" ? entry.name : entry.app;
    return [{ app: entry.app, name, path: path === null ? null : resolve(root, path) }];
  });
  return { apps, root: resolve(root) };
}
