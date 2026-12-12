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
import { APP_OPTIONS } from "./spec.ts";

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
  readonly selector: "app" | "game";
  readonly values: Record<string, string | boolean | undefined>;
}

type Options = NonNullable<ParseArgsConfig["options"]>;

/** Parse a single app selector, keeping the legacy value key for command handlers. */
export function parseAppOptions(options: Options, args: string[]) {
  const allOptions: Options = { ...options, ...APP_OPTIONS };
  const {
    tokens,
    values: { app, game, scope, ...values },
  } = parseArgs({ args, options: allOptions, strict: true, tokens: true });
  const selectors = tokens.filter(
    (token) => token.kind === "option" && (token.name === "app" || token.name === "game"),
  );
  if (app !== undefined && game !== undefined) {
    throw new Error("--app and --game cannot be used together");
  }
  const selector: ResolvedGame["selector"] = app === undefined ? "game" : "app";
  if (selectors.length > 1) {
    throw new Error(`--${selector} is given more than once`);
  }
  if (typeof scope === "string") {
    if (selectors.length > 0) {
      throw new Error("--scope cannot be used with --app or --game");
    }
    if (tokens.filter((token) => token.kind === "option" && token.name === "scope").length > 1) {
      throw new Error("--scope is given more than once");
    }
    const appId = scope.startsWith("app:") ? scope.slice("app:".length) : scope;
    if (!appId.trim() || appId.includes(":")) {
      throw new Error("--scope needs app:ID or an app ID");
    }
    return { selector: "app" as const, values: { ...values, game: appId } };
  }
  const appId = app ?? game;
  return { selector, values: { ...values, game: typeof appId === "string" ? appId : undefined } };
}

/** Resolve the app and extra options, or print the problem and return an exit code. */
export function resolveGame(
  io: Io,
  root: string,
  extra: Options,
  usage: string,
  args: string[],
): ResolvedGame | number {
  let parsed: ReturnType<typeof parseAppOptions>;
  try {
    parsed = parseAppOptions(extra, args);
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n${usage}\n`);
    return EXIT_USAGE;
  }
  const { selector, values } = parsed;
  if (values.game === undefined) {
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
  if (!Object.hasOwn(layout.config.apps, values.game)) {
    io.err(`delivery-kit: unknown ${selector}: ${values.game}\n`);
    return EXIT_USAGE;
  }
  const game = appLayout(layout, values.game);
  try {
    return { config: loadProjectConfig(game.configFile), game, layout, selector, values };
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
}
