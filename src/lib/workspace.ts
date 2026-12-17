// Resolve the workspace paths owned by Delivery Kit.
import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { readJsonIfExists } from "./durable.ts";
import {
  checkArray,
  checkName,
  checkObject,
  checkString,
  checkTimezone,
  Issues,
  type Json,
} from "./validate.ts";
import { MESSAGE_ADDRESS } from "./values.ts";

const WORKSPACE_FILE = "delivery-workspace.json";
const APP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;

export interface DeliveryApp {
  readonly appId: string;
  readonly id: string;
  readonly name: string;
  readonly repo: string;
  readonly configFile: string;
  readonly busDir: string;
  /** Coordination Kit addresses that receive this app's delivery messages. */
  readonly notify: readonly string[];
}

export interface DeliveryWorkspace {
  readonly root: string;
  readonly configFile: string;
  readonly config: {
    readonly apps: Readonly<Record<string, DeliveryApp>>;
    /** Coordination Kit addresses that receive every app's delivery messages. */
    readonly notify: readonly string[];
    readonly timezone: string;
  };
}

function checkPath(issues: Issues, at: string, value: unknown): value is string {
  return (
    checkString(issues, at, null, value) &&
    (!(isAbsolute(value) || value.startsWith("~")) || issues.add(at, "must be a relative path"))
  );
}

function appEntries(
  issues: Issues,
  value: Json,
  root: string,
  stateRoot: string,
): Record<string, DeliveryApp> {
  const entries: [string, DeliveryApp][] = [];
  const repos = new Set<string>();
  for (const [id, raw] of Object.entries(value)) {
    const at = `/apps/${id}`;
    if (
      !checkName(issues, at, APP_ID, id) ||
      !checkObject(issues, at, { optional: ["notify"], required: ["name", "path"] }, raw)
    ) {
      continue;
    }
    const { name, path } = raw;
    const notify = notifyAddresses(issues, `${at}/notify`, raw.notify);
    const goodName = checkName(issues, `${at}/name`, null, name);
    const goodPath = checkPath(issues, `${at}/path`, path);
    if (!goodName || !goodPath) {
      continue;
    }
    const repo = realpathSync(resolve(root, path));
    const within = relative(stateRoot === "var" ? resolve(root, "..") : root, repo);
    if (isAbsolute(within) || within === ".." || within.startsWith(`..${sep}`)) {
      issues.add(`${at}/path`, "must resolve inside the workspace or its configured app directory");
      continue;
    }
    const busDir = join(root, stateRoot, "apps", id, "bus");
    if (repos.has(repo)) {
      issues.add(`${at}/path`, "duplicates an earlier repository");
    }
    repos.add(repo);
    entries.push([
      id,
      { appId: id, busDir, configFile: join(repo, "delivery-kit.json"), id, name, notify, repo },
    ]);
  }
  return Object.fromEntries(entries);
}

/** An optional `notify` list at `at`: unique Coordination Kit addresses. */
function notifyAddresses(issues: Issues, at: string, value: unknown): string[] {
  if (value === undefined) {
    return [];
  }
  if (!checkArray(issues, at, { unique: true }, value)) {
    return [];
  }
  let valid = true;
  value.forEach((address, index) => {
    valid = checkName(issues, `${at}/${index}`, MESSAGE_ADDRESS, address) && valid;
  });
  return valid ? (value as string[]) : [];
}

/** An app's message recipients: the workspace `notify` list, then the app's, once each. */
export function appRecipients(
  workspace: { readonly notify?: readonly string[] },
  app: { readonly notify?: readonly string[] },
): string[] {
  return [...new Set([...(workspace.notify ?? []), ...(app.notify ?? [])])];
}

export function readDeliveryWorkspace(root: string): DeliveryWorkspace | undefined {
  const workspace = resolve(root);
  const configFile = join(workspace, WORKSPACE_FILE);
  const value = readJsonIfExists(configFile);
  if (value === undefined) {
    return undefined;
  }
  const issues = new Issues();
  let timezone = "UTC";
  let stateRoot = ".delivery-kit";
  let apps: Record<string, DeliveryApp> = {};
  let notify: string[] = [];
  if (
    checkObject(
      issues,
      "",
      { optional: ["appStateRoot", "notify"], required: ["schema", "timezone", "apps"] },
      value,
    )
  ) {
    if (value.appStateRoot !== undefined) {
      if (value.appStateRoot === "var") {
        stateRoot = "var";
      } else {
        issues.add("/appStateRoot", 'must be "var" when provided');
      }
    }
    notify = notifyAddresses(issues, "/notify", value.notify);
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
      apps = appEntries(issues, value.apps as Json, realpathSync(workspace), stateRoot);
    }
  }
  issues.throwIfAny(configFile);
  return {
    config: { apps, notify, timezone },
    configFile,
    root: workspace,
  };
}
