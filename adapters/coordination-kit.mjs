// Optional workspace adapter. Install Coordination Kit at the selected workspace root.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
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
import {
  addressedRoles,
  CANONICAL_UUID,
  loadReportsConfig,
} from "@andornaut/coordination-kit/build/shared";

const NATIVE_ENV = {
  claude: "CLAUDE_CODE_SESSION_ID",
  codex: "CODEX_THREAD_ID",
};

function workspace(layout) {
  const apps = Object.fromEntries(
    Object.keys(layout.config.apps).map((id) => {
      const { name, repo, configFile, busDir } = appLayout(layout, id);
      return [id, { name, repo, configFile, busDir }];
    }),
  );
  const { timezone, wakeMinutes } = layout.config;
  return { schema: 1, timezone, wakeMinutes, apps };
}

function authorize(layout, appId, supervise, env) {
  appLayout(layout, appId);
  const registry = readRegistry(layout);
  const role = registry.operations[appId]?.busOwner;
  if (role === undefined) throw new Error(`app ${appId} has no registered delivery operator`);

  const matches = Object.keys(registry.roles).filter((key) => {
    const nativeId = env[NATIVE_ENV[resolveHarness(registry, key)]];
    return nativeId && resolveConversation(registry, key) === nativeId;
  });
  const actor = {
    role,
    nativeId: env[NATIVE_ENV[resolveHarness(registry, role)]] ?? null,
  };
  if (
    matches.length !== 1 ||
    matches[0] !== role ||
    !isPermitted(layout, registry, actor, "delivery:operate", appId)
  ) {
    throw new Error(`app ${appId} requires its active operator with delivery:operate`);
  }
  if (
    supervise &&
    (!isPermitted(layout, registry, actor, "review:deliver", appId) ||
      !isPermitted(layout, registry, actor, "events:ingest", appId))
  ) {
    throw new Error(`app ${appId} runner requires review:deliver and events:ingest permissions`);
  }
  return { schema: 1, appId, role };
}

function checkConfig(layout, appId) {
  const app = appLayout(layout, appId);
  const problems = [];
  let registry;
  try {
    registry = readRegistry(layout);
  } catch (error) {
    if (!(error instanceof RegistryMissing)) problems.push(error.message);
  }
  try {
    const config = loadReportsConfig(app.configFile);
    if (registry) {
      for (const role of addressedRoles(config)) {
        try {
          resolveRole(registry, role);
        } catch (error) {
          problems.push(`${app.configFile}: ${error.message}`);
        }
      }
      const parents = new Set();
      for (const [index, role] of config.reports.workerParents.entries()) {
        const id = Object.hasOwn(registry.roles, role) ? resolveConversation(registry, role) : null;
        if (!id || !CANONICAL_UUID.test(id) || parents.has(id)) {
          problems.push(
            `${app.configFile}: /reports/workerParents/${index}: ${role} requires a unique canonical conversation UUID`,
          );
        }
        parents.add(id);
      }
    }
  } catch (error) {
    problems.push(error.message);
  }
  try {
    const route = readRoleRoute(layout);
    if (route !== null) routeRecipient(layout, route);
  } catch (error) {
    problems.push(error.message);
  }
  return { schema: 1, appId, problems };
}

function forwardsToCoordinationKit(args) {
  const [command, verb, appFlag, appId, slotFlag, slot] = args;
  return (
    (command === "--version" && verb === "--json" && args.length === 2) ||
    (appFlag === "--app" &&
      !!appId &&
      ((command === "events" && verb === "ingest" && args.length === 4) ||
        (command === "review" &&
          verb === "deliver" &&
          slotFlag === "--slot" &&
          !!slot &&
          args.length === 6)))
  );
}

function main([rootFlag, root, ...args]) {
  if (rootFlag !== "--root" || !root || !isAbsolute(root)) {
    throw new Error("--root must name an absolute coordinator workspace");
  }
  const workspaceRoot = realpathSync(root);
  if (forwardsToCoordinationKit(args)) {
    const cli = join(workspaceRoot, "node_modules/@andornaut/coordination-kit/dist/cli.js");
    const result = spawnSync(process.execPath, [cli, "--root", workspaceRoot, ...args], {
      cwd: workspaceRoot,
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    return result.status ?? 1;
  }

  const layout = loadLayout(workspaceRoot);
  if (layout.mode !== "app") throw new Error("expected a coordinated app workspace");
  const [command, option, appId, modifier] = args;
  let response;
  if (command === "workspace" && option === "--json" && args.length === 2) {
    response = workspace(layout);
  } else if (option === "--app" && appId && command === "check-config" && args.length === 3) {
    response = checkConfig(layout, appId);
  } else if (
    option === "--app" &&
    appId &&
    command === "authorize" &&
    (args.length === 3 || (args.length === 4 && modifier === "--supervise"))
  ) {
    response = authorize(layout, appId, modifier === "--supervise", process.env);
  } else {
    throw new Error("unsupported adapter command");
  }
  process.stdout.write(`${JSON.stringify(response)}\n`);
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`delivery-adapter: ${error.message}\n`);
  process.exitCode = 1;
}
