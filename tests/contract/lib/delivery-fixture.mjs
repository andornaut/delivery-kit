// A test-only consumer adapter for coordinated workspace fixtures. The built Delivery Kit
// never imports this module or its Coordination Kit SDK.
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import {
  appLayout,
  isPermitted,
  loadLayout,
  readRegistry,
  RegistryMissing,
  resolveConversation,
  resolveHarness,
  resolveRole,
} from "@andornaut/coordination-kit/build/registry";
import { readRoleRoute, routeRecipient } from "@andornaut/coordination-kit/build/review";
import { addressedRoles, loadReportsConfig } from "@andornaut/coordination-kit/build/shared";

const nativeVariables = { claude: "CLAUDE_CODE_SESSION_ID", codex: "CODEX_THREAD_ID" };

function registryIfPresent(layout) {
  try {
    return readRegistry(layout);
  } catch (error) {
    if (!(error instanceof RegistryMissing)) {
      throw error;
    }
    return undefined;
  }
}

function authorize(layout, appId, supervising) {
  appLayout(layout, appId);
  if (process.env.DELIVERY_FIXTURE_AUTH === "implicit") {
    const requester = process.env.DELIVERY_FIXTURE_REQUESTER;
    const role =
      requester === undefined
        ? (registryIfPresent(layout), "game-coordinator")
        : resolveRole(readRegistry(layout), requester);
    return { appId, role, schema: 1 };
  }
  const registry = readRegistry(layout);
  const role = registry.operations[appId]?.busOwner;
  if (!role) {
    throw new Error("no fixture operator");
  }
  const nativeId = process.env[nativeVariables[resolveHarness(registry, role)]];
  const matches = Object.keys(registry.roles).filter((key) => {
    const id = process.env[nativeVariables[resolveHarness(registry, key)]];
    return id !== undefined && resolveConversation(registry, key) === id;
  });
  const actor = { nativeId: nativeId ?? null, role };
  if (
    matches.length !== 1 ||
    matches[0] !== role ||
    !isPermitted(layout, registry, actor, "delivery:operate", appId) ||
    (supervising &&
      (!isPermitted(layout, registry, actor, "review:deliver", appId) ||
        !isPermitted(layout, registry, actor, "events:ingest", appId)))
  ) {
    throw new Error("fixture operator authorization denied");
  }
  return { appId, role, schema: 1 };
}

function checkConfig(layout, appId) {
  const problems = [];
  const { configFile } = appLayout(layout, appId);
  try {
    const registry = registryIfPresent(layout);
    if (registry !== undefined) {
      for (const role of addressedRoles(loadReportsConfig(configFile))) {
        try {
          resolveRole(registry, role);
        } catch (error) {
          problems.push(error.message);
        }
      }
    }
  } catch (error) {
    problems.push(error.message);
  }
  try {
    const route = readRoleRoute(layout);
    if (route !== null) {
      routeRecipient(layout, route);
    }
  } catch (error) {
    problems.push(`${layout.routeFile}: ${error.message}`);
  }
  return { appId, problems, schema: 1 };
}

function main([flag, root, ...args]) {
  if (flag !== "--root" || !root) {
    throw new Error("missing fixture root");
  }
  if (["--version", "review", "events"].includes(args[0])) {
    const cli = join(root, "node_modules/@andornaut/coordination-kit/dist/cli.js");
    const result = spawnSync(process.execPath, [cli, "--root", root, ...args], {
      stdio: "inherit",
    });
    return result.status ?? 1;
  }
  const layout = loadLayout(root);
  const [command, , appId, option] = args;
  let result;
  if (command === "workspace") {
    const { timezone, wakeMinutes } = layout.config;
    const apps = Object.fromEntries(
      Object.keys(layout.config.apps).map((id) => {
        const { busDir, configFile, name, repo } = appLayout(layout, id);
        return [id, { busDir, configFile, name, repo }];
      }),
    );
    result = { apps, schema: 1, timezone, wakeMinutes };
  } else if (command === "authorize") {
    result = authorize(layout, appId, option === "--supervise");
  } else if (command === "check-config") {
    result = checkConfig(layout, appId);
  } else {
    throw new Error("unknown fixture adapter command");
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`fixture adapter: ${error.message}\n`);
  process.exitCode = 1;
}
