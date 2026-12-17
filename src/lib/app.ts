// The app a command operates on: its checkout, its delivery-kit.json and its bus state directory.
// The configuration lives in the checkout, or outside it for a shared repository (external mode).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { loadProjectConfig, type ProjectConfig } from "./project-config.ts";

export const CONFIG_FILE = "delivery-kit.json";

export interface DeliveryApp {
  /** The app ID: the Coordination Kit app and delivery-kit.json `app`. */
  readonly id: string;
  /** The display name from delivery-kit.json `name`. */
  readonly name: string;
  /** The real path of the app checkout. */
  readonly repo: string;
  readonly configFile: string;
  /** The bus state directory: runner state, locks, outbox and receipts. */
  readonly busDir: string;
}

/** Absolute app checkout, configuration and state paths. */
export interface AppLocation {
  readonly repo: string;
  readonly config: string;
  readonly state: string;
}

/** The real path of the checkout's Git common directory, shared by all its worktrees. */
function gitCommonDir(repo: string): string {
  const output = execFileSync(
    "git",
    ["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return realpathSync(output.trimEnd());
}

/**
 * The external root of a checkout: `$XDG_DATA_HOME` when absolute, else `$HOME/.local/share`,
 * then `delivery-kit/projects/<sha256 hex of the real Git common directory>`.
 */
export function externalRoot(env: NodeJS.ProcessEnv, repo: string): string {
  const key = createHash("sha256").update(gitCommonDir(repo)).digest("hex");
  const data =
    env.XDG_DATA_HOME !== undefined && isAbsolute(env.XDG_DATA_HOME)
      ? env.XDG_DATA_HOME
      : join(env.HOME || homedir(), ".local", "share");
  return join(data, "delivery-kit", "projects", key);
}

function exists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/**
 * The paths of a checkout: `<checkout>/delivery-kit.json` with state in
 * `<checkout>/.delivery-kit/bus` when that file exists, else `delivery-kit.json` and `bus` in the
 * external root. Throws when neither configuration exists.
 */
export function locateApp(env: NodeJS.ProcessEnv, checkout: string): AppLocation {
  const repo = realpathSync(checkout);
  const inRepo = join(repo, CONFIG_FILE);
  if (exists(inRepo)) {
    return { config: inRepo, repo, state: join(repo, ".delivery-kit", "bus") };
  }
  let root: string;
  try {
    root = externalRoot(env, repo);
  } catch {
    throw new Error(`no ${inRepo}, and ${repo} is not a Git checkout for external configuration`);
  }
  const external = join(root, CONFIG_FILE);
  if (!exists(external)) {
    throw new Error(
      `no delivery configuration: create ${inRepo}, or ${external} to leave the repository unchanged`,
    );
  }
  return { config: external, repo, state: join(root, "bus") };
}

/** The problem when delivery-kit.json `app` is not the addressed app, else undefined. */
export function appMismatch(
  location: AppLocation,
  config: ProjectConfig,
  app: string,
): string | undefined {
  return config.app === app
    ? undefined
    : `${location.config}: /app: is ${config.app}, not the addressed app ${app}`;
}

/** Load the app's delivery-kit.json; throws when it is invalid or names another app. */
export function loadApp(
  location: AppLocation,
  app: string,
): { readonly app: DeliveryApp; readonly config: ProjectConfig } {
  const config = loadProjectConfig(location.config);
  const mismatch = appMismatch(location, config, app);
  if (mismatch !== undefined) {
    throw new Error(mismatch);
  }
  return {
    app: {
      busDir: location.state,
      configFile: location.config,
      id: config.app,
      name: config.name,
      repo: location.repo,
    },
    config,
  };
}
