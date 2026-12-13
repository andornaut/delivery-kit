// Consumer-owned workspace, authorization and check-config protocol.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";

import { readJsonIfExists } from "./durable.ts";
import {
  checkArray,
  checkInteger,
  checkName,
  checkObject,
  checkTimezone,
  Issues,
} from "./validate.ts";
import { isRecord } from "./values.ts";
import type { DeliveryApp } from "./workspace.ts";

interface AdapterBinding {
  readonly root: string;
  readonly adapterPath: string;
}

export interface AdapterWorkspace extends AdapterBinding {
  readonly mode: "adapter";
  readonly configFile: string;
  readonly legacyWire: boolean;
  readonly config: {
    readonly apps: Readonly<Record<string, DeliveryApp>>;
    readonly timezone: string;
    readonly wakeMinutes: readonly number[];
  };
}

function invoke(
  binding: AdapterBinding,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Record<string, unknown> {
  const { adapterPath, root } = binding;
  const result = spawnSync(process.execPath, [adapterPath, "--root", root, ...args], {
    cwd: root,
    encoding: "utf8",
    env,
    maxBuffer: 256 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
  });
  if (result.status !== 0 || result.error !== undefined) {
    throw new Error(`${adapterPath}: ${args[0]} failed`);
  }
  try {
    const text = result.stdout.trim();
    const value: unknown = JSON.parse(text);
    if (!text.includes("\n") && isRecord(value) && value.schema === 1) {
      return value;
    }
  } catch {
    // All malformed replies fail closed.
  }
  throw new Error(`${adapterPath}: invalid ${args[0]} reply`);
}

function absolutePath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && normalize(value) === value;
}

function readApps(value: unknown): Record<string, DeliveryApp> {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    throw new Error("adapter workspace must name at least one app");
  }
  const issues = new Issues();
  const apps: [string, DeliveryApp][] = [];
  const repos = new Set<string>();
  const buses = new Set<string>();
  for (const [id, app] of Object.entries(value)) {
    const at = `/apps/${id}`;
    if (
      !checkName(issues, at, /^[a-z0-9][a-z0-9-]{0,63}$/u, id) ||
      !checkObject(issues, at, { required: ["name", "repo", "configFile", "busDir"] }, app)
    ) {
      continue;
    }
    const { busDir, configFile, name, repo } = app;
    if (
      !checkName(issues, `${at}/name`, null, name) ||
      !absolutePath(repo) ||
      !absolutePath(busDir) ||
      configFile !== join(repo, "delivery-kit.json")
    ) {
      issues.add(at, "requires a name and normalized absolute repository and bus paths");
      continue;
    }
    if (repos.has(repo) || buses.has(busDir)) {
      issues.add(at, "duplicates an earlier repository or bus path");
    }
    repos.add(repo);
    buses.add(busDir);
    apps.push([id, { appId: id, busDir, configFile, id, name, repo }]);
  }
  issues.throwIfAny("adapter workspace apps");
  return Object.fromEntries(apps);
}

