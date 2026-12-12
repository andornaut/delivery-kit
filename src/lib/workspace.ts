// Resolve a Delivery Kit workspace with no Coordination Kit configuration.
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { readJsonIfExists } from "./durable.ts";
import {
  checkName,
  checkObject,
  checkString,
  checkTimezone,
  Issues,
  type Json,
} from "./validate.ts";

const WORKSPACE_FILE = "delivery-workspace.json";
const APP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;

export interface DeliveryApp {
  readonly appId: string;
  readonly id: string;
  readonly name: string;
  readonly repo: string;
  readonly configFile: string;
  readonly busDir: string;
}

export interface StandaloneWorkspace {
  readonly mode: "delivery";
  readonly root: string;
  readonly configFile: string;
  readonly config: {
    readonly apps: Readonly<Record<string, DeliveryApp>>;
    readonly timezone: string;
    readonly wakeMinutes: readonly number[];
  };
}

function existing(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function checkPath(issues: Issues, at: string, value: unknown): value is string {
  return (
    checkString(issues, at, null, value) &&
    (!(isAbsolute(value) || value.startsWith("~")) || issues.add(at, "must be a relative path"))
  );
}

function appEntries(issues: Issues, value: Json, root: string): Record<string, DeliveryApp> {
  const entries: [string, DeliveryApp][] = [];
  const repos = new Set<string>();
  for (const [id, raw] of Object.entries(value)) {
    const at = `/apps/${id}`;
    if (
      !checkName(issues, at, APP_ID, id) ||
      !checkObject(issues, at, { required: ["name", "path"] }, raw)
    ) {
      continue;
    }
    const { name, path } = raw;
    const goodName = checkName(issues, `${at}/name`, null, name);
    const goodPath = checkPath(issues, `${at}/path`, path);
    if (!goodName || !goodPath) {
      continue;
    }
    const repo = realpathSync(resolve(root, path));
    const within = relative(root, repo);
    if (isAbsolute(within) || within === ".." || within.startsWith(`..${sep}`)) {
      issues.add(`${at}/path`, "must resolve inside the standalone workspace");
      continue;
    }
    const busDir = join(root, ".delivery-kit", "apps", id, "bus");
    if (repos.has(repo)) {
      issues.add(`${at}/path`, "duplicates an earlier repository");
    }
    repos.add(repo);
    entries.push([
      id,
      { appId: id, busDir, configFile: join(repo, "delivery-kit.json"), id, name, repo },
    ]);
  }
  return Object.fromEntries(entries);
}

export function readStandaloneWorkspace(root: string): StandaloneWorkspace | undefined {
  const workspace = resolve(root);
  const configFile = join(workspace, WORKSPACE_FILE);
  const value = readJsonIfExists(configFile);
  if (value === undefined) {
    return undefined;
  }
  // A standalone file cannot replace an existing coordinated workspace or its operator guard.
  for (const name of ["coordination-kit.json", "config.json"]) {
    if (existing(join(workspace, name))) {
      throw new Error(`${configFile}: cannot select standalone delivery alongside ${name}`);
    }
  }
  const issues = new Issues();
  let timezone = "UTC";
  let apps: Record<string, DeliveryApp> = {};
  if (checkObject(issues, "", { required: ["schema", "timezone", "apps"] }, value)) {
    if (value.schema !== 1) {
      issues.add("/schema", "must be 1");
    }
    if (checkTimezone(issues, "/timezone", value.timezone)) {
      timezone = value.timezone;
    }
    if (typeof value.apps !== "object" || value.apps === null || Array.isArray(value.apps)) {
      issues.add("/apps", "must be an object");
    } else if (Object.keys(value.apps).length === 0) {
      issues.add("/apps", "must not be empty");
    } else {
      apps = appEntries(issues, value.apps as Json, realpathSync(workspace));
    }
  }
  issues.throwIfAny(configFile);
  return {
    config: { apps, timezone, wakeMinutes: [] },
    configFile,
    mode: "delivery",
    root: workspace,
  };
}
