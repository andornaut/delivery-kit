// The delivery apps of a Coordination Kit root: each listed app whose checkout holds
// delivery-kit.json. The file names no app: its app is the listed app whose path holds it.
// Delivery Kit keeps all its state in `<root>/.delivery-kit/`: the root runner's identity and
// locks there, and each app's bus in `apps/<id>/bus/`.
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { checkoutGit } from "./checkout.ts";
import { CoordinationRefusal, type ListedApp, type RoleListing } from "./coordination.ts";
import { type Problem, problemText } from "./problems.ts";
import {
  APP_ID,
  loadProjectConfig,
  type ProjectConfig,
  type ProjectSettings,
} from "./project-config.ts";
import { ValidationError } from "./validate.ts";
import { errorMessage } from "./values.ts";

export const CONFIG_FILE = "delivery-kit.json";

export interface DeliveryApp {
  /** The app ID: the Coordination Kit app and delivery-kit.json `app`. */
  readonly id: string;
  /** The display name Coordination Kit reports, or the app ID. */
  readonly name: string;
  /** The real path of the app checkout. */
  readonly repo: string;
  readonly configFile: string;
  /** The bus state directory: runner state, locks, outbox and receipts. */
  readonly busDir: string;
}

/** An app's ID, display name and absolute checkout, configuration and state paths. */
export interface AppLocation {
  readonly id: string;
  readonly name: string;
  readonly repo: string;
  readonly config: string;
  readonly state: string;
  /** The other listed apps whose path is this checkout; a delivery app's path holds only it. */
  readonly sharedWith: readonly string[];
}

/** Delivery Kit's state directory: `.delivery-kit` in the Coordination Kit root. */
export function kitStateDir(listing: Pick<RoleListing, "root">): string {
  return join(listing.root, ".delivery-kit");
}

function exists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function realPath(path: string): string {
  return exists(path) ? realpathSync(path) : path;
}

function location(listing: RoleListing, listed: ListedApp, checkout: string): AppLocation {
  const repo = realPath(checkout);
  return {
    config: join(repo, CONFIG_FILE),
    id: listed.app,
    name: listed.name,
    repo,
    sharedWith: listing.apps
      .filter(({ app, path }) => app !== listed.app && path !== null && realPath(path) === repo)
      .map(({ app }) => app),
    state: join(kitStateDir(listing), "apps", listed.app, "bus"),
  };
}

/**
 * The delivery apps, sorted by ID: listed apps with a valid ID and a checkout that holds
 * delivery-kit.json. Apps without a path or without that file are not delivery apps.
 */
export function deliveryApps(listing: RoleListing): AppLocation[] {
  return listing.apps
    .filter(({ app, path }) => APP_ID.test(app) && path !== null && exists(join(path, CONFIG_FILE)))
    .map((listed) => location(listing, listed, listed.path as string))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * The named app. An unlisted app (`app-unknown`) and one without a path (`app-path-missing`)
 * throw a CoordinationRefusal; a checkout without delivery-kit.json throws an Error.
 */
export function namedApp(listing: RoleListing, app: string): AppLocation {
  const entry = listing.apps.find((listed) => listed.app === app);
  if (entry === undefined) {
    const reason = "Coordination Kit does not list the app";
    throw new CoordinationRefusal("app-unknown", `unknown app: ${app}`, reason);
  }
  if (entry.path === null) {
    const reason = "Coordination Kit lists the app without a path";
    throw new CoordinationRefusal("app-path-missing", `app ${app} has no path`, reason);
  }
  const found = location(listing, entry, entry.path);
  if (!exists(found.config)) {
    throw new Error(`${app} is not a delivery app: ${found.config} is missing`);
  }
  return found;
}

/** The problems with an app's delivery-kit.json, one per validation issue. */
function configProblems(path: string, error: unknown): Problem[] {
  return error instanceof ValidationError
    ? error.issues.map((message) => ({ code: "config-invalid", message, path }))
    : [{ code: "config-unreadable", message: errorMessage(error), path }];
}

/**
 * An app's delivery-kit.json settings, undefined when the file does not load, and its
 * configuration as loaded, undefined with any problem, with every problem: the file, other listed
 * apps sharing its path and the checkout's Git settings.
 */
export function appProblems(
  cpuCount: number,
  location: AppLocation,
): {
  readonly config: ProjectConfig | undefined;
  readonly problems: Problem[];
  readonly settings: ProjectSettings | undefined;
} {
  let settings: ProjectSettings | undefined;
  const problems: Problem[] = [];
  try {
    settings = loadProjectConfig(cpuCount, location.config);
  } catch (error) {
    problems.push(...configProblems(location.config, error));
  }
  if (location.sharedWith.length > 0) {
    const ids = [location.id, ...location.sharedWith].sort().join(", ");
    problems.push({
      code: "app-path-shared",
      message: `is the path of Coordination Kit apps ${ids}; each app path holds at most one app`,
      path: location.repo,
    });
  }
  const derived = checkoutGit(location.repo);
  problems.push(...derived.problems);
  const config =
    settings === undefined || derived.git === undefined || problems.length > 0
      ? undefined
      : { ...settings, git: derived.git };
  return { config, problems, settings };
}

/**
 * Load the app's delivery-kit.json, with an omitted loadLimit derived from `cpuCount`, and derive
 * its checkout's Git settings; throws with every problem when any is found.
 */
export function loadApp(
  cpuCount: number,
  location: AppLocation,
): {
  readonly app: DeliveryApp;
  readonly config: ProjectConfig;
} {
  const { config, problems } = appProblems(cpuCount, location);
  if (config === undefined) {
    throw new Error(problems.map(problemText).join("; "));
  }
  return {
    app: {
      busDir: location.state,
      configFile: location.config,
      id: location.id,
      name: location.name,
      repo: location.repo,
    },
    config,
  };
}