/** Verify a coordinated adapter against the existing app paths and schedule during migration. */
function checkProjection(
  root: string,
  apps: AdapterWorkspace["config"]["apps"],
  timezone: string,
  wakeMinutes: readonly number[],
): { readonly configFile?: string; readonly legacyWire: boolean } {
  const canonical = join(root, "coordination-kit.json");
  const canonicalConfig = readJsonIfExists(canonical);
  const configFile = canonicalConfig === undefined ? join(root, "config.json") : canonical;
  const value = canonicalConfig ?? readJsonIfExists(configFile);
  if (value === undefined) {
    return { legacyWire: false };
  }
  if (!isRecord(value)) {
    throw new Error(`${configFile}: expected a coordinated workspace`);
  }
  if (canonicalConfig !== undefined && Object.hasOwn(value, "project")) {
    const project = value.project;
    const id = isRecord(project) && typeof project.id === "string" ? project.id : undefined;
    const app = id === undefined ? undefined : apps[id];
    if (
      value.schema !== 1 ||
      Object.hasOwn(value, "apps") ||
      Object.hasOwn(value, "games") ||
      app === undefined ||
      Object.keys(apps).length !== 1 ||
      timezone !== "UTC" ||
      wakeMinutes.length !== 0 ||
      app.name !== id ||
      app.repo !== root ||
      app.busDir !== join(root, ".coordination-kit", "apps", app.appId, "bus")
    ) {
      throw new Error("adapter paths or identity differ from the standalone project");
    }
    return { configFile, legacyWire: false };
  }
  const legacyWire = !Object.hasOwn(value, "apps");
  const entries = legacyWire ? value.games : value.apps;
  if (
    !isRecord(entries) ||
    value.timezone !== timezone ||
    !Array.isArray(value.wakeMinutes) ||
    JSON.stringify(value.wakeMinutes) !== JSON.stringify(wakeMinutes)
  ) {
    throw new Error("adapter review schedule differs from the existing coordinated workspace");
  }
  const ids = Object.keys(entries);
  if (ids.length !== Object.keys(apps).length) {
    throw new Error("adapter app inventory differs from the existing coordinated workspace");
  }
  const stateRoot =
    value.appStateRoot ?? (canonicalConfig === undefined ? "var" : ".coordination-kit");
  const stateDir = legacyWire ? "games" : (value.appStateDir ?? "apps");
  if (
    (stateRoot !== "var" && stateRoot !== ".coordination-kit") ||
    (stateDir !== "games" && stateDir !== "apps")
  ) {
    throw new Error("invalid coordinated workspace state path");
  }
  for (const id of ids) {
    const app = apps[id];
    const entry = entries[id];
    if (
      !app ||
      !isRecord(entry) ||
      typeof entry.path !== "string" ||
      resolve(root, entry.path) !== app.repo ||
      app.name !== entry.name ||
      app.busDir !== join(root, stateRoot, stateDir, id, "bus")
    ) {
      throw new Error(`adapter paths or identity differ for ${id}`);
    }
  }
  return { configFile, legacyWire };
}

export function readAdapterWorkspace(
  root: string,
  env: NodeJS.ProcessEnv,
): AdapterWorkspace | undefined {
  const workspace = resolve(root);
  const configFile = join(workspace, "delivery-adapter.json");
  const value = readJsonIfExists(configFile);
  if (value === undefined) {
    return undefined;
  }
  if (
    !isRecord(value) ||
    value.schema !== 1 ||
    typeof value.path !== "string" ||
    isAbsolute(value.path) ||
    Object.keys(value).length !== 2
  ) {
    throw new Error(`${configFile}: expected schema 1 and a relative adapter path`);
  }
  const canonicalRoot = realpathSync(workspace);
  const adapterPath = realpathSync(resolve(canonicalRoot, value.path));
  const within = relative(canonicalRoot, adapterPath);
  if (within === "" || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    throw new Error(`${configFile}: adapter must resolve inside the workspace`);
  }
  const binding = { adapterPath, root: canonicalRoot };
  const { apps, timezone, wakeMinutes } = invoke(binding, ["workspace", "--json"], env);
  const issues = new Issues();
  if (
    !checkTimezone(issues, "/timezone", timezone) ||
    !checkArray(issues, "/wakeMinutes", { unique: true }, wakeMinutes)
  ) {
    issues.throwIfAny("adapter workspace");
    throw new Error("invalid adapter workspace schedule");
  }
  const minutes = wakeMinutes.filter((minute, index) =>
    checkInteger(issues, `/wakeMinutes/${index}`, { max: 59, min: 0 }, minute),
  );
  issues.throwIfAny("adapter workspace");
  const entries = readApps(apps);
  const projection = checkProjection(canonicalRoot, entries, timezone, minutes);
  return {
    ...binding,
    config: { apps: entries, timezone, wakeMinutes: minutes },
    configFile: projection.configFile ?? configFile,
    legacyWire: projection.legacyWire,
    mode: "adapter",
  };
}

export function adapterOperator(
  layout: AdapterWorkspace,
  env: NodeJS.ProcessEnv,
  appId: string,
  supervising: boolean,
): string {
  const args = ["authorize", "--app", appId];
  if (supervising) {
    args.push("--supervise");
  }
  const { appId: confirmed, role } = invoke(layout, args, env);
  if (confirmed !== appId || typeof role !== "string" || role.trim() === "") {
    throw new Error(`adapter authorization did not identify an operator for ${appId}`);
  }
  return role;
}

export function adapterProblems(
  layout: AdapterWorkspace,
  env: NodeJS.ProcessEnv,
  appId: string,
): string[] {
  const { appId: confirmed, problems } = invoke(layout, ["check-config", "--app", appId], env);
  if (
    confirmed !== appId ||
    !Array.isArray(problems) ||
    !problems.every((problem) => typeof problem === "string")
  ) {
    throw new Error(`adapter configuration check did not identify ${appId}`);
  }
  return problems;
}
