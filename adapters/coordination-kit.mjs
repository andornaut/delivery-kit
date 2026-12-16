// Optional workspace adapter. Install Coordination Kit at the selected workspace root.
import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import * as registryApi from "@andornaut/coordination-kit/build/registry";
import { readRoleRoute, routeRecipient } from "@andornaut/coordination-kit/build/review";
import {
  addressedRoles,
  CANONICAL_UUID,
  loadReportsConfig,
} from "@andornaut/coordination-kit/build/shared";

const { appLayout, loadLayout, readRegistry, RegistryMissing, resolveConversation } = registryApi;

function resolveConfiguredRole(registry, name) {
  if (!Object.hasOwn(registry.roles, name)) throw new Error(`no registered role named ${name}`);
  return name;
}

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

function configuredOperator(layout, appId) {
  appLayout(layout, appId);
  const registry = readRegistry(layout);
  const role = registry.operations[appId]?.busOwner;
  if (role === undefined) throw new Error(`app ${appId} has no registered delivery operator`);

  const record = Object.hasOwn(registry.roles, role) ? registry.roles[role] : undefined;
  if (record?.ownership !== "active" || record.phase === "held" || record.phase === "source-held") {
    throw new Error(`app ${appId} requires its active bus owner`);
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
          resolveConfiguredRole(registry, role);
        } catch (error) {
          problems.push(`${app.configFile}: ${error.message}`);
        }
      }
      const parents = new Set();
      for (const [index, role] of config.reports.workerParents.entries()) {
        let id = null;
        try {
          id = resolveConversation(registry, resolveConfiguredRole(registry, role));
        } catch {
          // The addressed-role check reports unknown addresses separately.
        }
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

function forward(workspaceRoot, args) {
  const cli = join(workspaceRoot, "node_modules/@andornaut/coordination-kit/dist/cli.js");
  const result = spawnSync(process.execPath, [cli, "--root", workspaceRoot, ...args], {
    cwd: workspaceRoot,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function dispatch(workspaceRoot, args) {
  const forwards = forwardsToCoordinationKit(args);
  if (forwards && args[0] === "--version") return forward(workspaceRoot, args);
  const layout = loadLayout(workspaceRoot);
  if (layout.configFile !== join(workspaceRoot, "coordination-kit.json")) {
    throw new Error("configure coordinated delivery in coordination-kit.json");
  }
  if (Object.hasOwn(layout.config, "appStateDir")) {
    throw new Error("use the canonical apps state directory");
  }
  const standaloneApp =
    layout.mode === "standalone" && Object.keys(layout.config.apps).length === 1;
  if (layout.mode !== "app" && !standaloneApp) {
    throw new Error("expected a coordinated app workspace or a standalone delivery app");
  }
  if (forwards) return forward(workspaceRoot, args);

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
    response = configuredOperator(layout, appId);
  } else {
    throw new Error("unsupported adapter command");
  }
  process.stdout.write(`${JSON.stringify(response)}\n`);
  return 0;
}

try {
  const [rootFlag, root, ...args] = process.argv.slice(2);
  if (rootFlag !== "--root" || !root || !isAbsolute(root)) {
    throw new Error("--root must name an absolute coordinator workspace");
  }
  const workspace = realpathSync(root);
  if (
    lstatSync(join(workspace, ".coordination-kit/delivery-kit-admission.json"), {
      throwIfNoEntry: false,
    })
  ) {
    throw new Error(
      "Selected Delivery Kit admission pin remains; complete offline retirement first",
    );
  }
  process.exitCode = dispatch(workspace, args);
} catch (error) {
  process.stderr.write(`delivery-adapter: ${error.message}\n`);
  process.exitCode = 1;
}
