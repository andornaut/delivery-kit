// App selection for commands backed by the coordinator layout and committed delivery-kit.json.
import { parseArgs, type ParseArgsConfig } from "node:util";

import { EXIT_INVALID, EXIT_USAGE, type Io } from "../lib/cli.ts";
import { type AdapterWorkspace, readAdapterWorkspace } from "../lib/delivery-adapter.ts";
import { loadProjectConfig, type ProjectConfig } from "../lib/project-config.ts";
import { errorMessage } from "../lib/values.ts";
import {
  type DeliveryApp,
  readStandaloneWorkspace,
  type StandaloneWorkspace,
} from "../lib/workspace.ts";

export type Layout = StandaloneWorkspace | AdapterWorkspace;

export function loadLayout(root: string, env: NodeJS.ProcessEnv): Layout {
  const standalone = readStandaloneWorkspace(root);
  const adapter = readAdapterWorkspace(root, env);
  if (standalone !== undefined && adapter !== undefined) {
    throw new Error("cannot select standalone delivery alongside an adapter");
  }
  const layout = standalone ?? adapter;
  if (layout === undefined) {
    throw new Error("configure delivery-workspace.json or delivery-adapter.json");
  }
  return layout;
}

export function appLayout(layout: Layout, appId: string): DeliveryApp {
  const app = layout.config.apps[appId];
  if (app === undefined) {
    throw new Error(`unknown app: ${appId}`);
  }
  return app;
}

export function usesAppAdapter(layout: Layout): boolean {
  return layout.mode === "adapter" && !layout.legacyWire;
}

interface ResolvedGame {
  readonly layout: Layout;
  readonly game: DeliveryApp;
  readonly config: ProjectConfig;
  readonly values: Record<string, string | boolean | undefined>;
}

type Options = NonNullable<ParseArgsConfig["options"]>;

/** Parse a single app selector, normalizing the status scope to an app ID. */
export function parseAppOptions(options: Options, args: string[]) {
  const {
    tokens,
    values: { app, scope, ...values },
  } = parseArgs({ args, options, strict: true, tokens: true });
  if (tokens.filter((token) => token.kind === "option" && token.name === "app").length > 1) {
    throw new Error("--app is given more than once");
  }
  if (typeof scope === "string") {
    if (app !== undefined) {
      throw new Error("--scope cannot be used with --app");
    }
    if (tokens.filter((token) => token.kind === "option" && token.name === "scope").length > 1) {
      throw new Error("--scope is given more than once");
    }
    const appId = scope.startsWith("app:") ? scope.slice("app:".length) : scope;
    if (!appId.trim() || appId.includes(":")) {
      throw new Error("--scope needs app:ID or an app ID");
    }
    return { ...values, app: appId };
  }
  return { ...values, app: typeof app === "string" ? app : undefined };
}

/** Resolve the app and extra options, or print the problem and return an exit code. */
export function resolveGame(
  io: Io,
  root: string,
  extra: Options,
  usage: string,
  args: string[],
  { inferSoleApp = false }: { readonly inferSoleApp?: boolean } = {},
): ResolvedGame | number {
  let values: ReturnType<typeof parseAppOptions>;
  try {
    values = parseAppOptions(extra, args);
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n${usage}\n`);
    return EXIT_USAGE;
  }
  if (values.app === undefined && !inferSoleApp) {
    io.err(`${usage}\n`);
    return EXIT_USAGE;
  }
  let layout: Layout;
  try {
    layout = loadLayout(root, io.env);
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  let appId = values.app;
  if (appId === undefined) {
    const [onlyApp, secondApp] = Object.keys(layout.config.apps);
    if (onlyApp === undefined || secondApp !== undefined) {
      io.err(`delivery-kit: select an app with --app or --scope\n${usage}\n`);
      return EXIT_USAGE;
    }
    appId = onlyApp;
  }
  if (!Object.hasOwn(layout.config.apps, appId)) {
    io.err(`delivery-kit: unknown app: ${appId}\n`);
    return EXIT_USAGE;
  }
  const game = appLayout(layout, appId);
  try {
    return { config: loadProjectConfig(game.configFile), game, layout, values };
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
}
