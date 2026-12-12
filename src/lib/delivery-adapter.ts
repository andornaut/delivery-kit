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
  const binding = { adapterPath, root: workspace };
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
  return {
    ...binding,
    config: { apps: readApps(apps), timezone, wakeMinutes: minutes },
    configFile,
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
