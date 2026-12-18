// The delivery apps of a Coordination Kit root: each listed app whose checkout holds
// delivery-kit.json. Delivery Kit keeps all its state in `<root>/.delivery-kit/`: the root
// runner's identity and locks there, and each app's bus in `apps/<id>/bus/`.
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { checkoutGit } from "./checkout.ts";
import { CoordinationRefusal, type ListedApp, type RoleListing } from "./coordination.ts";
import {
  APP_ID,
  loadProjectConfig,
  type ProjectConfig,
  type ProjectSettings,
} from "./project-config.ts";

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
}

/** Delivery Kit's state directory: `.delivery-kit` in the Coordination Kit root. */
export function kitStateDir(listing: Pick<RoleListing, "root">): string {
  return join(listing.root, ".delivery-kit");
}

function exists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function location(listing: RoleListing, listed: ListedApp, checkout: string): AppLocation {
  const repo = exists(checkout) ? realpathSync(checkout) : checkout;
  return {
    config: join(repo, CONFIG_FILE),
    id: listed.app,
    name: listed.name,
    repo,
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
 * The named app. An unlisted app (`unknown-app`) and one without a path (`app-path-missing`)
 * throw a CoordinationRefusal; a checkout without delivery-kit.json throws an Error.
 */
export function namedApp(listing: RoleListing, app: string): AppLocation {
  const entry = listing.apps.find((listed) => listed.app === app);
  if (entry === undefined) {
    throw new CoordinationRefusal("unknown-app", `unknown app: ${app}`);
  }
  if (entry.path === null) {
    throw new CoordinationRefusal("app-path-missing", `app ${app} has no path`);
  }
  const found = location(listing, entry, entry.path);
  if (!exists(found.config)) {
    throw new Error(`${app} is not a delivery app: ${found.config} is missing`);
  }
  return found;
}

/** The problem when delivery-kit.json `app` is not the listed app, else undefined. */
export function appMismatch(location: AppLocation, config: ProjectSettings): string | undefined {
  return config.app === location.id
    ? undefined
    : `${location.config}: /app: is ${config.app}, not the listed app ${location.id}`;
}

/**
 * Load the app's delivery-kit.json, with an omitted loadLimit derived from `cpuCount`, and derive
 * its checkout's Git settings; throws when the file is invalid or names another app, or when the
 * Git settings cannot be derived.
 */
export function loadApp(
  cpuCount: number,
  location: AppLocation,
): {
  readonly app: DeliveryApp;
  readonly config: ProjectConfig;
} {
  const settings = loadProjectConfig(cpuCount, location.config);
  const mismatch = appMismatch(location, settings);
  if (mismatch !== undefined) {
    throw new Error(mismatch);
  }
  const derived = checkoutGit(location.repo);
  if (derived.git === undefined) {
    throw new Error(derived.problems.join("; "));
  }
  return {
    app: {
      busDir: location.state,
      configFile: location.config,
      id: settings.app,
      name: location.name,
      repo: location.repo,
    },
    config: { ...settings, git: derived.git },
  };
}
